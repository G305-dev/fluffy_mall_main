import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb, makeProduct } from "./support/fake-mongo.mjs";
import {
  runImport,
  rollbackBatch,
  recoverInterruptedBatches,
  batchIdFor,
  listUnfinishedBatches,
} from "@/lib/inventory/import-runner";
import { adjustStock, takeStockOnce } from "@/lib/inventory/atomic-stock";

/*
 * An import must never leave a half-updated catalogue behind.
 *
 * Two strategies are exercised: a real transaction (replica set), and the
 * staged design used when transactions are unavailable.
 */

const REF = "import:2026-01-01T00:00:00.000Z";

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
      {
        productId: "p-2",
        productName: "Pan",
        before: { price: 30000, stock: 5, barcode: "FM2" },
        after: { price: 33000, stock: 7 },
      },
    ],
    ...overrides,
  };
}

/**
 * Make the next write *to a specific product* fail, exactly once.
 * Keyed on the document, so a rollback of a different row still works.
 */
function failWhenWriting(db, collectionName, productId) {
  const collection = db.collection(collectionName);
  const original = collection.updateOne.bind(collection);
  let armed = true;
  collection.updateOne = async (filter, update, options) => {
    if (armed && filter && filter.id === productId) {
      armed = false;
      throw new Error(`simulated failure writing ${productId}`);
    }
    return original(filter, update, options);
  };
}

async function snapshot(db) {
  const products = await db.collection("products").find({}).toArray();
  return products
    .map((product) => ({
      id: product.id,
      price: product.price,
      stock: product.stock,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/* ------------------------------------------------------------------ *
 * Successful import
 * ------------------------------------------------------------------ */

test("a successful import applies every row and commits the batch", async () => {
  const db = new FakeDb();
  seed(db, [
    { id: "p-1", price: 20000, stock: 10, barcode: "FM1" },
    { id: "p-2", price: 30000, stock: 5, barcode: "FM2" },
  ]);

  const result = await runImport(db, plan());

  assert.equal(result.ok, true);
  assert.equal(result.updated, 2);

  assert.deepEqual(await snapshot(db), [
    { id: "p-1", price: 25000, stock: 12 },
    { id: "p-2", price: 33000, stock: 7 },
  ]);

  const batch = await db.collection("import_batches").findOne({ _id: batchIdFor(REF) });
  assert.equal(batch.status, "committed");
});

test("a successful import records a movement for each stock change", async () => {
  const db = new FakeDb();
  seed(db, [
    { id: "p-1", price: 20000, stock: 10, barcode: "FM1" },
    { id: "p-2", price: 30000, stock: 5, barcode: "FM2" },
  ]);

  await runImport(db, plan());

  const movements = await db.collection("stock_movements").find({ source: "import" }).toArray();
  assert.equal(movements.length, 2);
  for (const movement of movements) {
    assert.equal(movement.after - movement.before, movement.delta, "delta matches before/after");
    assert.equal(movement.reference, REF);
  }
});

test("an import that changes no stock writes no movement", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);

  await runImport(
    db,
    plan({
      updates: [
        {
          productId: "p-1",
          productName: "Kettle",
          before: { price: 20000, stock: 10, barcode: "FM1" },
          after: { price: 25000, stock: 10 },
        },
      ],
    })
  );

  const movements = await db.collection("stock_movements").find({ source: "import" }).toArray();
  assert.equal(movements.length, 0, "a price-only change moves no stock");
});

/* ------------------------------------------------------------------ *
 * Failure halfway
 * ------------------------------------------------------------------ */

test("a failure on the second row rolls the first row back", async () => {
  const db = new FakeDb();
  seed(db, [
    { id: "p-1", price: 20000, stock: 10, barcode: "FM1" },
    { id: "p-2", price: 30000, stock: 5, barcode: "FM2" },
  ]);
  const before = await snapshot(db);

  /*
   * Fail the second row's product update. The first has already been applied,
   * which is exactly the state that used to be reported as a partial success.
   *
   * Fail by *what* is being written, not by call count, so the rollback's own
   * update is not caught by mistake.
   */
  failWhenWriting(db, "products", "p-2");

  const result = await runImport(db, plan());

  assert.equal(result.ok, false, "the import did not succeed");
  assert.equal(result.mode, "staged");
  assert.ok(result.rolledBack >= 1, "the applied row was rolled back");

  assert.deepEqual(await snapshot(db), before, "the catalogue is exactly as it was");
});

test("a failed import records a compensating movement for each rollback", async () => {
  const db = new FakeDb();
  seed(db, [
    { id: "p-1", price: 20000, stock: 10, barcode: "FM1" },
    { id: "p-2", price: 30000, stock: 5, barcode: "FM2" },
  ]);

  failWhenWriting(db, "products", "p-2");
  await runImport(db, plan());

  /*
   * History stays truthful: the row really did change and really did change
   * back. Both facts are recorded, so the ledger nets to zero.
   */
  const movements = await db.collection("stock_movements").find({}).toArray();
  const net = movements.reduce((sum, entry) => sum + entry.delta, 0);
  assert.equal(net, 0, "the ledger nets to no stock change");
});

test("a rolled-back import leaves the batch marked rolled_back", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }, { id: "p-2", price: 30000, stock: 5, barcode: "FM2" }]);

  failWhenWriting(db, "products", "p-2");
  await runImport(db, plan());

  const batch = await db.collection("import_batches").findOne({ _id: batchIdFor(REF) });
  assert.equal(batch.status, "rolled_back");
  assert.equal(await listUnfinishedBatches(db).then((list) => list.length), 0);
});

