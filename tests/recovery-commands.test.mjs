import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import { runRecovery } from "@/lib/inventory/recovery";
import { checkInventoryHealth } from "@/lib/inventory/health";
import { placeOrder } from "@/lib/orders/checkout";
import { batchIdFor } from "@/lib/inventory/import-runner";
import { takeStockOnce } from "@/lib/inventory/atomic-stock";
import { reservationIdForOrder } from "@/lib/reservations/policy";

/*
 * The two operator commands, tested through their decision logic.
 *
 * `inventory:verify` must fail when work is outstanding, and `inventory:recover`
 * must not claim success while anything is left. Both matter more than they
 * look: a gate that passes on a broken deployment, or a recovery that reports
 * "done" with a ledger entry still owed, is how a stock problem survives to
 * the next busy day.
 */

function seed(db, stocks = { "p-1": 10 }) {
  for (const [id, stock] of Object.entries(stocks)) {
    db.collection("products").docs.push(
      makeProduct({ id, slug: id, name: `Product ${id}`, stock })
    );
  }
}

async function stockOf(db, id = "p-1") {
  return (await db.collection("products").findOne({ id })).stock;
}

function place(db, options = {}) {
  const lines = options.lines ?? [{ productId: "p-1", qty: 2 }];
  return placeOrder(db, {
    checkoutKey: options.checkoutKey ?? "key-1",
    email: "ada@example.com",
    lines,
    buildOrder: (orderId) =>
      Promise.resolve(
        makeOrder({
          id: orderId,
          items: lines.map((line) => ({
            productId: line.productId,
            name: `Product ${line.productId}`,
            unitPrice: 20000,
            qty: line.qty,
          })),
          payment: { method: "paystack", status: "pending", amount: 40000, reference: orderId },
        })
      ),
    ...(options.now ? { now: options.now } : {}),
  });
}

/** Stop the process between the deduction and the attempt progress mark. */
function crashBetweenTakeAndMark(db) {
  const attempts = db.collection("checkout_attempts");
  const original = attempts.updateOne.bind(attempts);
  let armed = true;
  attempts.updateOne = async (filter, update, options) => {
    if (armed && update?.$set && Object.keys(update.$set).some((key) => key.includes("taken"))) {
      armed = false;
      throw new Error("simulated stop between take and progress mark");
    }
    return original(filter, update, options);
  };
  return () => {
    attempts.updateOne = original;
  };
}

/* ------------------------------------------------------------------ *
 * A healthy deployment passes
 * ------------------------------------------------------------------ */

test("a clean database needs no recovery", async () => {
  const db = new FakeDb();
  seed(db);
  await place(db);

  const health = await checkInventoryHealth(db);
  assert.equal(health.needsRecovery, false, "a completed checkout is not a problem");
  assert.equal(health.stalledCheckouts, 0);
  assert.equal(health.owedMovements, 0);
});

/* ------------------------------------------------------------------ *
 * Unfinished work fails verification
 * ------------------------------------------------------------------ */

test("an unfinished checkout makes verification fail", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashBetweenTakeAndMark(db);
  await assert.rejects(() => place(db));
  restore();

  /*
   * The attempt is recent, so the sweep deliberately leaves it alone. There is
   * still no valid hold for an order that exists, which is exactly what the
   * operator must be told before going live.
   */
  const health = await checkInventoryHealth(db);
  assert.equal(health.needsRecovery, false, "a genuinely in-flight attempt is not yet a failure");

  /* Once it is older than the floor, it is. */
  const later = new Date(Date.now() + 10 * 60 * 1000);
  const aged = await checkInventoryHealth(db, { now: later });
  assert.equal(aged.stalledCheckouts, 1, "the stale attempt is counted");
  assert.equal(aged.needsRecovery, true, "and verification fails");
});

test("an owed ledger entry makes verification fail", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_movements", "insert");
  await place(db);

  const health = await checkInventoryHealth(db);
  assert.equal(health.owedMovements, 1);
  assert.equal(health.needsRecovery, true, "stock moved without its history written");
});

test("an unfinished import makes verification fail", async () => {
  const db = new FakeDb();
  seed(db);

  await db.collection("import_batches").insertOne({
    _id: batchIdFor("import:x"),
    importRef: "import:x",
    status: "applying",
    plan: { importRef: "import:x", costs: {}, updates: [], creates: [] },
    applied: [],
    createdIds: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    lastError: null,
  });

  const health = await checkInventoryHealth(db);
  assert.equal(health.unfinishedImports, 1);
  assert.equal(health.needsRecovery, true);
});

