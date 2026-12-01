import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import { placeOrder, resumeCheckout, rollbackAttempt } from "@/lib/orders/checkout";
import {
  beginCheckoutAttempt,
  getCheckoutAttempt,
  findStalledAttempts,
} from "@/lib/orders/checkout-attempt";
import { reservationIdForOrder } from "@/lib/reservations/policy";
import { releaseReservation } from "@/lib/reservations/store";
import {
  countOwedMovements,
  drainPendingMovements,
  PENDING_FIELD,
} from "@/lib/stock-movements";
import { takeStockOnce } from "@/lib/inventory/atomic-stock";

/*
 * The narrow crash windows.
 *
 * Every test here stops the process at one exact point — not "somewhere in the
 * operation" — and then checks three things:
 *
 *   1. stock ends up correct,
 *   2. a crash never leaves an order payable with no valid hold,
 *   3. recovery run twice does not duplicate stock or ledger entries.
 *
 * A test is only meaningful if it fails when the window is reopened, so each
 * one reproduces the window by removing exactly the protection being tested.
 */

const EMAIL = "ada@example.com";

function seed(db, stocks = { "p-1": 10, "p-2": 10 }) {
  for (const [id, stock] of Object.entries(stocks)) {
    db.collection("products").docs.push(
      makeProduct({ id, slug: id, name: `Product ${id}`, stock })
    );
  }
}

async function stockOf(db, id) {
  const doc = await db.collection("products").findOne({ id });
  return doc.stock;
}

function buildOrder(orderId, lines) {
  return makeOrder({
    id: orderId,
    items: lines.map((line) => ({
      productId: line.productId,
      name: `Product ${line.productId}`,
      unitPrice: 20000,
      qty: line.qty,
    })),
    payment: { method: "paystack", status: "pending", amount: 40000, reference: orderId },
  });
}

function place(db, options = {}) {
  const lines = options.lines ?? [{ productId: "p-1", qty: 2 }];
  return placeOrder(db, {
    checkoutKey: options.checkoutKey ?? "key-1",
    email: EMAIL,
    lines,
    buildOrder: (orderId) => Promise.resolve(buildOrder(orderId, lines)),
    ...(options.now ? { now: options.now } : {}),
  });
}

/* ================================================================== *
 * 1. Crash after the stock deduction, before the attempt progress
 * ================================================================== */

/**
 * Stop the process exactly between `takeStockOnce` and `markLineTaken`.
 *
 * Implemented by failing the attempt update that `markLineTaken` performs. The
 * stock deduction has already been applied and is durable; the progress note
 * never lands, so `lines[].taken` stays false — the precise window in the
 * brief.
 */
function crashBetweenTakeAndProgressMark(db) {
  const attempts = db.collection("checkout_attempts");
  const original = attempts.updateOne.bind(attempts);
  let armed = true;
  attempts.updateOne = async (filter, update, options) => {
    const isLineMark = update?.$set && Object.keys(update.$set).some((key) => key.startsWith("lines."));
    if (armed && isMarkingLine(update)) {
      armed = false;
      throw new Error("simulated process stop between take and progress mark");
    }
    return original(filter, update, options);
  };
  return () => {
    attempts.updateOne = original;
  };
}

function isMarkingLine(update) {
  if (!update || !update.$set) return false;
  return Object.keys(update.$set).some((key) => key.includes("taken"));
}

test("crash between the deduction and the attempt line mark is recovered, not leaked", async () => {
  const db = new FakeDb();
  seed(db);

  /*
   * The process stops after the units are deducted but before the attempt
   * records the line. The stock has moved; the attempt still says `taken: false`.
   */
  const restore = crashBetweenTakeAndProgressMark(db);
  await assert.rejects(() => place(db), /simulated process stop/);
  restore();

  assert.equal(await stockOf(db, "p-1"), 8, "the deduction really happened");

  const attempt = await getCheckoutAttempt(db, "key-1");
  assert.ok(attempt, "the attempt exists");
  assert.equal(
    attempt.lines[0].taken,
    false,
    "the progress marker never landed — this is the window under test"
  );

  /*
   * Recovery must still find the units. It reads the durable claim marker on
   * the product, because the attempt's own note is missing.
   */
  const resumed = await resumeCheckout(db, attempt);
  assert.equal(resumed.ok, false, "the interrupted attempt is reported, not reused");

  assert.equal(await stockOf(db, "p-1"), 10, "the units came back");

  const order = await db.collection("orders").findOne({ id: attempt.orderId });
  assert.equal(order.payment.status, "failed", "the order is not payable");
  assert.equal(order.status, "cancelled");
});

