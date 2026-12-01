import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeDb, makeProduct, makeOrder } from "./support/fake-mongo.mjs";
import {
  reconcileSuccessfulPayment,
  reconcileFailedPayment,
  claimPaymentEvent,
  getPaymentEvent,
} from "@/lib/payments/reconcile";
import { reserveForOrder, getReservationForOrder } from "@/lib/reservations/store";
import { buildReference, orderIdFromReference, amountsMatch } from "@/lib/payments/reference";

const ORDER = "FNY-20260101-AAAA";
const REF = buildReference(ORDER);

function seed(db, options = {}) {
  const { stock = 5, variants = [], items, orderOverrides = {} } = options;
  db.collection("products").docs.push(makeProduct({ stock, variants }));
  db.collection("orders").docs.push(
    makeOrder({
      items: items || [{ productId: "p-1", name: "Kettle", unitPrice: 20000, qty: 2 }],
      total: 40000,
      ...orderOverrides,
    })
  );
}

async function hold(db, qty = 2) {
  return reserveForOrder(db, {
    orderId: ORDER,
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty }],
  });
}

async function stock(db) {
  return (await db.collection("products").findOne({ id: "p-1" })).stock;
}

async function order(db) {
  return db.collection("orders").findOne({ id: ORDER });
}

/* ------------------------------------------------------------------ *
 * Reference handling
 * ------------------------------------------------------------------ */

test("a reference round-trips to exactly one order", () => {
  assert.equal(orderIdFromReference(REF), ORDER);
  assert.equal(orderIdFromReference(`PSK-${ORDER}-10000`), ORDER);
  assert.equal(orderIdFromReference(ORDER), ORDER);
  assert.equal(orderIdFromReference("PSK-something-else"), null);
  assert.equal(orderIdFromReference(""), null);
  assert.equal(orderIdFromReference(null), null);
  assert.equal(buildReference(ORDER, 0), buildReference(ORDER, 0), "stable per attempt");
  assert.notEqual(buildReference(ORDER, 1), buildReference(ORDER, 2), "distinct per retry");
});

test("amount comparison uses minor units", () => {
  assert.equal(amountsMatch({ paidMinor: 4000000, orderTotal: 40000 }).match, true);
  assert.equal(amountsMatch({ paidMinor: 3999900, orderTotal: 40000 }).match, false);
  assert.equal(amountsMatch({ paidMinor: 5000000, orderTotal: 40000 }).match, false);
  assert.equal(amountsMatch({ paidMinor: 5000000, orderTotal: 40000 }).difference, 1000000);
});

/* ------------------------------------------------------------------ *
 * Successful payment
 * ------------------------------------------------------------------ */

test("a successful payment settles the live hold and marks the order paid", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);
  assert.equal(await stock(db), 3, "units were held at checkout");

  const result = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });

  assert.equal(result.outcome, "paid");
  assert.equal(await stock(db), 3, "consuming a hold does not deduct twice");
  const saved = await order(db);
  assert.equal(saved.payment.status, "paid");
  assert.equal(saved.payment.reference, REF);
  assert.notEqual(saved.status, "pending_payment");
});

test("the same successful callback twice settles once", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const first = await reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000 });
  const second = await reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000 });

  assert.equal(first.outcome, "paid");
  assert.equal(second.outcome, "paid");
  assert.equal(second.alreadyProcessed, true);
  assert.equal(await stock(db), 3, "stock moved once");
});

test("verify and webhook arriving together settle once", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const [verify, webhook] = await Promise.all([
    reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000, kind: "verify" }),
    reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000, kind: "charge.success" }),
  ]);

  const paid = [verify, webhook].filter((entry) => entry.outcome === "paid");
  assert.ok(paid.length >= 1, "at least one path reported the sale");
  assert.ok(
    verify.outcome === "paid" || webhook.outcome === "paid",
    "the payment was not lost between the two callers"
  );
  assert.equal(await stock(db), 3);
  const saved = await order(db);
  assert.equal(saved.payment.status, "paid");
});

test("an underpayment is recorded but never marked paid", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const result = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 1000000, // ₦10,000 for a ₦40,000 order
  });

  assert.equal(result.outcome, "amount_mismatch");
  const saved = await order(db);
  assert.notEqual(saved.payment.status, "paid", "the order was not marked paid");
  assert.equal(await stock(db), 3, "the hold is untouched so it can still expire normally");
});

/* ------------------------------------------------------------------ *
 * Interrupted processing
 * ------------------------------------------------------------------ */

test("a payment event stuck in processing is taken over by the next callback", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  // Simulate a worker that claimed the event and then died: the lease is in
  // the past, so the next callback may take it.
  const staleClaim = await claimPaymentEvent(db, {
    reference: REF,
    orderId: ORDER,
    kind: "verify",
    now: new Date(Date.now() - 60 * 60 * 1000),
  });
  assert.equal(staleClaim.claimed, true);
  assert.equal(staleClaim.event.status, "processing");

  // No stock settlement happened, and the lease is now expired.
  const result = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });

  assert.equal(result.outcome, "paid");
  const event = await getPaymentEvent(db, REF);
  assert.equal(event.status, "done", "the event did not stay stuck in processing");
  assert.ok(event.attempts >= 2, "the retry was recorded");
});

test("a live claim makes a concurrent duplicate report in-progress, not success", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const live = await claimPaymentEvent(db, { reference: REF, orderId: ORDER, kind: "verify" });
  assert.equal(live.claimed, true);

  const duplicate = await claimPaymentEvent(db, { reference: REF, orderId: ORDER, kind: "charge.success" });
  assert.equal(duplicate.claimed, false, "a second worker cannot take a live claim");
});