test("a product still carrying an import stamp makes verification fail", async () => {
  const db = new FakeDb();
  seed(db);

  await db.collection("products").updateOne(
    { id: "p-1" },
    { $set: { "~importStamp": { batchId: batchIdFor("import:x"), rowIndex: 0 } } }
  );

  const health = await checkInventoryHealth(db);
  assert.equal(health.productsMidImport, 1);
  assert.equal(health.needsRecovery, true, "a stamp means an import row is unaccounted for");
});

/* ------------------------------------------------------------------ *
 * Recovery clears the failures
 * ------------------------------------------------------------------ */

test("recovery clears the stalled checkout and verification then passes", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashBetweenTakeAndMark(db);
  await assert.rejects(() => place(db));
  restore();

  const later = new Date(Date.now() + 10 * 60 * 1000);
  const report = await runRecovery(db, { now: later });

  assert.equal(report.checkouts.found, 1);
  assert.equal(report.incomplete, false, "recovery finished");
  assert.equal(await stockOf(db), 10, "units returned");

  const health = await checkInventoryHealth(db, { now: later });
  assert.equal(health.needsRecovery, false, "verification now passes");
});

test("recovery writes owed ledger entries and verification then passes", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_movements", "insert");
  await place(db);

  assert.equal((await checkInventoryHealth(db)).needsRecovery, true, "fails before recovery");

  const report = await runRecovery(db);
  assert.equal(report.ledger.owedBefore, 1);
  assert.equal(report.ledger.drained, 1);
  assert.equal(report.incomplete, false);

  assert.equal((await checkInventoryHealth(db)).needsRecovery, false, "passes after recovery");

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].before, 10);
  assert.equal(entries[0].after, 8);
});

/* ------------------------------------------------------------------ *
 * Recovery interrupted, then resumed
 * ------------------------------------------------------------------ */

test("an interrupted recovery reports incomplete rather than success", async () => {
  const db = new FakeDb();
  seed(db);

  /*
   * A persistent ledger outage, not a one-shot failure.
   *
   * `failNext` is consumed by the first insert attempt — including the flush
   * that runs immediately after the stock change — so it cannot model "the
   * ledger is down while two checkouts happen". A sustained outage can, and it
   * is also what an operator actually faces during a database incident.
   */
  const movements = db.collection("stock_movements");
  const original = movements.insertOne.bind(movements);
  movements.insertOne = async () => {
    throw new Error("simulated ledger outage");
  };

  await place(db, { checkoutKey: "key-a", lines: [{ productId: "p-1", qty: 1 }] });
  await place(db, { checkoutKey: "key-b", lines: [{ productId: "p-1", qty: 1 }] });

  assert.equal(
    await (await import("@/lib/stock-movements")).countOwedMovements(db),
    2,
    "both entries are owed while the ledger is down"
  );

  const blocked = await runRecovery(db);
  assert.equal(blocked.incomplete, true, "recovery says so rather than claiming success");
  assert.equal(blocked.outstanding.owedMovements, 2, "both entries are still owed");

  /* The outage clears; a second run finishes the job. */
  movements.insertOne = original;

  const finished = await runRecovery(db);
  assert.equal(finished.incomplete, false, "the retry completes");
  assert.equal(finished.ledger.drained, 2);

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 2, "exactly two entries, no duplicates");
});

test("recovery run twice never duplicates stock or ledger entries", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashBetweenTakeAndMark(db);
  await assert.rejects(() => place(db));
  restore();

  const later = new Date(Date.now() + 10 * 60 * 1000);
  const first = await runRecovery(db, { now: later });
  const second = await runRecovery(db, { now: later });
  const third = await runRecovery(db, { now: later });

  assert.equal(first.incomplete, false);
  assert.equal(second.incomplete, false);
  assert.equal(third.incomplete, false);

  assert.equal(await stockOf(db), 10, "stock restored once, not three times");

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 2, "one deduction and one restore");

  const net = entries.reduce((total, entry) => total + entry.delta, 0);
  assert.equal(net, 0);
});

test("recovery leaves a live checkout in flight alone", async () => {
  const db = new FakeDb();
  seed(db);

  /* A checkout that finished normally is not stalled and must not be touched. */
  const placed = await place(db);
  assert.equal(placed.ok, true);

  const report = await runRecovery(db);
  assert.equal(report.checkouts.found, 0, "a completed checkout is not picked up");
  assert.equal(await stockOf(db), 8, "its hold is untouched");

  const reservation = await db
    .collection("stock_reservations")
    .findOne({ _id: reservationIdForOrder(placed.order.id) });
  assert.equal(reservation.status, "active");
});

/* ================================================================== *
 * A failed recovery must never look like success
 * ================================================================== */