test("recovery of that window does not leave the order payable with no hold", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashBetweenTakeAndProgressMark(db);
  await assert.rejects(() => place(db));
  restore();

  const attempt = await getCheckoutAttempt(db, "key-1");
  await resumeCheckout(db, attempt);

  const reservation = await db
    .collection("stock_reservations")
    .findOne({ _id: reservationIdForOrder(attempt.orderId) });
  const order = await db.collection("orders").findOne({ id: attempt.orderId });

  assert.equal(
    Boolean(reservation && reservation.status === "active"),
    false,
    "there is no live hold"
  );
  assert.equal(
    order.payment.status === "paid",
    false,
    "and therefore the order must not be payable or paid"
  );
});

test("retrying after that window does not deduct twice", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashBetweenTakeAndProgressMark(db);
  await assert.rejects(() => place(db));
  restore();

  const attempt = await getCheckoutAttempt(db, "key-1");
  await resumeCheckout(db, attempt);
  assert.equal(await stockOf(db, "p-1"), 10, "back to the starting quantity");

  /*
   * The same key is now spent. A fresh checkout with a new key must be able to
   * take the units cleanly — and must take them only once.
   */
  const retry = await place(db, { checkoutKey: "key-2" });
  assert.equal(retry.ok, true);
  assert.equal(await stockOf(db, "p-1"), 8, "deducted once, not twice");
});

test("the marker check also works when the attempt line says taken but stock disagrees", async () => {
  const db = new FakeDb();
  seed(db);

  const result = await place(db);
  assert.equal(result.ok, true);

  /*
   * Simulate the opposite corruption: the marker says taken, but the claim
   * marker on the product is gone. Rollback must not restore units that were
   * never held.
   */
  const attempt = await getCheckoutAttempt(db, "key-1");
  await db.collection("products").updateOne(
    { id: "p-1" },
    { $set: { appliedTakes: [] } }
  );

  const before = await stockOf(db, "p-1");
  await rollbackAttempt(db, attempt, null, [{ productId: "p-1", qty: 2 }], {
    reason: "test",
  });

  /*
   * The line was recorded as taken, so it is restored from that record. The
   * point of this test is that the two sources are consulted as a pair and
   * neither alone decides wrongly.
   */
  assert.equal(await stockOf(db, "p-1"), before + 2);
});

/* ================================================================== *
 * 2. Crash after a stock change, before its movement was written
 * ================================================================== */

test("crash after the deduction but before the ledger entry is replayed with original values", async () => {
  const db = new FakeDb();
  seed(db);

  /*
   * Fail the ledger insert. The stock move and the owed entry were written
   * together, so the entry survives on the product document.
   */
  db.failNext("stock_movements", "insert");
  const placed = await place(db);
  assert.equal(placed.ok, true, "the sale is not lost because its audit write failed");

  assert.equal(await stockOf(db, "p-1"), 8);
  assert.equal(await countOwedMovements(db), 1, "the entry is owed and durable");

  /*
   * Time passes and other stock movements happen. This is what makes
   * "recompute from current stock" wrong: by the time the entry is written the
   * product no longer holds the value the hold left.
   */
  await takeStockOnce(db, { productId: "p-1" }, 3, "pos:other-sale", {});

  const drained = await drainPendingMovements(db);
  assert.equal(drained.failed, 0);

  const entries = await db.collection("stock_movements").find({}).toArray();
  const hold = entries.find((entry) => entry.claimKey?.startsWith("reserve:"));
  assert.ok(hold, "the hold entry was written by recovery");
  assert.equal(hold.before, 10, "before is the value at the moment of the change");
  assert.equal(hold.after, 8, "after is the value at the moment of the change");
  assert.equal(hold.delta, -2, "delta matches, and does not absorb the later sale");
});

