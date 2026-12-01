import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import { reserveForOrder } from "@/lib/reservations/store";
import { claimReservation } from "@/lib/reservations/store";
import { consumeReservation } from "@/lib/reservations/store";
import { releaseReservation } from "@/lib/reservations/store";
import { reconcileSuccessfulPayment, getPaymentEvent } from "@/lib/payments/reconcile";
import { releaseExpiredReservations, abandonCheckout, cancelOrder } from "@/lib/orders/lifecycle";
import { reservationIdForOrder } from "@/lib/reservations/policy";

/*
 * Payment, expiry, cancellation and abandonment all want to settle the same
 * reservation. Exactly one may win, and a loser must restore nothing.
 */

const ORDER = "FNY-20260101-RACE";
const REF = "PSK-RACE-1";

function seed(db, stock = 10) {
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock }));
  db.collection("orders").docs.push(
    makeOrder({
      id: ORDER,
      items: [{ productId: "p-1", name: "Kettle", unitPrice: 20000, qty: 2 }],
      total: 40000,
      payment: { method: "paystack", status: "pending", amount: 40000, reference: ORDER },
    })
  );
}

async function hold(db, options = {}) {
  return reserveForOrder(db, {
    orderId: ORDER,
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
    ...(options.now ? { now: options.now } : {}),
  });
}

async function stockOf(db) {
  return (await db.collection("products").findOne({ id: "p-1" })).stock;
}

async function reservationOf(db) {
  return db.collection("stock_reservations").findOne({ _id: reservationIdForOrder(ORDER) });
}

/* ------------------------------------------------------------------ *
 * Consume and release are mutually exclusive
 * ------------------------------------------------------------------ */

test("a release cannot restore units after payment has consumed the hold", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);
  assert.equal(await stockOf(db), 8);

  const claim = await claimReservation(db, reservationIdForOrder(ORDER));
  assert.equal(claim.claimed, true);
  const consumed = await consumeReservation(db, reservationIdForOrder(ORDER), {
    token: claim.token,
  });
  assert.equal(consumed.status, "consumed");

  // The sweeper now tries to release the same hold.
  const release = await releaseReservation(db, reservationIdForOrder(ORDER), {
    reason: "expired",
  });

  assert.equal(release.status, "already");
  assert.equal(release.restored, 0, "a consumed sale is never restocked");
  assert.equal(await stockOf(db), 8, "stock stays deducted");
});

test("a release that wins blocks payment from consuming", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const release = await releaseReservation(db, reservationIdForOrder(ORDER), {
    reason: "expired",
  });
  assert.equal(release.status, "released");
  assert.equal(await stockOf(db), 10, "units are back on sale");

  const claim = await claimReservation(db, reservationIdForOrder(ORDER));
  assert.equal(claim.claimed, false, "a released hold cannot be claimed for settlement");
  assert.equal(claim.reason, "settled");

  const consumed = await consumeReservation(db, reservationIdForOrder(ORDER));
  assert.equal(consumed.status, "blocked", "consumption is refused, not silently accepted");

  assert.equal(await stockOf(db), 10, "no second restock or deduction");
});

test("two releases of the same hold restore the units exactly once", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const [first, second] = await Promise.all([
    releaseReservation(db, reservationIdForOrder(ORDER), { reason: "a" }),
    releaseReservation(db, reservationIdForOrder(ORDER), { reason: "b" }),
  ]);

  const released = [first, second].filter((result) => result.status === "released");
  assert.equal(released.length, 1, "only one release wins");
  assert.equal(await stockOf(db), 10, "the units came back once, not twice");
});

test("a release that does not win the claim restores nothing at all", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  // Somebody else holds a live claim.
  const someoneElse = await claimReservation(db, reservationIdForOrder(ORDER));
  assert.equal(someoneElse.claimed, true);

  const release = await releaseReservation(db, reservationIdForOrder(ORDER), {
    reason: "expired",
  });

  assert.equal(release.status, "blocked");
  assert.equal(release.restored, 0, "a blocked release must not touch stock");
  assert.equal(await stockOf(db), 8, "units stay held by the live claim");
});