test("a settlement that crashes mid-way is completed by a retry", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  /*
   * The order update blows up on the first attempt. This is the real hazard:
   * stock has been settled but the order cannot be marked paid.
   */
  db.failNext("orders", "update");
  await assert.rejects(() =>
    reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000 })
  );

  const afterCrash = await order(db);
  assert.notEqual(afterCrash.payment.status, "paid", "a failed settlement must not mark the order paid");

  const event = await getPaymentEvent(db, REF);
  assert.equal(event.status, "failed", "the event records the failure instead of hanging");

  // Paystack retries. The retry must finish the job.
  const retry = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });
  assert.equal(retry.outcome, "paid");
  assert.equal(await stock(db), 3, "stock is deducted once, not twice");
  assert.equal((await order(db)).payment.status, "paid");
});

/* ------------------------------------------------------------------ *
 * Failed / abandoned payment
 * ------------------------------------------------------------------ */

test("a failed payment puts the units straight back", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);
  assert.equal(await stock(db), 3);

  const result = await reconcileFailedPayment(db, { reference: REF, orderId: ORDER });
  assert.equal(result.released, true);
  assert.equal(await stock(db), 5, "the hold went back on sale immediately");
  assert.equal((await order(db)).payment.status, "failed");
});

test("a failure arriving after a success does not undo the sale", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);
  await reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000 });

  const result = await reconcileFailedPayment(db, { reference: REF, orderId: ORDER });
  assert.equal(result.released, false);
  assert.equal((await order(db)).payment.status, "paid", "the paid state survives");
  assert.equal(await stock(db), 3);
});

/* ------------------------------------------------------------------ *
 * Late payment
 * ------------------------------------------------------------------ */

test("a late payment with stock available still completes the sale", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  // Hold expired and was swept: units are back on the shelf.
  const { releaseReservation } = await import("@/lib/reservations/store");
  const reservation = await getReservationForOrder(db, ORDER);
  await releaseReservation(db, reservation._id, { reason: "expired" });
  assert.equal(await stock(db), 5);

  const result = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });

  assert.equal(result.outcome, "paid");
  assert.equal(await stock(db), 3, "the units were taken again for the real sale");
  assert.equal((await order(db)).payment.status, "paid");
});

test("a late payment with no stock is recorded and flagged, never fulfilled", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const { releaseReservation } = await import("@/lib/reservations/store");
  const reservation = await getReservationForOrder(db, ORDER);
  await releaseReservation(db, reservation._id, { reason: "expired" });

  // Another buyer takes the units first.
  const { takeStockOnce } = await import("@/lib/inventory/atomic-stock");
  await takeStockOnce(db, { productId: "p-1" }, 5, "other-buyer");
  assert.equal(await stock(db), 0);

  const result = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });

  assert.equal(result.outcome, "needs_review");
  const saved = await order(db);
  assert.equal(saved.payment.status, "paid", "the money is recorded");
  assert.equal(saved.review.state, "needs_review");
  assert.equal(saved.review.kind, "late_payment");
  assert.equal(saved.status, "pending_payment", "not fulfilled");
  assert.equal(saved.payment.refundedAt, undefined, "no automatic refund");
  assert.equal(await stock(db), 0, "no units were invented");
});

test("a multi-item late payment leaves no earlier item deducted", async () => {
  const db = new FakeDb();
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock: 5 }));
  db.collection("products").docs.push(makeProduct({ id: "p-2", stock: 1 }));
  db.collection("orders").docs.push(
    makeOrder({
      items: [
        { productId: "p-1", name: "A", unitPrice: 20000, qty: 2 },
        { productId: "p-2", name: "B", unitPrice: 0, qty: 1 },
      ],
      total: 40000,
    })
  );

  // p-1 can be taken again; p-2 is sold out. The first line must be rolled
  // back rather than left deducted.
  db.collection("products").docs.find((doc) => doc.id === "p-2").stock = 0;

  const result = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });

  const p1 = (await db.collection("products").findOne({ id: "p-1" })).stock;
  const p2 = (await db.collection("products").findOne({ id: "p-2" })).stock;
  assert.equal(p1, 5, "the earlier item went back");
  assert.equal(p2, 0);
  assert.equal(result.outcome, "needs_review");
});

/* ------------------------------------------------------------------ *
 * Movement records
 * ------------------------------------------------------------------ */

test("settling a payment records no second deduction for units already held", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const before = await db.collection("stock_movements").find({}).toArray();

  await reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000 });
  const afterFirst = await db.collection("stock_movements").find({}).toArray();

  /*
   * The units left the shelf when the hold was taken, and that is already in
   * the ledger. Payment must not add another negative movement for the same
   * units — that is the double count this fixes.
   */
  assert.equal(
    afterFirst.length,
    before.length,
    "payment confirmation adds no stock movement for units already deducted"
  );

  await reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000 });
  const afterSecond = await db.collection("stock_movements").find({}).toArray();
  assert.equal(afterSecond.length, before.length, "a duplicate callback still adds nothing");

  assert.equal((await order(db)).payment.status, "paid");
});

test("movement records carry ids, before/after, delta, reason, source and reference", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const movements = await db.collection("stock_movements").find({}).toArray();
  assert.ok(movements.length >= 1);
  const entry = movements[0];
  assert.equal(entry.productId, "p-1");
  assert.equal(typeof entry.before, "number");
  assert.equal(typeof entry.after, "number");
  assert.equal(entry.delta, entry.after - entry.before);
  assert.ok(entry.reason);
  assert.ok(entry.source);
  assert.ok(entry.reference);
  assert.ok(entry.createdAt instanceof Date);
});
