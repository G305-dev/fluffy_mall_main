import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import {
  runImport,
  rollbackBatch,
  batchIdFor,
  recoverInterruptedBatches,
  IMPORT_STAMP_FIELD,
} from "@/lib/inventory/import-runner";
import { takeStockOnce, adjustStock } from "@/lib/inventory/atomic-stock";
import { runRecovery } from "@/lib/inventory/recovery";
import { DELETING_FIELD, TOUCH_FIELD } from "@/lib/inventory/product-touch";

/*
 * Round 6 — the deletion path for products an import created.
 *
 * Round 5 checked for orders and movements and then deleted with a filter that
 * looked only at the import stamp. Everything between the check and the delete
 * was a window: an order, a POS sale, an adjustment or a restock that landed
 * in it was not seen, and the delete went ahead regardless.
 *
 * These tests drive that window deliberately. Each one interposes on the
 * production code at the exact step named, performs the competing write, and
 * then lets the rollback continue.
 */

const REF = "import:round6";
const BATCH = batchIdFor(REF);

function seed(db, products) {
  for (const product of products) {
    db.collection("products").docs.push(makeProduct(product));
  }
}

function createPlan(count = 1) {
  return {
    importRef: REF,
    costs: {},
    updates: [],
    creates: Array.from({ length: count }, (_, index) => ({
      product: makeProduct({
        id: `new-${index + 1}`,
        slug: `new-${index + 1}`,
        name: `Imported Widget ${index + 1}`,
        price: 5000,
        stock: 4,
      }),
    })),
  };
}

/**
 * Run `during` once, immediately after the rollback's deletion claim lands.
 *
 * This is the start of the deletion window: the product is claimed and every
 * new writer is refused until the rollback releases or deletes. Whatever
 * `during` does here is racing the rollback exactly where the old code was
 * unsafe.
 *
 * The hook fires *after* the claim write returns, not before it — otherwise it
 * tests a moment when no claim exists yet, which is not the window.
 */
function duringClaim(db, during) {
  const products = db.collection("products");
  const original = products.updateOne.bind(products);
  let fired = false;

  products.updateOne = async (filter, update, options) => {
    const setsClaim = update?.$set && DELETING_FIELD in update.$set;
    const result = await original(filter, update, options);
    if (!fired && setsClaim && result.modifiedCount === 1) {
      fired = true;
      await during();
    }
    return result;
  };

  return {
    get fired() {
      return fired;
    },
    restore() {
      products.updateOne = original;
    },
  };
}

/**
 * Run `during` once, immediately before the delete itself.
 *
 * This is the last instant of the window — after the rechecks, before the
 * delete. Anything landing here must either be refused or be seen by the
 * delete's own filter.
 */
function beforeDelete(db, during) {
  const products = db.collection("products");
  const original = products.deleteOne.bind(products);
  let fired = false;

  products.deleteOne = async (filter) => {
    if (!fired) {
      fired = true;
      await during();
    }
    return original(filter);
  };

  return {
    get fired() {
      return fired;
    },
    restore() {
      products.deleteOne = original;
    },
  };
}

/* ================================================================== *
 * 1. An admin edit after import prevents deletion
 * ================================================================== */

test("an admin edit after import prevents deletion and is reported", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  /*
   * Staff change the price by hand. This bumps `~touch.by` to "admin_edit" in
   * the same update as the price — the way the real route does it.
   */
  await db.collection("products").updateOne(
    { id: "new-1" },
    { $set: { price: 6000, "~touch.by": "admin_edit" }, $inc: { "~touch.rev": 1 } }
  );

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "an edited product is not deleted"
  );
  assert.equal(result.preservedProducts.length, 1, "and it is reported");
  assert.match(
    result.preservedProducts[0].reason,
    /edited/,
    "the reason says it was edited, not that it was merely in use"
  );

  const product = await db.collection("products").findOne({ id: "new-1" });
  assert.equal(product.price, 6000, "the manual edit is untouched");
});