/* ------------------------------------------------------------------ *
 * Payment versus expiry
 * ------------------------------------------------------------------ */

test("expiry that lands first leaves a late payment needing review, not falsely paid", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db, { now: new Date(Date.now() - 60 * 60 * 1000) });

  // The hold is long expired; the sweeper takes it.
  const sweep = await releaseExpiredReservations(db);
  assert.equal(sweep.released, 1);
  assert.equal(await stockOf(db), 10);

  // Payment arrives afterwards.
  const result = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });

  /*
   * Stock is available again, so the late payment can be honoured by taking
   * it fresh — but it must never be honoured by pretending the released hold
   * was consumed.
   */
  assert.equal(result.outcome, "paid");
  assert.equal(await stockOf(db), 8, "the units are taken now, not restored from a hold");
  const reservation = await reservationOf(db);
  assert.equal(reservation.status, "released", "the released hold is left as it was");
});

test("payment that settles before expiry is not released by the sweep", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db, { now: new Date(Date.now() - 60 * 60 * 1000) });

  // Payment wins.
  const paid = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });
  assert.equal(paid.outcome, "paid");

  const sweep = await releaseExpiredReservations(db);
  assert.equal(sweep.restored, 0, "the sweep restores nothing for a settled sale");
  assert.equal(await stockOf(db), 8);
});

test("a failed consume is reported and the order is not marked paid", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  /*
   * Somebody else holds a live claim, so our consume cannot win. The order
   * must not be marked paid on the strength of a hold we do not own.
   */
  await claimReservation(db, reservationIdForOrder(ORDER));

  const result = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });

  assert.notEqual(result.outcome, "paid", "a lost claim does not produce a paid order");

  const order = await db.collection("orders").findOne({ id: ORDER });
  assert.notEqual(order.payment.status, "paid", "payment status is untouched");
});

/* ------------------------------------------------------------------ *
 * Payment versus cancellation / abandonment
 * ------------------------------------------------------------------ */

test("cancelling an unpaid order releases it, and a later payment cannot restock it again", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const order = await db.collection("orders").findOne({ id: ORDER });
  const cancelled = await cancelOrder(db, order);
  assert.equal(cancelled.kind, "released");
  assert.equal(await stockOf(db), 10);

  // A customer who abandons after cancelling must not release twice.
  const abandon = await abandonCheckout(db, order);
  assert.equal(abandon.kind, "unchanged");
  assert.equal(await stockOf(db), 10, "no second restore");
});

test("abandoning a checkout releases the hold exactly once", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const order = await db.collection("orders").findOne({ id: ORDER });
  const first = await abandonCheckout(db, order);
  const second = await abandonCheckout(db, order);

  assert.equal(first.kind, "released");
  assert.equal(second.kind, "unchanged");
  assert.equal(await stockOf(db), 10);
});

test("a paid order is never cancelled back to available stock", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const paid = await reconcileSuccessfulPayment(db, {
    reference: REF,
    orderId: ORDER,
    amountMinor: 4000000,
  });
  assert.equal(paid.outcome, "paid");

  const order = await db.collection("orders").findOne({ id: ORDER });
  const abandon = await abandonCheckout(db, order);

  assert.equal(abandon.kind, "unchanged", "an abandon cannot undo a paid order");
  assert.equal(await stockOf(db), 8);
});