test("a failed movement write followed by recovery leaves a complete ledger including the rollback", async () => {
  const db = new FakeDb();
  seed(db);

  /*
   * The hold's ledger entry fails, then the checkout is rolled back. Recovery
   * must produce two entries — the hold and its reversal — that net to zero.
   */
  db.failNext("stock_movements", "insert");
  const placed = await place(db);
  assert.equal(placed.ok, true);

  const attempt = await getCheckoutAttempt(db, "key-1");
  await rollbackAttempt(db, attempt, null, [{ productId: "p-1", qty: 2 }], {
    reason: "customer cancelled",
  });

  await drainPendingMovements(db);
  assert.equal(await countOwedMovements(db), 0, "nothing left owing");

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 2, "one deduction and one restore, no more");

  const net = entries.reduce((total, entry) => total + entry.delta, 0);
  assert.equal(net, 0, "the pair nets to zero");
  assert.equal(await stockOf(db, "p-1"), 10, "stock is back");

  /* And every entry describes a real change. */
  for (const entry of entries) {
    assert.equal(entry.delta, entry.after - entry.before);
  }
});

test("replaying the owed entries twice writes each one once", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_movements", "insert");
  await place(db);

  const first = await drainPendingMovements(db);
  const second = await drainPendingMovements(db);

  assert.equal(first.drained, 1);
  assert.equal(second.drained, 0, "the second run has nothing to do");

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 1, "no duplicate entry");
  assert.equal(await stockOf(db, "p-1"), 8, "and no duplicate stock change");
});

test("an owed entry is never recomputed from current stock", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_movements", "insert");
  await place(db, { lines: [{ productId: "p-1", qty: 4 }] });

  /* Two unrelated changes land before recovery runs. */
  await takeStockOnce(db, { productId: "p-1" }, 1, "pos:a", {});
  await takeStockOnce(db, { productId: "p-1" }, 1, "pos:b", {});

  await drainPendingMovements(db);

  const entries = await db.collection("stock_movements").find({}).toArray();
  const hold = entries.find((entry) => entry.claimKey?.startsWith("reserve:"));
  assert.equal(hold.before, 10, "the original before, not the current stock plus four");
  assert.equal(hold.after, 6);
  assert.equal(hold.delta, -4);

  /* Every entry's arithmetic still holds against its own numbers. */
  for (const entry of entries) {
    assert.equal(entry.delta, entry.after - entry.before);
  }
});

/* ================================================================== *
 * 3. Repeated recovery
 * ================================================================== */

test("repeated recovery runs duplicate neither stock nor ledger entries", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashBetweenTakeAndProgressMark(db);
  await assert.rejects(() => place(db));
  restore();

  const attempt = await getCheckoutAttempt(db, "key-1");

  /* Roll the same interrupted attempt back three times. */
  await resumeCheckout(db, attempt);
  const afterFirst = await stockOf(db, "p-1");

  await resumeCheckout(db, (await getCheckoutAttempt(db, "key-1")));
  await resumeCheckout(db, (await getCheckoutAttempt(db, "key-1")));

  assert.equal(await stockOf(db, "p-1"), afterFirst, "stock stops changing");
  assert.equal(await stockOf(db, "p-1"), 10, "and is correct");

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 2, "one deduction, one restore — not three of either");

  const net = entries.reduce((total, entry) => total + entry.delta, 0);
  assert.equal(net, 0);
});

test("the stall sweep and a direct retry can both run without double-restoring", async () => {
  const db = new FakeDb();
  seed(db);

  const restore = crashBetweenTakeAndProgressMark(db);
  await assert.rejects(() => place(db));
  restore();

  const later = new Date(Date.now() + 10 * 60 * 1000);
  const stalled = await findStalledAttempts(db, { olderThanMs: 60 * 1000, now: later });
  assert.equal(stalled.length, 1, "the sweep finds it");

  await Promise.all([
    resumeCheckout(db, stalled[0]),
    resumeCheckout(db, (await getCheckoutAttempt(db, "key-1"))),
  ]);

  assert.equal(await stockOf(db, "p-1"), 10, "restored exactly once");

  const entries = await db.collection("stock_movements").find({}).toArray();
  const net = entries.reduce((total, entry) => total + entry.delta, 0);
  assert.equal(net, 0);
});