test("an edit made through adjustStock also prevents deletion", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  /* A stock adjustment is a material change too, not just a price edit. */
  await adjustStock(db, { productId: "new-1" }, "add", 2, { expectedBefore: 4 });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "a stock-adjusted product is not deleted"
  );
  assert.equal(result.preservedProducts.length, 1);
  assert.match(result.preservedProducts[0].reason, /adjusted/);

  const product = await db.collection("products").findOne({ id: "new-1" });
  assert.equal(product.stock, 6, "the adjustment is preserved: 4 + 2");
});

test("a product rewritten by a later import is not deleted by the earlier one", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  /* Another import takes ownership: it re-stamps and marks itself the writer. */
  await db.collection("products").updateOne(
    { id: "new-1" },
    {
      $set: {
        [IMPORT_STAMP_FIELD]: { batchId: "batch:import:later", rowIndex: 0, at: new Date() },
        "~touch.by": "import",
      },
      $inc: { "~touch.rev": 1 },
    }
  );

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "another import's product is not ours to delete"
  );
  assert.equal(result.preservedProducts.length, 0, "and it is not reported as review work");
});

/* ================================================================== *
 * 2. An order attempted during the deletion window
 * ================================================================== */

test("an order placed during the deletion window never references a deleted product", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  let orderOutcome = "not attempted";

  const hook = duringClaim(db, async () => {
    /*
     * A checkout starts the instant the rollback claims the product. It must
     * be refused, because the product is about to be deleted.
     */
    const attempt = await takeStockOnce(db, { productId: "new-1" }, 1, "order:during-delete", {});
    orderOutcome = attempt.outcome;

    if (attempt.outcome === "applied") {
      /*
       * If the take somehow succeeded, the order it belongs to is written —
       * which is what would leave an order pointing at a deleted product.
       */
      await db.collection("orders").insertOne(
        makeOrder({
          id: "ord-race",
          items: [{ productId: "new-1", name: "Imported Widget 1", unitPrice: 5000, qty: 1 }],
        })
      );
    }
  });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });
  hook.restore();

  assert.equal(hook.fired, true, "the hook ran at the claim");
  assert.equal(orderOutcome, "being_deleted", "checkout was refused while the deletion ran");

  /*
   * Every order in the database must still resolve to a product that exists.
   * This is the invariant, not the specific mechanism.
   */
  const orders = await db.collection("orders").find({}).toArray();
  for (const order of orders) {
    for (const item of order.items || []) {
      const product = await db.collection("products").findOne({ id: item.productId });
      assert.ok(
        product,
        `order ${order.id} points at ${item.productId}, which must still exist`
      );
    }
  }

  assert.equal(result.preservedProducts.length, 0, "nothing needed preserving");
  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    0,
    "the untouched product was removed"
  );
});

test("an order that commits just before the claim keeps the product", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  /*
   * The sale wins the race: it lands before the claim. The recheck must see it
   * and keep the product rather than deleting something a customer just bought.
   */
  await takeStockOnce(db, { productId: "new-1" }, 1, "order:before-claim", {
    movement: ({ before, after, delta }) => ({
      productId: "new-1",
      before,
      after,
      delta,
      reason: "Website order",
      source: "website_order",
      claimKey: "order:before-claim",
    }),
  });

  await db.collection("orders").insertOne(
    makeOrder({
      id: "ord-before",
      items: [{ productId: "new-1", name: "Imported Widget 1", unitPrice: 5000, qty: 1 }],
    })
  );

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "the ordered product is kept"
  );
  assert.equal(result.preservedProducts.length, 1, "and reported");
  /*
   * The reason names the use. Either signal is correct and both are true here
   * — the stock was taken and an order exists — so the assertion accepts
   * either rather than pinning the order of the checks.
   */
  assert.match(result.preservedProducts[0].reason, /order|sold/);

  const product = await db.collection("products").findOne({ id: "new-1" });
  assert.equal(product[DELETING_FIELD], undefined, "the claim was released");
});

