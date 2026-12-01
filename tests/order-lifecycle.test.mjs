import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeDb, makeProduct, makeOrder } from "./support/fake-mongo.mjs";
import {
  cancelOrder,
  confirmRefundAndRestock,
  markReturnReceived,
  abandonCheckout,
  releaseExpiredReservations,
  resolveLatePaymentReview,
} from "@/lib/orders/lifecycle";
import { reserveForOrder, consumeReservation } from "@/lib/reservations/store";
import { planCancellation, planRefundConfirmation, canTransition } from "@/lib/orders/transitions";

const ORDER = "FNY-20260101-AAAA";

function seed(db, orderOverrides = {}, stock = 5) {
  db.collection("products").docs.push(makeProduct({ stock }));
  db.collection("orders").docs.push(makeOrder(orderOverrides));
}

async function stock(db) {
  return (await db.collection("products").findOne({ id: "p-1" })).stock;
}
async function order(db) {
  return db.collection("orders").findOne({ id: ORDER });
}

/* ------------------------------------------------------------------ *
 * Rules
 * ------------------------------------------------------------------ */

test("an unpaid cancellation releases the hold; a paid one asks for a refund", () => {
  const unpaid = planCancellation({
    status: "pending_payment",
    payment: { status: "pending" },
    fulfilment: "delivery",
  });
  assert.equal(unpaid.kind, "release_hold");

  const paid = planCancellation({
    status: "paid",
    payment: { status: "paid" },
    fulfilment: "delivery",
  });
  assert.equal(paid.kind, "refund_required");
  assert.equal(paid.awaitingReturn, false);

  const shipped = planCancellation({
    status: "out_for_delivery",
    payment: { status: "paid" },
    fulfilment: "delivery",
  });
  assert.equal(shipped.kind, "refund_required");
  assert.equal(shipped.awaitingReturn, true, "shipped goods must come back first");
});

test("status changes follow the allowed edges", () => {
  assert.equal(canTransition("pending_payment", "paid"), true);
  assert.equal(canTransition("paid", "processing"), true);
  assert.equal(canTransition("completed", "refunded"), true);
  assert.equal(canTransition("refunded", "paid"), false);
});

test("confirming a refund needs a reference", () => {
  const blocked = planRefundConfirmation({
    status: "paid",
    payment: { status: "paid" },
    refundReference: "   ",
  });
  assert.equal(blocked.kind, "blocked");
});

/* ------------------------------------------------------------------ *
 * Cancelling
 * ------------------------------------------------------------------ */

test("cancelling an unpaid order returns the units at once", async () => {
  const db = new FakeDb();
  seed(db);
  await reserveForOrder(db, { orderId: ORDER, email: "ada@example.com", lines: [{ productId: "p-1", qty: 2 }] });
  assert.equal(await stock(db), 3);

  const result = await cancelOrder(db, await order(db));
  assert.equal(result.kind, "released");
  assert.equal(await stock(db), 5);
  assert.equal((await order(db)).status, "cancelled");
});

test("cancelling a paid order does NOT restock — it waits for the refund", async () => {
  const db = new FakeDb();
  seed(db, { status: "paid", payment: { method: "paystack", status: "paid", amount: 40000 } });
  const reservation = await reserveForOrder(db, {
    orderId: ORDER,
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });
  await consumeReservation(db, reservation.reservation._id);
  assert.equal(await stock(db), 3, "sold units stay sold");

  const result = await cancelOrder(db, await order(db));
  assert.equal(result.kind, "refund_required");
  assert.equal(await stock(db), 3, "stock did not move on cancellation");

  const saved = await order(db);
  assert.equal(saved.status, "cancelled");
  assert.equal(saved.review.state, "refund_pending");
  assert.equal(saved.review.kind, "paid_cancellation");
});

test("cancelling ships-goods records that a return is awaited", async () => {
  const db = new FakeDb();
  seed(db, { status: "out_for_delivery", payment: { method: "paystack", status: "paid", amount: 40000 } });

  const result = await cancelOrder(db, await order(db));
  assert.equal(result.awaitingReturn, true);
  assert.equal((await order(db)).review.awaitingReturn, true);
});

/* ------------------------------------------------------------------ *
 * Refund confirmation and restock
 * ------------------------------------------------------------------ */