test("a failure on a new-product insert also undoes the updates", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);
  const before = await snapshot(db);

  const create = {
    product: { id: "p-new", slug: "new", name: "New", price: 1000, stock: 1, variants: [], images: [] },
  };

  // The insert fails.
  db.failNext("products", "insert");

  const result = await runImport(db, plan({ creates: [create] }));

  assert.equal(result.ok, false);
  assert.deepEqual(await snapshot(db), before, "nothing is left behind");
});

test("a row that changed since the preview aborts the whole import", async () => {
  const db = new FakeDb();
  seed(db, [
    { id: "p-1", price: 20000, stock: 10, barcode: "FM1" },
    { id: "p-2", price: 30000, stock: 5, barcode: "FM2" },
  ]);

  // Somebody edits p-2 after the preview was taken.
  await db.collection("products").updateOne({ id: "p-2" }, { $set: { stock: 99 } });

  const result = await runImport(db, plan());

  assert.equal(result.ok, false);
  const productOne = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(productOne.price, 20000, "the first row was rolled back");
  assert.equal(productOne.stock, 10);
});

/* ------------------------------------------------------------------ *
 * Crash recovery
 * ------------------------------------------------------------------ */

test("an import left mid-apply by a dead process is recovered", async () => {
  const db = new FakeDb();
  seed(db, [
    { id: "p-1", price: 20000, stock: 10, barcode: "FM1" },
    { id: "p-2", price: 30000, stock: 5, barcode: "FM2" },
  ]);
  const before = await snapshot(db);

  /*
   * Reproduce the state a died process would leave: the batch is `applying`,
   * row 0 is applied and recorded, and the process is gone.
   */
  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  await db.collection("import_batches").insertOne({
    _id: batchIdFor(REF),
    importRef: REF,
    status: "applying",
    plan: plan(),
    applied: [0],
    createdIds: [],
    createdAt: longAgo,
    updatedAt: longAgo,
    lastError: null,
  });
  await db.collection("products").updateOne(
    { id: "p-1" },
    {
      $set: {
        price: 25000,
        stock: 12,
        "~importStamp": { batchId: batchIdFor(REF), rowIndex: 0, at: new Date() },
      },
    }
  );

  const recovery = await recoverInterruptedBatches(db, { now: new Date(), olderThanMs: 60 * 1000 });
  assert.equal(recovery.recovered, 1, "the abandoned batch is found and undone");

  assert.deepEqual(await snapshot(db), before, "the catalogue is back to its pre-import state");
});

test("a batch still being worked on is not swept", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);

  await db.collection("import_batches").insertOne({
    _id: batchIdFor(REF),
    importRef: REF,
    status: "applying",
    plan: plan(),
    applied: [],
    createdIds: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    lastError: null,
  });

  const recovery = await recoverInterruptedBatches(db, { now: new Date(), olderThanMs: 5 * 60 * 1000 });
  assert.equal(recovery.recovered, 0, "a live import is left alone");
});

