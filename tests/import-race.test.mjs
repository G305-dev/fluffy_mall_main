import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import {
  runImport,
  rollbackBatch,
  batchIdFor,
  recoverInterruptedBatches,
} from "@/lib/inventory/import-runner";
import { takeStockOnce, adjustStock } from "@/lib/inventory/atomic-stock";
import { runRecovery } from "@/lib/inventory/recovery";

/*
 * Import rollback against a concurrent sale or edit.
 *
 * The dangerous shape is a read-then-write: rollback reads the product, decides
 * the pre-import value is safe to restore, and then writes — while a POS sale
 * or an admin adjustment lands in between. An earlier version of `undoRow`
 * computed its guards from a read but then wrote with a filter matching only
 * `{ id }`, so that window let the rollback overwrite newer stock.
 *
 * Every test here therefore **pauses the rollback after its read**, performs a
 * real stock change, and only then lets it continue. A test that merely
 * interleaves logically would not prove the filter carries the guard.
 */

const REF = "import:race";
const BATCH = batchIdFor(REF);

function seed(db, products) {
  for (const product of products) {
    db.collection("products").docs.push(makeProduct(product));
  }
}

function plan(overrides = {}) {
  return {
    importRef: REF,
    costs: {},
    creates: [],
    updates: [
      {
        productId: "p-1",
        productName: "Kettle",
        before: { price: 20000, stock: 10, barcode: "FM1" },
        after: { price: 25000, stock: 12 },
      },
    ],
    ...overrides,
  };
}

/**
 * Let `duringRollback` run at the moment the rollback is about to write stock.
 *
 * `undoRow` no longer reads-then-writes: it issues a compare-and-set whose
 * filter carries the stock value the import wrote. So the meaningful window to
 * test is not "after its read" but "just before its write" — the instant a
 * competing sale could still land.
 *
 * The hook fires once, on the first stock-restoring write, and is awaited
 * before that write proceeds. Whatever the competing change does to stock is
 * therefore guaranteed to be visible to the filter when the write runs.
 */
function interposeBeforeStockWrite(db, duringRollback) {
  const products = db.collection("products");
  const originalUpdateOne = products.updateOne.bind(products);

  let fired = false;

  products.updateOne = async (filter, update, options) => {
    const touchesStock = update && update.$set && "stock" in update.$set;
    if (!fired && touchesStock) {
      fired = true;
      await duringRollback();
    }
    return originalUpdateOne(filter, update, options);
  };

  return {
    get fired() {
      return fired;
    },
    restore() {
      products.updateOne = originalUpdateOne;
    },
  };
}

/** Put a product into the state "an import row applied but was never recorded". */
async function seedAppliedRow(db, { stock = 12, price = 25000, batchId = BATCH, rowIndex = 0 } = {}) {
  await db.collection("products").updateOne(
    { id: "p-1" },
    {
      $set: {
        price,
        stock,
        "~importStamp": { batchId, rowIndex, at: new Date() },
      },
    }
  );
}

async function seedBatch(db, { applied = [], createdIds = [], updates = plan().updates } = {}) {
  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  await db.collection("import_batches").insertOne({
    _id: BATCH,
    importRef: REF,
    status: "applying",
    plan: { importRef: REF, costs: {}, creates: [], updates },
    applied,
    createdIds,
    createdAt: longAgo,
    updatedAt: longAgo,
    lastError: null,
  });
}

/* ================================================================== *
 * 1. A sale between the rollback's read and its write
 * ================================================================== */

test("a POS sale landing after the rollback read is preserved, not overwritten", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);
  await seedBatch(db, { applied: [0] });
  await seedAppliedRow(db, { stock: 12, price: 25000 });

  let soldStock;
  const pause = interposeBeforeStockWrite(db, async () => {
    /* A customer buys one unit at the counter, mid-rollback. */
    await takeStockOnce(db, { productId: "p-1" }, 1, "pos:mid-rollback", {});
    soldStock = (await db.collection("products").findOne({ id: "p-1" })).stock;
    assert.equal(soldStock, 11, "the sale really landed");
  });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });
  pause.restore();

  const after = await db.collection("products").findOne({ id: "p-1" });

  assert.equal(
    after.stock,
    11,
    "the sale is preserved — the rollback did not put the pre-import 10 back"
  );
  assert.equal(
    after.price,
    25000,
    "once a post-import write lands, rollback leaves the whole row intact for review"
  );

  assert.equal(result.skippedNewerStock.length, 1, "the skipped stock is reported");
  assert.ok(
    result.skippedNewerStock.includes("p-1"),
    "the report names the product whose stock moved"
  );
});