/** Stop the process between the deduction and the attempt progress mark. */
function crashMidCheckout(db) {
  const attempts = db.collection("checkout_attempts");
  const original = attempts.updateOne.bind(attempts);
  let armed = true;
  attempts.updateOne = async (filter, update, options) => {
    if (armed && update?.$set && Object.keys(update.$set).some((key) => key.includes("taken"))) {
      armed = false;
      throw new Error("simulated stop between take and progress mark");
    }
    return original(filter, update, options);
  };
  return () => {
    attempts.updateOne = original;
  };
}

test("resumeCheckout throwing makes recovery report incomplete and exit non-zero", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashMidCheckout(db);
  await assert.rejects(() => place(db));
  restore();

  /*
   * Make `resumeCheckout` throw, as it would on a driver error or an
   * unexpected shape. The report must say the recovery failed — the old code
   * collected the error into a list and then exited 0 regardless.
   */
  const attempts = db.collection("checkout_attempts");
  const originalFindOne = attempts.findOne.bind(attempts);

  attempts.findOne = async (filter, options) => {
    const row = await originalFindOne(filter, options);
    if (row && filter && typeof filter._id === "string" && filter._id.startsWith("attempt:")) {
      /*
       * `resumeCheckout` re-reads the attempt by key. Throwing here models a
       * driver error during recovery — the case that used to be swallowed.
       */
      throw new Error("simulated driver failure reading the checkout");
    }
    return row;
  };

  const later = new Date(Date.now() + 10 * 60 * 1000);
  const report = await runRecovery(db, { now: later });

  attempts.findOne = originalFindOne;

  assert.equal(report.checkouts.found, 1, "the stalled checkout was found");
  assert.equal(report.checkouts.errors.length, 1, "the failure is recorded");
  assert.match(report.checkouts.errors[0], /key-1/, "and names the checkout");
  assert.equal(
    report.incomplete,
    true,
    "recovery reports incomplete, so `inventory:recover` exits non-zero"
  );
});

test("a stalled checkout that survives recovery is reported and counts as incomplete", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashMidCheckout(db);
  await assert.rejects(() => place(db));
  restore();

  /*
   * Break the write that would roll the attempt back, so recovery runs, finds
   * the attempt, and cannot resolve it.
   */
  const attempts = db.collection("checkout_attempts");
  const originalUpdate = attempts.updateOne.bind(attempts);
  let armed = true;
  attempts.updateOne = async (filter, update, options) => {
    const isStatusChange = update?.$set && "status" in update.$set;
    if (armed && isStatusChange) {
      armed = false;
      throw new Error("simulated write failure during recovery");
    }
    return originalUpdate(filter, update, options);
  };

  const later = new Date(Date.now() + 10 * 60 * 1000);
  const report = await runRecovery(db, { now: later });

  attempts.updateOne = originalUpdate;

  assert.equal(report.checkouts.found, 1, "the stalled checkout was found");
  assert.equal(report.incomplete, true, "recovery did not finish, so it does not claim to");
  assert.ok(
    report.checkouts.errors.length > 0 || report.checkouts.unresolved.length > 0,
    "the specific checkout is named"
  );
});

test("a genuinely recent in-flight checkout is distinguishable from a failure", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashMidCheckout(db);
  await assert.rejects(() => place(db));
  restore();

  /*
   * Run recovery immediately: the attempt is younger than the stall window, so
   * it is not actionable. It must not be reported as a failure — it is normal
   * in-flight work — and the command may exit zero.
   */
  const report = await runRecovery(db);

  assert.equal(report.checkouts.found, 0, "it is not treated as stalled");
  assert.equal(report.checkouts.errors.length, 0, "and nothing failed");
  assert.equal(report.incomplete, false, "so the command may exit zero");
  assert.ok(
    report.outstanding.stalledCheckouts.length === 0,
    "a recent attempt is not yet offered for recovery"
  );

  /* The explanation: after the window it becomes actionable and is picked up. */
  const later = new Date(Date.now() + 10 * 60 * 1000);
  const afterWindow = await runRecovery(db, { now: later });
  assert.equal(afterWindow.checkouts.found, 1, "once stale, it is recovered");
  assert.equal(
    afterWindow.outstanding.stalledCheckouts.length,
    0,
    "and it is gone afterwards"
  );
});

test("recovery reports the count it actually recovered, not the number it found", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashMidCheckout(db);
  await assert.rejects(() => place(db));
  restore();

  const later = new Date(Date.now() + 10 * 60 * 1000);
  const report = await runRecovery(db, { now: later });

  assert.equal(report.checkouts.found, 1);
  assert.equal(report.checkouts.recovered, 1, "one attempt was actually resolved");
  assert.equal(report.incomplete, false);
});