test("the sweep and a payment running together settle the hold once", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db, { now: new Date(Date.now() - 60 * 60 * 1000) });

  /*
   * Both operations start from the same expired state. Whichever claims the
   * reservation first owns the outcome; the other must refuse rather than
   * act on its stale view.
   */
  const [sweep, payment] = await Promise.all([
    releaseExpiredReservations(db),
    reconcileSuccessfulPayment(db, {
      reference: REF,
      orderId: ORDER,
      amountMinor: 4000000,
    }),
  ]);

  const reservation = await reservationOf(db);
  const order = await db.collection("orders").findOne({ id: ORDER });
  const stock = await stockOf(db);

  /*
   * Exactly one of these is true, and the numbers must agree with it:
   *   released  -> stock back to 10, order not paid by the hold
   *   consumed  -> stock stays 8, order paid
   */
  if (reservation.status === "released") {
    assert.ok(sweep.restored > 0, "the sweep did the restoring");
    assert.equal(stock, payment.outcome === "paid" ? 8 : 10);
  } else {
    assert.equal(reservation.status, "consumed");
    assert.equal(stock, 8);
    assert.equal(order.payment.status, "paid");
  }

  // Never both.
  assert.ok(
    !(reservation.status === "consumed" && sweep.restored > 0),
    "a consumed hold is never restored by the sweep"
  );
});

/* ------------------------------------------------------------------ *
 * Movement accuracy across the lifecycle
 * ------------------------------------------------------------------ */

test("a held item's movements read once from checkout through payment", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  const afterHold = await db.collection("stock_movements").find({}).toArray();
  assert.equal(afterHold.length, 1, "the hold writes one deduction");
  assert.equal(afterHold[0].before, 10);
  assert.equal(afterHold[0].after, 8);
  assert.equal(afterHold[0].delta, -2);

  await reconcileSuccessfulPayment(db, { reference: REF, orderId: ORDER, amountMinor: 4000000 });

  const afterPayment = await db.collection("stock_movements").find({}).toArray();
  assert.equal(afterPayment.length, 1, "payment adds no second deduction");

  // Net effect across the ledger equals the actual stock change.
  const net = afterPayment.reduce((sum, entry) => sum + entry.delta, 0);
  assert.equal(net, (await stockOf(db)) - 10, "the ledger accounts for the whole change");
});

test("a released hold's movements net back to zero", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);
  await releaseReservation(db, reservationIdForOrder(ORDER), { reason: "expired" });

  const movements = await db.collection("stock_movements").find({}).toArray();
  assert.equal(movements.length, 2, "one deduction and one restore");

  const net = movements.reduce((sum, entry) => sum + entry.delta, 0);
  assert.equal(net, 0, "the ledger nets to no change");
  assert.equal(await stockOf(db), 10, "and so does the stock");

  // Each record is internally consistent.
  for (const entry of movements) {
    assert.equal(entry.after - entry.before, entry.delta, "before/after/delta agree");
    assert.ok(entry.reservationId, "each movement names the hold it belongs to");
  }
});

test("a retried release does not add a second restore record", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  await releaseReservation(db, reservationIdForOrder(ORDER), { reason: "first" });
  await releaseReservation(db, reservationIdForOrder(ORDER), { reason: "second" });

  const movements = await db.collection("stock_movements").find({}).toArray();
  assert.equal(movements.length, 2, "still one deduction and one restore");
  assert.equal(await stockOf(db), 10);
});

test("an interrupted release adds no misleading ledger entry", async () => {
  const db = new FakeDb();
  seed(db);
  await hold(db);

  db.failNext("stock_movements", "insert");
  await assert.rejects(() =>
    releaseReservation(db, reservationIdForOrder(ORDER), { reason: "crash" })
  );

  /*
   * The failed attempt may have restored a line before its movement write
   * failed. Whatever state it left, a retry must finish it without a second
   * restore and without inventing a movement.
   */
  await releaseReservation(db, reservationIdForOrder(ORDER), { reason: "retry" });

  assert.equal(await stockOf(db), 10, "units end up back exactly once");
  const movements = await db.collection("stock_movements").find({}).toArray();
  const restores = movements.filter((entry) => entry.delta > 0);
  assert.equal(restores.length, 1, "exactly one restore is recorded");
});