test("an admin adjustment landing after the rollback read is preserved", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);
  await seedBatch(db, { applied: [0] });
  await seedAppliedRow(db, { stock: 12, price: 25000 });

  const pause = interposeBeforeStockWrite(db, async () => {
    /* Staff restock three units while the rollback is mid-flight. */
    await adjustStock(db, { productId: "p-1" }, "add", 3, { expectedBefore: 12 });
  });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });
  pause.restore();

  const after = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(after.stock, 15, "the restock survives: 12 + 3, not 10");
  assert.equal(result.skippedNewerStock.length, 1);
});

test("a competing write just before the rollback write never loses the newer value", async () => {
  /*
   * Two routes to the same race — a POS sale and an admin adjustment — each
   * landing in the gap before the rollback's own write. Both must leave the
   * outside value in place.
   */
  const routes = [
    {
      name: "POS sale",
      run: (db) => takeStockOnce(db, { productId: "p-1" }, 2, "pos:race", {}),
    },
    {
      name: "admin adjustment",
      run: (db) => adjustStock(db, { productId: "p-1" }, "remove", 2, { expectedBefore: 12 }),
    },
  ];

  for (const route of routes) {
    const db = new FakeDb();
    seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);
    await seedBatch(db, { applied: [0] });
    await seedAppliedRow(db, { stock: 12, price: 25000 });

    let observed;
    const hook = interposeBeforeStockWrite(db, async () => {
      await route.run(db);
      observed = (await db.collection("products").findOne({ id: "p-1" })).stock;
    });

    await rollbackBatch(db, BATCH, { reason: "import cancelled" });
    hook.restore();

    assert.equal(hook.fired, true, `${route.name}: the hook really fired`);
    const after = (await db.collection("products").findOne({ id: "p-1" })).stock;
    assert.equal(
      after,
      observed,
      `${route.name}: the value the outside world set is the one that remains`
    );
    assert.equal(after, 10, `${route.name}: 12 - 2, not the pre-import 10`);
  }
});

test("with no concurrent change the rollback restores everything", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);
  await seedBatch(db, { applied: [0] });
  await seedAppliedRow(db, { stock: 12, price: 25000 });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  const after = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(after.stock, 10);
  assert.equal(after.price, 20000);
  assert.equal(after["~importStamp"], undefined, "the stamp is cleared");
  assert.equal(result.skippedNewerStock.length, 0);
});

/* ================================================================== *
 * 2. Deleting imported products safely
 * ================================================================== */

function createPlan() {
  return {
    importRef: REF,
    costs: {},
    updates: [],
    creates: [
      {
        product: makeProduct({
          id: "new-1",
          slug: "new-1",
          name: "Imported Widget",
          price: 5000,
          stock: 4,
        }),
      },
    ],
  };
}

test("an untouched product created by the failed import is still removed", async () => {
  const db = new FakeDb();
  seed(db, []);

  await runImport(db, createPlan());
  assert.ok(await db.collection("products").findOne({ id: "new-1" }), "the import created it");

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    0,
    "an unused imported product is removed"
  );
  assert.equal(result.preservedProducts.length, 0, "nothing needed keeping");
});

test("an imported product a customer ordered is preserved and reported", async () => {
  const db = new FakeDb();
  seed(db, []);

  await runImport(db, createPlan());

  /* A customer orders it. */
  await db.collection("orders").insertOne(
    makeOrder({
      id: "ord-1",
      items: [{ productId: "new-1", name: "Imported Widget", unitPrice: 5000, qty: 1 }],
    })
  );

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "the ordered product is NOT deleted"
  );
  assert.equal(result.preservedProducts.length, 1, "and the skip is reported");
  assert.equal(result.preservedProducts[0].productId, "new-1");
  assert.match(result.preservedProducts[0].reason, /order/);

  /*
   * The order still points at a product that exists — the reason the delete
   * had to be refused.
   */
  const order = await db.collection("orders").findOne({ id: "ord-1" });
  const product = await db.collection("products").findOne({ id: order.items[0].productId });
  assert.ok(product, "no order is left referencing a deleted product");
});