test("confirming the refund restores the units exactly once", async () => {
  const db = new FakeDb();
  seed(db, { status: "cancelled", payment: { method: "paystack", status: "paid", amount: 40000 } });
  const reservation = await reserveForOrder(db, {
    orderId: ORDER,
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });
  await consumeReservation(db, reservation.reservation._id);
  assert.equal(await stock(db), 3);

  const first = await confirmRefundAndRestock(db, await order(db), {
    refundReference: "RFD-123",
  });
  const second = await confirmRefundAndRestock(db, await order(db), {
    refundReference: "RFD-123",
  });

  assert.equal(first.kind, "restored");
  assert.equal(first.restored, 1);
  assert.equal(await stock(db), 5, "restored once");
  assert.equal((await order(db)).status, "refunded");

  // A second confirmation finds nothing left to restore.
  assert.equal(second.kind, "blocked");
  assert.equal(await stock(db), 5, "still five — not seven");
});

test("a double click on confirm refund does not double restock", async () => {
  const db = new FakeDb();
  seed(db, { status: "cancelled", payment: { method: "paystack", status: "paid", amount: 40000 } });
  const reservation = await reserveForOrder(db, {
    orderId: ORDER,
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });
  await consumeReservation(db, reservation.reservation._id);

  const [a, b] = await Promise.all([
    confirmRefundAndRestock(db, await order(db), { refundReference: "RFD-1" }),
    confirmRefundAndRestock(db, await order(db), { refundReference: "RFD-1" }),
  ]);

  const restoredCount = [a, b].filter((entry) => entry.kind === "restored").length;
  assert.ok(restoredCount >= 1);
  assert.equal(await stock(db), 5, "the units came back once");
});

test("a restock interrupted part-way can be retried without doubling", async () => {
  const db = new FakeDb();
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock: 3 }));
  db.collection("products").docs.push(makeProduct({ id: "p-2", stock: 0 }));
  db.collection("orders").docs.push(
    makeOrder({
      status: "cancelled",
      payment: { method: "paystack", status: "paid", amount: 40000 },
      items: [
        { productId: "p-1", name: "A", unitPrice: 1000, qty: 2 },
        { productId: "p-2", name: "B", unitPrice: 1000, qty: 1 },
      ],
    })
  );

  // The audit insert fails part-way through the restock.
  db.failNext("stock_movements", "insert");
  const pending = await order(db);
  await assert.rejects(() =>
    confirmRefundAndRestock(db, pending, { refundReference: "RFD-1" })
  );

  // The order is not marked refunded, so staff can simply press it again.
  const crashed = await order(db);
  assert.notEqual(crashed.status, "refunded", "a failed restock does not claim to be finished");

  const afterCrash1 = (await db.collection("products").findOne({ id: "p-1" })).stock;
  const afterCrash2 = (await db.collection("products").findOne({ id: "p-2" })).stock;

  // Retry: the claim markers make the already-restored line a no-op.
  const retry = await confirmRefundAndRestock(db, await order(db), { refundReference: "RFD-1" });

  const p1 = (await db.collection("products").findOne({ id: "p-1" })).stock;
  const p2 = (await db.collection("products").findOne({ id: "p-2" })).stock;

  assert.equal(retry.kind, "restored");
  assert.equal(p1, 5, `p-1 restored exactly once (was ${afterCrash1}, now ${p1})`);
  assert.equal(p2, 1, `p-2 restored exactly once (was ${afterCrash2}, now ${p2})`);
  assert.equal((await order(db)).status, "refunded");
});

test("shipped goods need the return recorded before restocking", async () => {
  const db = new FakeDb();
  seed(db, {
    status: "cancelled",
    payment: { method: "paystack", status: "paid", amount: 40000 },
    review: { state: "refund_pending", awaitingReturn: true, returnReceived: false },
  });

  const blocked = await confirmRefundAndRestock(db, await order(db), { refundReference: "RFD-9" });
  assert.equal(blocked.kind, "blocked");
  assert.match(blocked.note, /return/i);

  const recorded = await markReturnReceived(db, await order(db), { by: "staff@x.com" });
  assert.equal(recorded.kind, "recorded");
  assert.equal((await order(db)).review.returnReceived, true);

  const allowed = await confirmRefundAndRestock(db, await order(db), { refundReference: "RFD-9" });
  assert.equal(allowed.kind, "restored");
});

/* ------------------------------------------------------------------ *
 * Abandon and expiry
 * ------------------------------------------------------------------ */

test("abandoning checkout returns the held units", async () => {
  const db = new FakeDb();
  seed(db);
  await reserveForOrder(db, { orderId: ORDER, email: "ada@example.com", lines: [{ productId: "p-1", qty: 2 }] });

  const result = await abandonCheckout(db, await order(db));
  assert.equal(result.kind, "released");
  assert.equal(await stock(db), 5);
});