/* ================================================================== *
 * 3. A POS sale or adjustment during the window
 * ================================================================== */

test("a POS sale during the deletion window cannot mutate the product", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  let saleOutcome = "not attempted";
  const hook = duringClaim(db, async () => {
    const attempt = await takeStockOnce(db, { productId: "new-1" }, 1, "pos:during-delete", {});
    saleOutcome = attempt.outcome;
  });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });
  hook.restore();

  assert.equal(saleOutcome, "being_deleted", "the POS sale was refused by the claim");
  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    0,
    "and the unused product was still removed"
  );
  assert.equal(result.preservedProducts.length, 0);
});

test("an admin adjustment during the deletion window cannot mutate the product", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  let adjustmentError = null;
  const hook = duringClaim(db, async () => {
    try {
      await adjustStock(db, { productId: "new-1" }, "add", 3, { expectedBefore: 4 });
    } catch (error) {
      adjustmentError = error;
    }
  });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });
  hook.restore();

  assert.ok(adjustmentError, "the adjustment was refused");
  assert.match(String(adjustmentError.message), /being removed by an import rollback/);
  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    0,
    "the unused product was still removed"
  );
  assert.equal(result.preservedProducts.length, 0);
});

test("a sale landing at the last instant before the delete is caught by the filter", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  /*
   * The claim supposedly blocks new writers. This test assumes it did not —
   * it writes directly, bypassing the guard — and checks that the delete's own
   * filter refuses anyway. Belt and braces: the lifecycle must not depend on
   * every writer behaving.
   */
  let removed;

  const hook = beforeDelete(db, async () => {
    await db.collection("products").updateOne(
      { id: "new-1" },
      { $set: { "~touch.by": "pos_sale" }, $inc: { "~touch.rev": 1 } }
    );
  });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });
  hook.restore();
  removed = await db.collection("products").countDocuments({ id: "new-1" });

  assert.equal(removed, 1, "the product was kept, not deleted on a stale decision");
  assert.equal(result.preservedProducts.length, 1, "and the operator is told");
});

/* ================================================================== *
 * 4. Pending movement history
 * ================================================================== */

test("a product with an owed pending movement is not deleted until history is safe", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  /*
   * Give the product a stock change whose ledger entry is still on the product
   * — the crash state where the change landed but the ledger write did not.
   */
  await db.collection("products").updateOne(
    { id: "new-1" },
    {
      $set: {
        stock: 3,
        "~pendingMovements": [
          {
            productId: "new-1",
            before: 4,
            after: 3,
            delta: -1,
            reason: "POS sale",
            source: "pos_sale",
            claimKey: "pos:owed-1",
          },
        ],
      },
    }
  );

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  /*
   * Either the entry was drained into the ledger and the product removed, or
   * the product was kept. What must never happen is the product disappearing
   * while its only copy of that history disappears with it.
   */
  const movements = await db
    .collection("stock_movements")
    .find({ productId: "new-1" })
    .toArray();
  const product = await db.collection("products").findOne({ id: "new-1" });

  if (product) {
    assert.equal(result.preservedProducts.length, 1, "a kept product is reported");
    const stillPending = product["~pendingMovements"] || [];
    assert.ok(
      stillPending.length > 0 || movements.length > 0,
      "the history exists somewhere — on the product or in the ledger"
    );
  } else {
    assert.ok(
      movements.some((m) => m.claimKey === "pos:owed-1"),
      "the owed movement reached the ledger before the product was removed"
    );
  }
});