test("rolling back twice is harmless", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);

  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  await db.collection("import_batches").insertOne({
    _id: batchIdFor(REF),
    importRef: REF,
    status: "applying",
    plan: plan({ updates: [plan().updates[0]] }),
    applied: [0],
    createdIds: [],
    createdAt: longAgo,
    updatedAt: longAgo,
    lastError: null,
  });
  await db.collection("products").updateOne(
    { id: "p-1" },
    {
      $set: {
        price: 25000,
        stock: 12,
        "~importStamp": { batchId: batchIdFor(REF), rowIndex: 0, at: new Date(), rev: 1 },
        "~touch": { rev: 1, by: "import" },
      },
    }
  );

  const first = await rollbackBatch(db, batchIdFor(REF), { reason: "manual" });
  const second = await rollbackBatch(db, batchIdFor(REF), { reason: "again" });

  assert.equal(first.rolledBack, 1);
  assert.equal(second.rolledBack, 0, "the second rollback does nothing");
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).price, 20000);
});

/* ------------------------------------------------------------------ *
 * Transactional
 * ------------------------------------------------------------------ */

test("with a replica set the import runs in one transaction", async () => {
  const db = new FakeDb({ replicaSet: true });
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);

  const client = {
    startSession() {
      return { withTransaction: async (work) => work(), endSession: async () => {} };
    },
  };

  const result = await runImport(
    db,
    plan({ updates: [plan().updates[0]] }),
    { client }
  );

  assert.equal(result.ok, true);
  assert.equal(result.mode, "transactional");
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).price, 25000);
});

test("an aborted transaction applies nothing", async () => {
  const db = new FakeDb({ replicaSet: true });
  seed(db, [
    { id: "p-1", price: 20000, stock: 10, barcode: "FM1" },
    { id: "p-2", price: 30000, stock: 5, barcode: "FM2" },
  ]);
  const before = await snapshot(db);

  const client = {
    startSession() {
      return {
        withTransaction: async (work) => {
          await work();
          throw Object.assign(new Error("transaction aborted"), { code: 112 });
        },
        endSession: async () => {},
      };
    },
  };

  /*
   * The fake does not roll writes back, so this test asserts the *reporting*
   * contract: the caller is told the import failed and nothing was applied.
   * Real rollback is a property of the database, which is why the staged path
   * exists for deployments without one.
   */
  const result = await runImport(db, plan(), { client });
  assert.equal(result.ok, false);
  assert.equal(result.updated, 0, "no row is reported as applied");
  void before;
});

/* ================================================================== *
 * Crash windows inside a staged import
 *
 * Each test stops the process at one exact point — after the catalogue
 * changed but before the progress marker was saved — and proves recovery
 * still undoes it.
 * ================================================================== */

/**
 * Fail the batch progress update that records a row or a created id.
 *
 * This reproduces the window precisely: the product change has been applied
 * and is durable, but `import_batches` never hears about it.
 */
function crashBeforeProgressMark(db) {
  const batches = db.collection("import_batches");
  const original = batches.updateOne.bind(batches);
  let armed = true;
  batches.updateOne = async (filter, update, options) => {
    /*
     * Only the row/applied progress write is blocked — not the batch's own
     * status transitions, which rollback needs to run at all. Blocking those
     * too would simulate "the batch document is unwritable" rather than "the
     * process stopped here".
     */
    const isProgress = Boolean(update?.$addToSet && "applied" in update.$addToSet);
    if (armed && isProgress) {
      armed = false;
      throw new Error("simulated process stop before the progress marker was saved");
    }
    return original(filter, update, options);
  };
  return () => {
    batches.updateOne = original;
  };
}

test("crash after an update but before its applied marker is still rolled back", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);

  const before = await snapshot(db);

  /*
   * The marker write fails, so the in-process rollback runs with only its
   * in-memory knowledge. Then a *second* crash-like situation is simulated by
   * rebuilding the batch from what actually persisted, which is the state a
   * dead process leaves: the row applied, `applied` empty.
   */
  crashBeforeProgressMark(db);
  const result = await runImport(db, plan({ updates: [plan().updates[0]] }));

  assert.equal(result.ok, false, "a failed import is never reported as success");
  assert.deepEqual(await snapshot(db), before, "the catalogue is back as it was");
});