test("abandoning a paid order does nothing", async () => {
  const db = new FakeDb();
  seed(db, { status: "paid", payment: { method: "paystack", status: "paid", amount: 40000 } });
  const result = await abandonCheckout(db, await order(db));
  assert.equal(result.kind, "unchanged");
});

test("an expired hold is swept back into stock", async () => {
  const db = new FakeDb();
  seed(db);
  const past = new Date(Date.now() - 5 * 60 * 1000);
  await reserveForOrder(db, {
    orderId: ORDER,
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
    now: past,
    ttlMs: 60 * 1000, // expired two minutes before "now", past the grace window
  });
  assert.equal(await stock(db), 3);

  const result = await releaseExpiredReservations(db, {});
  assert.equal(result.released, 1);
  assert.equal(await stock(db), 5);
});

test("the sweeper never releases a hold whose order has been paid", async () => {
  const db = new FakeDb();
  seed(db, { payment: { method: "paystack", status: "paid", amount: 40000 } });
  const past = new Date(Date.now() - 5 * 60 * 1000);
  await reserveForOrder(db, {
    orderId: ORDER,
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
    now: past,
    ttlMs: 60 * 1000,
  });

  const result = await releaseExpiredReservations(db, {});
  assert.equal(result.released, 0, "paid orders are left to the settlement path");
  assert.equal(await stock(db), 3);
});

test("running the sweep twice releases only once", async () => {
  const db = new FakeDb();
  seed(db);
  await reserveForOrder(db, {
    orderId: ORDER,
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
    now: new Date(Date.now() - 5 * 60 * 1000),
    ttlMs: 60 * 1000,
  });

  await releaseExpiredReservations(db, {});
  const second = await releaseExpiredReservations(db, {});
  assert.equal(second.released, 0);
  assert.equal(await stock(db), 5);
});

/* ------------------------------------------------------------------ *
 * Late payment review resolution
 * ------------------------------------------------------------------ */

test("a late-payment review can be closed by refunding", async () => {
  const db = new FakeDb();
  seed(db, {
    payment: { method: "paystack", status: "paid", amount: 40000 },
    review: { state: "needs_review", kind: "late_payment" },
  });

  const blocked = await resolveLatePaymentReview(db, await order(db), { decision: "refunded" });
  assert.equal(blocked.kind, "blocked", "a refund reference is required");

  const done = await resolveLatePaymentReview(db, await order(db), {
    decision: "refunded",
    refundReference: "RFD-77",
    by: "staff@x.com",
  });
  assert.equal(done.kind, "resolved");
  const saved = await order(db);
  assert.equal(saved.status, "refunded");
  assert.equal(saved.review.state, "resolved");
});

test("a late-payment review can be closed by restocking and proceeding", async () => {
  const db = new FakeDb();
  seed(db, {
    payment: { method: "paystack", status: "paid", amount: 40000 },
    review: { state: "needs_review", kind: "late_payment" },
  });

  const done = await resolveLatePaymentReview(db, await order(db), {
    decision: "restocked_and_fulfil",
  });
  assert.equal(done.kind, "resolved");
  assert.equal((await order(db)).status, "processing");
});

test("an order with no review cannot be resolved twice", async () => {
  const db = new FakeDb();
  seed(db, {
    payment: { method: "paystack", status: "paid", amount: 40000 },
    review: { state: "resolved" },
  });
  const result = await resolveLatePaymentReview(db, await order(db), { decision: "refunded", refundReference: "x" });
  assert.equal(result.kind, "blocked");
});

test("competing staff decisions cannot both resolve a late-payment review", async () => {
  const db = new FakeDb();
  seed(db, {
    payment: { method: "paystack", status: "paid", amount: 40000 },
    review: { state: "needs_review", kind: "late_payment" },
  });
  const snapshot = await order(db);

  const outcomes = await Promise.all([
    resolveLatePaymentReview(db, snapshot, {
      decision: "refunded",
      refundReference: "RFD-RACE",
      by: "staff-a",
    }),
    resolveLatePaymentReview(db, snapshot, {
      decision: "restocked_and_fulfil",
      by: "staff-b",
    }),
  ]);

  assert.equal(outcomes.filter((entry) => entry.kind === "resolved").length, 1);
  assert.equal(outcomes.filter((entry) => entry.kind === "blocked").length, 1);
  assert.equal((await order(db)).review.state, "resolved");
});