test("pending movement history is preserved in the ledger when the product is removed", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  /*
   * The owed entry describes a sale that already moved stock. The product's own
   * figures are brought back to what the create row says, so this test isolates
   * the pending-movement rule — otherwise the value guard would (correctly)
   * refuse the delete for a different reason and prove nothing about history.
   */
  await db.collection("products").updateOne(
    { id: "new-1" },
    {
      $set: {
        "~pendingMovements": [
          {
            productId: "new-1",
            before: 4,
            after: 3,
            delta: -1,
            reason: "POS sale",
            source: "pos_sale",
            claimKey: "pos:owed-2",
          },
        ],
      },
    }
  );

  await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  /*
   * The drain runs before the delete. Whether or not the product went, the
   * entry must be readable in the ledger afterwards — that is what "history
   * was preserved" means.
   */
  const movement = await db
    .collection("stock_movements")
    .findOne({ claimKey: "pos:owed-2" });

  assert.ok(movement, "the owed movement was written to the ledger");
  assert.equal(movement.before, 4, "with the values from the original change");
  assert.equal(movement.after, 3);
});

test("a product is kept when its owed history cannot be drained", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  await db.collection("products").updateOne(
    { id: "new-1" },
    { $set: { "~pendingMovements": [
      {
        productId: "new-1",
        before: 4,
        after: 3,
        delta: -1,
        reason: "POS sale",
        source: "pos_sale",
        claimKey: "pos:undrainable",
      },
    ] } }
  );

  /*
   * Make the ledger write fail, as it would on a full disk or a refused write.
   * Deleting the product now would destroy the only record of that sale.
   */
  const movements = db.collection("stock_movements");
  const originalInsert = movements.insertOne.bind(movements);
  movements.insertOne = async () => {
    throw new Error("simulated ledger write failure");
  };

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  movements.insertOne = originalInsert;

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "the product is kept rather than losing its history"
  );
  assert.equal(result.preservedProducts.length, 1, "and reported for review");
  assert.match(result.preservedProducts[0].reason, /owed|history/);
});

/* ================================================================== *
 * 5. A crash after preserving a product
 * ================================================================== */

test("a crash after preserving a product still leaves the review item visible", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());

  await db.collection("orders").insertOne(
    makeOrder({
      id: "ord-crash",
      items: [{ productId: "new-1", name: "Imported Widget 1", unitPrice: 5000, qty: 1 }],
    })
  );

  /*
   * Simulate the process dying immediately after the batch recorded the review
   * item but before the rollback finished. Done by stopping the rollback at
   * the point it finalises the batch status.
   */
  /*
   * Kill the process at the very last step: writing the batch's final status.
   *
   * `recordManualReview` runs earlier, as each product is preserved, and must
   * already have landed. Blocking every status write would also block the
   * intermediate "rolling_back" write at the start and prove nothing about
   * surviving a crash *after* the review note was saved.
   */
  const batches = db.collection("import_batches");
  const originalUpdate = batches.updateOne.bind(batches);
  let statusWrites = 0;
  batches.updateOne = async (filter, update, options) => {
    if (update?.$set && "status" in update.$set) {
      statusWrites += 1;
      /* 1 = set to "rolling_back" at the start; 2 = the final verdict. */
      if (statusWrites >= 2) {
        throw new Error("simulated crash before the batch was finalised");
      }
    }
    return originalUpdate(filter, update, options);
  };

  await assert.rejects(
    () => rollbackBatch(db, BATCH, { reason: "import cancelled" }),
    "the rollback died before finishing"
  );
  batches.updateOne = originalUpdate;

  /*
   * The batch document must still carry the review item. This is the whole
   * point of writing it as each product is preserved rather than at the end.
   */
  const batch = await db.collection("import_batches").findOne({ _id: BATCH });
  assert.ok(Array.isArray(batch.manualReview) && batch.manualReview.length === 1, "the item survived");
  assert.equal(batch.manualReview[0].productId, "new-1");
  assert.match(batch.manualReview[0].reason, /order/);
  assert.notEqual(batch.status, "rolled_back", "the batch is not treated as resolved");

  /* And a later recovery run shows it. */
  const report = await runRecovery(db);
  const listed = report.outstanding.manualReview.find((item) => item.productId === "new-1");
  assert.ok(listed, "inventory:recover lists the preserved product");
  assert.match(listed.reason, /order/);
  assert.equal(report.incomplete, true, "so the command exits non-zero");
});