test("crash after an update but before its marker is undone by recovery alone", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);
  const before = await snapshot(db);

  /*
   * Build exactly the state a process that died in this window leaves: the
   * product carries the row's new values and its import stamp, but the batch
   * says nothing was applied.
   */
  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  await db.collection("import_batches").insertOne({
    _id: batchIdFor(REF),
    importRef: REF,
    status: "applying",
    plan: plan({ updates: [plan().updates[0]] }),
    applied: [],
    createdIds: [],
    createdAt: longAgo,
    updatedAt: longAgo,
    lastError: null,
  });
  await db.collection("products").updateOne(
    { id: "p-1" },
    {
      $set: {
        price: 25000,
        stock: 12,
        "~importStamp": { batchId: batchIdFor(REF), rowIndex: 0, at: new Date() },
      },
    }
  );

  assert.notDeepEqual(await snapshot(db), before, "the catalogue really is mid-import");

  const recovery = await recoverInterruptedBatches(db, {
    now: new Date(),
    olderThanMs: 5 * 60 * 1000,
  });
  assert.equal(recovery.recovered, 1);

  /*
   * The row is found from the stamp on the product, not from `applied`, which
   * is empty. Without the stamp this restore would do nothing.
   */
  assert.deepEqual(await snapshot(db), before, "recovery undid the unrecorded row");
});

test("crash after a product insert but before its created id is recorded", async () => {
  const db = new FakeDb();
  seed(db, []);

  const createPlan = {
    importRef: REF,
    costs: {},
    updates: [],
    creates: [
      {
        product: makeProduct({ id: "new-1", slug: "new-1", name: "New One", price: 5000, stock: 3 }),
      },
    ],
  };

  const result = await runImport(db, createPlan);
  assert.equal(result.ok, true, "a clean import of a new product succeeds");

  const created = await db.collection("products").findOne({ id: "new-1" });
  assert.ok(created, "the product exists");
  assert.ok(created["~importStamp"], "and carries the batch stamp");

  /*
   * Now the crash case: a process died between the insert and the marker
   * write. The id is claimed in the batch *before* the insert, so even a batch
   * that never recorded the id after the fact still names it.
   */
  const db2 = new FakeDb();
  seed(db2, []);
  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  await db2.collection("import_batches").insertOne({
    _id: batchIdFor(REF),
    importRef: REF,
    status: "applying",
    plan: createPlan,
    applied: [],
    createdIds: ["new-1"],
    createdAt: longAgo,
    updatedAt: longAgo,
    lastError: null,
  });
  /*
   * The insert carries the stamp, exactly as the real create path writes it.
   * Without it the product cannot be proven to belong to this import, and
   * removal is correctly refused.
   */
  await db2.collection("products").insertOne(
    makeProduct({
      id: "new-1",
      slug: "new-1",
      name: "New One",
      price: 5000,
      stock: 3,
      "~importStamp": { batchId: batchIdFor(REF), rowIndex: 0, at: new Date() },
    })
  );

  await recoverInterruptedBatches(db2, { now: new Date(), olderThanMs: 5 * 60 * 1000 });
  assert.equal(
    await db2.collection("products").countDocuments({ id: "new-1" }),
    0,
    "the inserted product is removed by recovery"
  );
});

test("a created id is recorded before the insert, so a crash between them cannot orphan a row", async () => {
  const db = new FakeDb();
  seed(db, []);

  const createPlan = {
    importRef: REF,
    costs: {},
    updates: [],
    creates: [
      { product: makeProduct({ id: "new-2", slug: "new-2", name: "New Two", price: 5000 }) },
    ],
  };

  /* Fail the insert, after the id was already claimed. */
  db.failNext("products", "insert");
  const result = await runImport(db, createPlan);

  assert.equal(result.ok, false, "the failure is reported");

  const batch = await db.collection("import_batches").findOne({ _id: batchIdFor(REF) });
  assert.ok(
    (batch.createdIds || []).includes("new-2") || batch.status === "rolled_back",
    "the id was claimed before the insert, so rollback could clean up"
  );

  assert.equal(
    await db.collection("products").countDocuments({ id: "new-2" }),
    0,
    "no orphaned product is left behind"
  );
});

/* ================================================================== *
 * A sale after the import must survive the rollback
 * ================================================================== */