test("an imported product that was sold at the POS is preserved", async () => {
  const db = new FakeDb();
  seed(db, []);

  await runImport(db, createPlan());

  await takeStockOnce(db, { productId: "new-1" }, 1, "pos:new-1", {
    movement: ({ before, after, delta }) => ({
      productId: "new-1",
      before,
      after,
      delta,
      reason: "POS sale",
      source: "pos_sale",
      claimKey: "pos:new-1",
    }),
  });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "a sold product is kept"
  );
  assert.equal(result.preservedProducts.length, 1);
  assert.match(
    result.preservedProducts[0].reason,
    /sold/,
    "the reason names the sale rather than a raw cause string"
  );
});

test("an imported product that was edited is preserved", async () => {
  const db = new FakeDb();
  seed(db, []);

  await runImport(db, createPlan());

  /*
   * Staff change the price by hand, exactly as the admin route does it: the
   * price and the revision bump land in one update.
   *
   * This test previously accepted either outcome — "removed, or reported" —
   * which could never fail. It now pins the requirement: an edited product is
   * kept.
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
  assert.equal(result.preservedProducts.length, 1, "the skip is reported");
  assert.match(result.preservedProducts[0].reason, /edited/);
});

test("an edit that bypasses the route (price only, no revision) still protects the product", async () => {
  const db = new FakeDb();
  seed(db, []);

  await runImport(db, createPlan());

  /*
   * A writer that forgets to bump the revision — a script, an older deployment,
   * a direct database edit. The revision cannot catch it.
   *
   * The delete's own filter compares the values against the create row, so an
   * edited product is still refused. Without this the edit was erased silently:
   * the product was deleted and `preservedProducts` was empty, so nobody was
   * told anything had been lost.
   */
  await db.collection("products").updateOne({ id: "new-1" }, { $set: { price: 6000 } });

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "the edited product is kept"
  );
  assert.equal(result.preservedProducts.length, 1, "and reported for review");
  assert.match(result.preservedProducts[0].reason, /changed since|no longer matches/);

  const product = await db.collection("products").findOne({ id: "new-1" });
  assert.equal(product.price, 6000, "the edit survives");
});

test("a product whose stamp has moved to another import is not deleted", async () => {
  const db = new FakeDb();
  seed(db, []);

  await runImport(db, createPlan());

  /* A later import took ownership of the same product. */
  await db.collection("products").updateOne(
    { id: "new-1" },
    { $set: { "~importStamp": { batchId: "batch:import:later", rowIndex: 0, at: new Date() } } }
  );

  const result = await rollbackBatch(db, BATCH, { reason: "import cancelled" });

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "another import's product is not ours to delete"
  );
  assert.equal(result.preservedProducts.length, 0, "and it is not reported as in use");
});

test("recovery preserves an ordered imported product and says so", async () => {
  const db = new FakeDb();
  seed(db, []);

  await runImport(db, createPlan());
  await db.collection("orders").insertOne(
    makeOrder({
      id: "ord-2",
      items: [{ productId: "new-1", name: "Imported Widget", unitPrice: 5000, qty: 1 }],
    })
  );

  /* Make the batch look abandoned so recovery picks it up. */
  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  await db.collection("import_batches").updateOne(
    { _id: BATCH },
    { $set: { status: "applying", updatedAt: longAgo } }
  );

  const recovery = await recoverInterruptedBatches(db, {
    now: new Date(),
    olderThanMs: 5 * 60 * 1000,
  });

  assert.equal(recovery.recovered, 1, "recovery handled the batch");
  assert.equal(
    await db.collection("products").countDocuments({ id: "new-1" }),
    1,
    "the ordered product survives recovery"
  );
});