test("a batch that kept a product is never treated as fully resolved", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());
  await db.collection("orders").insertOne(
    makeOrder({
      id: "ord-stuck",
      items: [{ productId: "new-1", name: "Imported Widget 1", unitPrice: 5000, qty: 1 }],
    })
  );

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });
  assert.equal(result.preservedProducts.length, 1);

  const batch = await db.collection("import_batches").findOne({ _id: BATCH });
  assert.equal(
    batch.status,
    "rolling_back",
    "the batch keeps asking for attention instead of claiming completion"
  );

  const report = await runRecovery(db);
  assert.equal(report.incomplete, true, "recovery reports outstanding work");
  assert.equal(report.outstanding.manualReview.length, 1);
});

test("clearing the review item lets the batch settle", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());
  await db.collection("orders").insertOne(
    makeOrder({
      id: "ord-cleared",
      items: [{ productId: "new-1", name: "Imported Widget 1", unitPrice: 5000, qty: 1 }],
    })
  );

  await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  /*
   * The operator deals with it: removes the order reference and clears the
   * review note by hand, then records the batch as finished. The system must
   * allow that without inventing more work.
   */
  await db.collection("orders").deleteMany({ id: "ord-cleared" });
  await db.collection("products").deleteOne({ id: "new-1" });
  await db.collection("import_batches").updateOne(
    { _id: BATCH },
    { $set: { manualReview: [], status: "rolled_back" } }
  );

  const report = await runRecovery(db);
  assert.equal(report.outstanding.manualReview.length, 0, "the review note is gone");
  assert.equal(report.incomplete, false, "and recovery is satisfied");
});

test("a failed manual-review write leaves the batch recoverable", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());
  await db.collection("orders").insertOne(
    makeOrder({
      id: "ord-review-write-failure",
      items: [{ productId: "new-1", name: "Imported Widget 1", unitPrice: 5000, qty: 1 }],
    })
  );

  const batches = db.collection("import_batches");
  const originalUpdate = batches.updateOne.bind(batches);
  let failedReviewWrite = false;
  batches.updateOne = async (filter, update, options) => {
    if (!failedReviewWrite && update?.$push?.manualReview) {
      failedReviewWrite = true;
      throw new Error("simulated review-store failure");
    }
    return originalUpdate(filter, update, options);
  };
  const first = await rollbackBatch(db, BATCH, { reason: "import cancelled" });
  batches.updateOne = originalUpdate;

  assert.equal(first.complete, false, "the failed durable note is not hidden");
  assert.equal((await batches.findOne({ _id: BATCH })).status, "rolling_back");
  assert.equal(await db.collection("products").countDocuments({ id: "new-1" }), 1);

  await rollbackBatch(db, BATCH, { reason: "import cancelled; retry" });
  const batch = await batches.findOne({ _id: BATCH });
  assert.equal(batch.status, "rolling_back", "a persisted review keeps the batch open");
  assert.equal(batch.manualReview.length, 1);
  assert.equal(batch.manualReview[0].productId, "new-1");
});

test("an expired deletion lease does not strand stock operations", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan());
  await db.collection("products").updateOne(
    { id: "new-1" },
    { $set: { [DELETING_FIELD]: { batchId: "crashed", at: new Date(Date.now() - 5 * 60_000), expiresAt: new Date(Date.now() - 60_000) } } }
  );

  const result = await takeStockOnce(db, { productId: "new-1" }, 1, "order:after-expired-delete-lease");
  assert.equal(result.outcome, "applied", "the expired claim is not treated as permanent");
  assert.equal((await db.collection("products").findOne({ id: "new-1" })).stock, 3);
});