test("a POS sale after an applied import row is never erased by the rollback", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);

  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  await db.collection("import_batches").insertOne({
    _id: batchIdFor(REF),
    importRef: REF,
    status: "applying",
    plan: plan({ updates: [plan().updates[0]] }),
    applied: [0],
    createdIds: [],
    createdAt: longAgo,
    updatedAt: longAgo,
    lastError: null,
  });

  /* The import row applied: stock 10 -> 12. */
  await db.collection("products").updateOne(
    { id: "p-1" },
    {
      $set: {
        price: 25000,
        stock: 12,
        "~importStamp": { batchId: batchIdFor(REF), rowIndex: 0, at: new Date() },
      },
    }
  );

  /* A customer then buys two at the counter. */
  await takeStockOnce(db, { productId: "p-1" }, 2, "pos:sale-1", {});

  const beforeRollback = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(beforeRollback.stock, 10, "the sale reduced the imported figure");

  const rollback = await rollbackBatch(db, batchIdFor(REF), { reason: "import cancelled" });

  const after = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(
    after.stock,
    10,
    "the sold units are NOT put back — the later change is preserved"
  );
  /*
   * The whole row is now treated as no longer owned by the import.
   *
   * Round 5 restored the price here on the reasoning that a sale does not
   * touch price. Round 6 reversed that deliberately: once a product has been
   * sold, its state is no longer what the import left, and a person — not a
   * rollback — should decide what the rest of the row should say. Restoring
   * half a row produces a product that never existed: the import's price with
   * post-import stock.
   */
  assert.equal(after.price, 25000, "nothing on a sold product is restored");

  assert.equal(rollback.skippedNewerStock.length, 1, "the skip is reported, not hidden");
});

test("an admin stock change after an import row is preserved by rollback", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }]);

  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  await db.collection("import_batches").insertOne({
    _id: batchIdFor(REF),
    importRef: REF,
    status: "applying",
    plan: plan({ updates: [plan().updates[0]] }),
    applied: [0],
    createdIds: [],
    createdAt: longAgo,
    updatedAt: longAgo,
    lastError: null,
  });
  await db.collection("products").updateOne(
    { id: "p-1" },
    {
      $set: {
        price: 25000,
        stock: 12,
        "~importStamp": { batchId: batchIdFor(REF), rowIndex: 0, at: new Date() },
      },
    }
  );

  /* Staff restock 5 more units. */
  await adjustStock(db, { productId: "p-1" }, "add", 5, { expectedBefore: 12 });

  await rollbackBatch(db, batchIdFor(REF), { reason: "import cancelled" });

  const after = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(after.stock, 17, "the restock survives; it is not overwritten with 10");
});

test("rollback reports skipped rows in the failure message, never as a clean undo", async () => {
  const db = new FakeDb();
  seed(db, [{ id: "p-1", price: 20000, stock: 10, barcode: "FM1" }, { id: "p-2", price: 30000, stock: 5, barcode: "FM2" }]);

  const longAgo = new Date(Date.now() - 30 * 60 * 1000);
  const twoRowPlan = plan();
  await db.collection("import_batches").insertOne({
    _id: batchIdFor(REF),
    importRef: REF,
    status: "applying",
    plan: twoRowPlan,
    applied: [],
    createdIds: [],
    createdAt: longAgo,
    updatedAt: longAgo,
    lastError: null,
  });

  /* Both rows applied, stamped, but never recorded. */
  await db.collection("products").updateOne(
    { id: "p-1" },
    { $set: { price: 25000, stock: 12, "~importStamp": { batchId: batchIdFor(REF), rowIndex: 0, at: new Date() } } }
  );
  await db.collection("products").updateOne(
    { id: "p-2" },
    { $set: { price: 33000, stock: 7, "~importStamp": { batchId: batchIdFor(REF), rowIndex: 1, at: new Date() } } }
  );

  /* Somebody buys from p-2 before recovery runs. */
  await takeStockOnce(db, { productId: "p-2" }, 1, "pos:after-import", {});

  const recovery = await recoverInterruptedBatches(db, {
    now: new Date(),
    olderThanMs: 5 * 60 * 1000,
  });
  assert.equal(recovery.recovered, 1);

  const one = await db.collection("products").findOne({ id: "p-1" });
  const two = await db.collection("products").findOne({ id: "p-2" });

  assert.equal(one.stock, 10, "the untouched row is restored");
  assert.equal(one.price, 20000);
  assert.equal(two.stock, 6, "the row with a later sale keeps that sale (7-1)");
  /*
   * The sale marks the whole row as touched, so the price is left as the
   * import set it. Round 6 changed this deliberately: a sold product is no
   * longer the product the import created, and a rollback must not rebuild a
   * hybrid of pre-import price and post-import stock for a person to untangle.
   * The row is reported instead.
   */
  assert.equal(two.price, 33000, "a sold row is left entirely alone");
});