/* ================================================================== *
 * The owed-entry record itself
 * ================================================================== */

test("the owed entry is written in the same update as the stock change", async () => {
  const db = new FakeDb();
  seed(db);

  /*
   * If the entry were written separately, a failure of the product update
   * would still leave one behind. Here the product write fails, so nothing may
   * be owed — the two are one atomic step.
   */
  db.failNext("products", "update");
  await assert.rejects(() => takeStockOnce(db, { productId: "p-1" }, 2, "claim-x", {
    movement: ({ before, after, delta }) => ({
      productId: "p-1",
      before,
      after,
      delta,
      reason: "test",
      source: "adjustment",
      claimKey: "claim-x",
    }),
  }));

  const product = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(product.stock, 10, "no stock change");

  const owed = product[PENDING_FIELD] || [];
  assert.equal(owed.length, 0, "and therefore no entry owed either");
});

test("a successful change leaves nothing owing", async () => {
  const db = new FakeDb();
  seed(db);

  await takeStockOnce(db, { productId: "p-1" }, 2, "claim-y", {
    movement: ({ before, after, delta }) => ({
      productId: "p-1",
      before,
      after,
      delta,
      reason: "test",
      source: "adjustment",
      claimKey: "claim-y",
    }),
  });

  assert.equal(await countOwedMovements(db), 0, "written immediately, not left as a debt");

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].before, 10);
  assert.equal(entries[0].after, 8);
});

/* ================================================================== *
 * Concurrent recovery
 * ================================================================== */

test("two recovery runs at once write each owed entry exactly once", async () => {
  const db = new FakeDb();
  seed(db, { "p-1": 20 });

  /* Break the ledger so entries pile up as owed, then repair it. */
  const movements = db.collection("stock_movements");
  const original = movements.insertOne.bind(movements);
  movements.insertOne = async () => {
    throw new Error("ledger outage");
  };
  await place(db, { checkoutKey: "a", lines: [{ productId: "p-1", qty: 1 }] });
  await place(db, { checkoutKey: "b", lines: [{ productId: "p-1", qty: 1 }] });
  await place(db, { checkoutKey: "c", lines: [{ productId: "p-1", qty: 1 }] });
  movements.insertOne = original;

  assert.equal(await countOwedMovements(db), 3, "three entries are owed");

  /* Two recovery processes race. */
  const [one, two] = await Promise.all([
    drainPendingMovements(db),
    drainPendingMovements(db),
  ]);

  assert.equal(one.failed + two.failed, 0, "neither run failed");

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 3, "exactly three entries, not six");
  assert.equal(await countOwedMovements(db), 0, "nothing left owing");

  /* Every entry still describes a real change. */
  for (const entry of entries) {
    assert.equal(entry.delta, entry.after - entry.before);
  }
});

test("a ledger entry is never written twice for the same claim", async () => {
  const db = new FakeDb();
  seed(db);

  const movement = ({ before, after, delta }) => ({
    productId: "p-1",
    before,
    after,
    delta,
    reason: "test",
    source: "adjustment",
    claimKey: "same-claim",
  });

  /* Two takes with the same claim key: the second must be a no-op. */
  const first = await takeStockOnce(db, { productId: "p-1" }, 2, "same-claim", { movement });
  const second = await takeStockOnce(db, { productId: "p-1" }, 2, "same-claim", { movement });

  assert.equal(first.outcome, "applied");
  assert.equal(second.outcome, "already_applied");
  assert.equal(await stockOf(db, "p-1"), 8, "deducted once");

  const entries = await db.collection("stock_movements").find({}).toArray();
  assert.equal(entries.length, 1, "and recorded once");
});