/* ================================================================== *
 * 6. The safe path still works
 * ================================================================== */

test("an untouched, unused product from a failed import is still removed", async () => {
  const db = new FakeDb();
  await runImport(db, createPlan(3));

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(result.preservedProducts.length, 0, "nothing needed keeping");
  for (const id of ["new-1", "new-2", "new-3"]) {
    assert.equal(
      await db.collection("products").countDocuments({ id }),
      0,
      `${id} was removed`
    );
  }

  const batch = await db.collection("import_batches").findOne({ _id: BATCH });
  assert.equal(batch.status, "rolled_back", "and the batch is properly resolved");
});

test("recovery removes unused products but keeps a used one, in the same run", async () => {
  const db = new FakeDb();

  /*
   * A failed import: the first create lands, the second throws, and the runner
   * rolls back in-process before returning. The second insert is made to fail
   * directly — the in-memory fake does not enforce `_id` uniqueness, so a
   * duplicate-id collision would not fail at all and the test would pass for
   * the wrong reason.
   */
  const productsCollection = db.collection("products");
  const originalInsert = productsCollection.insertOne.bind(productsCollection);
  let inserts = 0;
  productsCollection.insertOne = async (doc) => {
    inserts += 1;
    if (inserts === 2) throw new Error("simulated write failure on the second row");
    return originalInsert(doc);
  };

  const outcome = await runImport(db, createPlan(2));
  productsCollection.insertOne = originalInsert;

  assert.equal(outcome.ok, false, "the import failed, as intended");
  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    0,
    "the in-process rollback removed the row it had created"
  );

  /*
   * Now the crash shape: a batch that died *before* it could roll back.
   *
   * Recreated from the failed run's own state by putting the created ids back
   * and setting the batch to `applying`, which is exactly what a process that
   * died between the insert and the rollback leaves behind.
   */
  const restored = makeProduct({
    id: "new-1",
    slug: "new-1",
    name: "Imported Widget 1",
    price: 5000,
    stock: 4,
  });
  await db.collection("products").insertOne({
    ...restored,
    [IMPORT_STAMP_FIELD]: { batchId: BATCH, rowIndex: 0, at: new Date(), rev: 1 },
    "~touch": { rev: 1, at: new Date(), by: "import_create" },
  });
  await db.collection("products").insertOne({
    ...makeProduct({
      id: "new-3",
      slug: "new-3",
      name: "Imported Widget 3",
      price: 5000,
      stock: 4,
    }),
    [IMPORT_STAMP_FIELD]: { batchId: BATCH, rowIndex: 1, at: new Date(), rev: 1 },
    "~touch": { rev: 1, at: new Date(), by: "import_create" },
  });

  /* The customer orders the first one while it is sitting there. */
  await db.collection("orders").insertOne(
    makeOrder({
      id: "ord-mixed",
      items: [{ productId: "new-1", name: "Imported Widget 1", unitPrice: 5000, qty: 1 }],
    })
  );

  /* Leave it exactly as a dead process would: open and idle. */
  await db.collection("import_batches").updateOne(
    { _id: BATCH },
    {
      $set: {
        status: "applying",
        createdIds: ["new-1", "new-3"],
        updatedAt: new Date(Date.now() - 30 * 60 * 1000),
      },
    }
  );

  const recovery = await recoverInterruptedBatches(db, {
    now: new Date(),
    olderThanMs: 5 * 60 * 1000,
  });
  assert.equal(recovery.recovered, 1, "the abandoned batch was processed");

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "the ordered product was kept"
  );
  assert.equal(
    await db.collection("products").countDocuments({ id: "new-3" }),
    0,
    "the unused product was removed in the same run"
  );

  const batch = await db.collection("import_batches").findOne({ _id: BATCH });
  const review = batch.manualReview || [];
  assert.equal(review.length, 1, "the kept product is recorded for review");
  assert.equal(review[0].productId, "new-1");
});
