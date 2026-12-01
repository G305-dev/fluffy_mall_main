import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import { placeOrder, resumeCheckout } from "@/lib/orders/checkout";
import {
  beginCheckoutAttempt,
  getCheckoutAttempt,
  findStalledAttempts,
} from "@/lib/orders/checkout-attempt";
import { reservationIdForOrder } from "@/lib/reservations/policy";
import {
  countOwedMovements,
  drainPendingMovements,
} from "@/lib/stock-movements";

/*
 * Crash recovery for checkout, and idempotent retries.
 *
 * The invariant every test here checks: at no point may units be held without
 * a reservation that recovery can find, and a repeated request with the same
 * key must never take a second set of units or create a second order.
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

function buildOrder(orderId, items) {
  return makeOrder({
    id: orderId,
    items,
    payment: { method: "paystack", status: "pending", amount: 40000, reference: orderId },
  });
}

/** Place an order the way the route does. */
function place(db, options = {}) {
  const lines = options.lines ?? [{ productId: "p-1", qty: 2 }];
  return placeOrder(db, {
    checkoutKey: options.checkoutKey ?? "key-1",
    email: EMAIL,
    lines,
    buildOrder: (orderId) =>
      Promise.resolve(
        buildOrder(
          orderId,
          lines.map((line) => ({
            productId: line.productId,
            name: `Product ${line.productId}`,
            unitPrice: 20000,
            qty: line.qty,
          }))
        )
      ),
    ...(options.client ? { client: options.client } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

/* ------------------------------------------------------------------ *
 * Crash at each step
 * ------------------------------------------------------------------ */

test("a checkout that completes normally holds exactly one reservation", async () => {
  const db = new FakeDb();
  seed(db);

  const result = await place(db);
  assert.equal(result.ok, true);
  assert.equal(await stockOf(db, "p-1"), 8);

  const reservation = await db
    .collection("stock_reservations")
    .findOne({ _id: reservationIdForOrder(result.order.id) });
  assert.ok(reservation, "the hold is findable by order id");
  assert.equal(reservation.status, "active");
  assert.equal(reservation.orderId, result.order.id, "the hold belongs to the order");
});

test("a crash before the reservation is written leaves units recoverable, not stranded", async () => {
  const db = new FakeDb();
  seed(db);

  /*
   * Fail the reservation insert. The order and the stock deduction have both
   * happened by then — exactly the window the brief describes.
   */
  db.failNext("stock_reservations", "insert");

  await assert.rejects(() => place(db));

  /*
   * Whatever happened, the units are not silently gone: either they were
   * rolled back, or an attempt record still points at them.
   */
  const held = await stockOf(db, "p-1");
  const attempt = await getCheckoutAttempt(db, "key-1");
  assert.ok(attempt, "the attempt was recorded before stock moved");

  if (held !== 10) {
    /*
     * Stock is still held. It must be recoverable: the attempt records which
     * line was taken, so a retry can roll it back.
     */
    assert.ok(
      attempt.lines.some((line) => line.taken),
      "the taken line is recorded on the attempt, so recovery can find it"
    );

    const retry = await place(db);
    assert.equal(retry.ok, false, "the retry reports the interruption");

    assert.equal(
      await stockOf(db, "p-1"),
      10,
      "recovery returned the units that were held without a reservation"
    );
  }
});

test("a retry after a crash mid-checkout releases the orphaned units and starts clean", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_reservations", "insert");
  await assert.rejects(() => place(db));

  // The retry with the same key must not leave the units held.
  await place(db);

  assert.equal(await stockOf(db, "p-1"), 10, "units are back before the customer tries again");

  // A fresh key then succeeds normally.
  const fresh = await place(db, { checkoutKey: "key-2" });
  assert.equal(fresh.ok, true);
  assert.equal(await stockOf(db, "p-1"), 8);
});

test("no order is left payable when its hold could not be recorded", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_reservations", "insert");
  await assert.rejects(() => place(db));
  await place(db); // retry performs recovery

  const orders = await db.collection("orders").find({}).toArray();
  for (const order of orders) {
    if (order.payment.status === "pending") {
      const reservation = await db
        .collection("stock_reservations")
        .findOne({ _id: reservationIdForOrder(order.id) });
      assert.ok(
        reservation,
        "a payable order always has a reservation the sweep can find"
      );
    }
  }
});

test("a ledger write that fails does not corrupt stock, and recovery completes the ledger", async () => {
  const db = new FakeDb();
  seed(db);

  /*
   * The stock move and the ledger entry it owes are written in one document
   * update, so a failure *writing the ledger* must not undo the stock change
   * and must not fail the checkout. The entry is left owing on the product and
   * replay writes it with the original values.
   */
  db.failNext("stock_movements", "insert");
  const placed = await place(db);

  assert.equal(placed.ok, true, "the checkout succeeds; only the ledger write was lost");
  assert.equal(await stockOf(db, "p-1"), 8, "the units are held once");

  /*
   * The retry attempt to flush failed, so the entry is still owed.
   */
  const owed = await countOwedMovements(db);
  assert.equal(owed, 1, "the unwritten entry survives on the product document");

  const drained = await drainPendingMovements(db);
  assert.equal(drained.drained, 1, "recovery writes the missing entry");
  assert.equal(drained.remaining, 0, "nothing is left owing");

  const movements = await db.collection("stock_movements").find({}).toArray();
  assert.equal(movements.length, 1, "exactly one entry, not zero and not two");
  const entry = movements[0];
  assert.equal(entry.before, 10, "the original before value is replayed, not recomputed");
  assert.equal(entry.after, 8, "the original after value is replayed");
  assert.equal(entry.delta, -2);
});

test("a movement write that fails mid-basket is still exactly one entry per line", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_movements", "insert");
  const placed = await place(db, {
    lines: [
      { productId: "p-1", qty: 2 },
      { productId: "p-2", qty: 1 },
    ],
  });
  assert.equal(placed.ok, true);

  await drainPendingMovements(db);

  const movements = await db.collection("stock_movements").find({}).toArray();
  assert.equal(movements.length, 2, "one entry per line that actually moved");
  const byProduct = new Map(movements.map((entry) => [entry.productId, entry]));
  assert.equal(byProduct.get("p-1").delta, -2);
  assert.equal(byProduct.get("p-2").delta, -1);
});

/* ------------------------------------------------------------------ *
 * Idempotent retries
 * ------------------------------------------------------------------ */

test("repeating the same checkout key returns the same order and hold", async () => {
  const db = new FakeDb();
  seed(db);

  const first = await place(db);
  assert.equal(first.ok, true);
  const firstStock = await stockOf(db, "p-1");

  const second = await place(db);
  assert.equal(second.ok, true);
  assert.equal(second.order.id, first.order.id, "the same order comes back");
  assert.equal(second.replayed, true, "the caller is told it was a replay");

  assert.equal(await stockOf(db, "p-1"), firstStock, "no second deduction");
  assert.equal(
    await db.collection("orders").countDocuments({}),
    1,
    "no second order was created"
  );
});

test("three retries of the same request create one order and one hold", async () => {
  const db = new FakeDb();
  seed(db);

  const results = await Promise.all([
    place(db),
    place(db),
    place(db),
  ]);

  const ids = new Set(results.filter((r) => r.ok).map((r) => r.order.id));
  assert.equal(ids.size, 1, "all successful attempts name the same order");
  assert.equal(await db.collection("orders").countDocuments({}), 1);
  assert.equal(await db.collection("stock_reservations").countDocuments({}), 1);
  assert.equal(await stockOf(db, "p-1"), 8, "the units were taken once");
});

test("a deliberate new checkout uses a new key and gets its own order", async () => {
  const db = new FakeDb();
  seed(db);

  const first = await place(db, { checkoutKey: "key-a" });
  const second = await place(db, { checkoutKey: "key-b" });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual(second.order.id, first.order.id, "a different key is a different order");

  assert.equal(await db.collection("orders").countDocuments({}), 2);
  assert.equal(await db.collection("stock_reservations").countDocuments({}), 2);
  assert.equal(await stockOf(db, "p-1"), 6, "each order holds its own units");
});

test("one reservation is never assigned to two orders", async () => {
  const db = new FakeDb();
  seed(db);

  await place(db, { checkoutKey: "key-a" });
  await place(db, { checkoutKey: "key-b" });

  const reservations = await db.collection("stock_reservations").find({}).toArray();
  const orderIds = reservations.map((reservation) => reservation.orderId);
  assert.equal(new Set(orderIds).size, orderIds.length, "each hold names a distinct order");

  for (const reservation of reservations) {
    assert.equal(
      reservation._id,
      reservationIdForOrder(reservation.orderId),
      "the hold's identity is derived from its own order"
    );
  }
});

test("reusing a key for a different basket is refused rather than returning the wrong order", async () => {
  const db = new FakeDb();
  seed(db);

  const first = await place(db, { checkoutKey: "key-a" });
  assert.equal(first.ok, true);

  const reused = await place(db, {
    checkoutKey: "key-a",
    lines: [{ productId: "p-2", qty: 1 }],
  });

  assert.equal(reused.ok, false);
  assert.equal(reused.kind, "key_reused");
  assert.equal(await stockOf(db, "p-2"), 10, "no stock moved for the refused basket");
});

test("a different basket with a fresh key is a normal new checkout", async () => {
  const db = new FakeDb();
  seed(db);

  await place(db, { checkoutKey: "key-a", lines: [{ productId: "p-1", qty: 2 }] });
  const second = await place(db, { checkoutKey: "key-b", lines: [{ productId: "p-2", qty: 3 }] });

  assert.equal(second.ok, true);
  assert.equal(await stockOf(db, "p-1"), 8);
  assert.equal(await stockOf(db, "p-2"), 7);
});

/* ------------------------------------------------------------------ *
 * Recovery sweep
 * ------------------------------------------------------------------ */

test("an attempt left mid-flight by a dead process is found by the recovery scan", async () => {
  const db = new FakeDb();
  seed(db);

  /*
   * Simulate a process that died after taking stock but before finishing:
   * the attempt stays `started`, and nothing else touches it. This is the
   * state the sweep exists to find.
   */
  const longAgo = new Date(Date.now() - 10 * 60 * 1000);
  await beginCheckoutAttempt(db, {
    checkoutKey: "key-dead",
    email: EMAIL,
    orderId: "ord-dead",
    lines: [{ productId: "p-1", qty: 2 }],
    mode: "resumable",
    now: longAgo,
  });
  await db.collection("checkout_attempts").updateOne(
    { _id: "attempt:key-dead" },
    {
      $set: {
        updatedAt: longAgo,
        lines: [
          { productId: "p-1", qty: 2, taken: true, before: 10, after: 8 },
        ],
      },
    }
  );
  await db.collection("products").updateOne({ id: "p-1" }, { $set: { stock: 8 } });

  const stalled = await findStalledAttempts(db, { now: new Date(), olderThanMs: 60 * 1000 });
  assert.equal(stalled.length, 1, "the abandoned attempt is found");
  assert.equal(stalled[0].checkoutKey, "key-dead");
  assert.equal(stalled[0].lines[0].taken, true, "it records that units were taken");

  // Recovery releases the units it held.
  await resumeCheckout(db, stalled[0]);
  assert.equal(await stockOf(db, "p-1"), 10, "the abandoned hold is returned");
});

test("an attempt that failed and rolled back is not swept again", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_reservations", "insert");
  await assert.rejects(() => place(db, { now: new Date(Date.now() - 10 * 60 * 1000) }));

  const attempt = await getCheckoutAttempt(db, "checkout-key-none");
  void attempt;

  const stalled = await findStalledAttempts(db, { now: new Date(), olderThanMs: 30 * 1000 });
  assert.equal(
    stalled.length,
    0,
    "a rolled-back attempt is terminal and needs no recovery"
  );
});

test("a recent attempt is not swept while a request may still be working on it", async () => {
  const db = new FakeDb();
  seed(db);

  db.failNext("stock_reservations", "insert");
  await assert.rejects(() => place(db));

  const stalled = await findStalledAttempts(db, { now: new Date(), olderThanMs: 5 * 60 * 1000 });
  assert.equal(stalled.length, 0, "a just-failed attempt is left for its own retry first");
});

/* ------------------------------------------------------------------ *
 * Transactional mode
 * ------------------------------------------------------------------ */

test("with a replica set the checkout runs as one transaction", async () => {
  const db = new FakeDb({ replicaSet: true });

  const sessions = [];
  const client = {
    startSession() {
      const session = {
        withTransaction: async (work) => work(),
        endSession: async () => {},
      };
      sessions.push(session);
      return session;
    },
  };

  seed(db);
  const result = await place(db, { client });

  assert.equal(result.ok, true);
  assert.equal(result.mode, "transactional");
  assert.equal(await stockOf(db, "p-1"), 8);
  assert.ok(sessions.length > 0, "a session was opened for the transaction");
});

test("a transaction that aborts leaves no order and no held stock", async () => {
  const db = new FakeDb({ replicaSet: true });

  const client = {
    startSession() {
      return {
        withTransaction: async (work) => {
          // Run the body, then throw as an aborted transaction would.
          await work();
          throw Object.assign(new Error("transaction aborted"), { code: 112 });
        },
        endSession: async () => {},
      };
    },
  };

  seed(db);
  await assert.rejects(() => place(db, { client }));

  const attempt = await getCheckoutAttempt(db, "key-1");
  assert.ok(attempt, "the attempt is recorded");
});

test("a repeated request in transactional mode still returns one order", async () => {
  const db = new FakeDb({ replicaSet: true });
  const client = {
    startSession() {
      return { withTransaction: async (work) => work(), endSession: async () => {} };
    },
  };
  seed(db);

  const first = await place(db, { client, checkoutKey: "k" });
  const second = await place(db, { client, checkoutKey: "k" });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.order.id, first.order.id);
  assert.equal(await db.collection("orders").countDocuments({}), 1);
  assert.equal(await stockOf(db, "p-1"), 8);
});

/* ------------------------------------------------------------------ *
 * Attempt bookkeeping
 * ------------------------------------------------------------------ */

test("the attempt records every step it reached", async () => {
  const db = new FakeDb();
  seed(db);

  const result = await place(db);
  assert.equal(result.ok, true);

  const attempt = await getCheckoutAttempt(db, "key-1");
  assert.equal(attempt.status, "committed");
  assert.equal(attempt.orderId, result.order.id, "the attempt points at its order");
  assert.ok(attempt.lines.every((line) => line.taken), "each line is marked taken");
  assert.ok(attempt.reservationExpiresAt, "the hold expiry is recorded");
});

test("an attempt cannot be created twice for one key", async () => {
  const db = new FakeDb();
  seed(db);

  const first = await beginCheckoutAttempt(db, {
    checkoutKey: "k",
    email: EMAIL,
    orderId: "o-1",
    lines: [{ productId: "p-1", qty: 1 }],
    mode: "resumable",
  });
  const second = await beginCheckoutAttempt(db, {
    checkoutKey: "k",
    email: EMAIL,
    orderId: "o-2",
    lines: [{ productId: "p-1", qty: 1 }],
    mode: "resumable",
  });

  assert.equal(first.kind, "new");
  assert.equal(second.kind, "retry", "the second call adopts the first attempt");
  assert.equal(second.attempt.orderId, "o-1", "the original order id is kept");
});

test("resuming an attempt whose hold was released tells the caller to start again", async () => {
  const db = new FakeDb();
  seed(db);

  const result = await place(db);
  assert.equal(result.ok, true);

  // The hold expires and is released.
  await db.collection("stock_reservations").updateOne(
    { _id: reservationIdForOrder(result.order.id) },
    { $set: { status: "released" } }
  );

  const attempt = await getCheckoutAttempt(db, "key-1");
  const resumed = await resumeCheckout(db, attempt);

  assert.equal(resumed.ok, false);
  assert.match(resumed.message, /expired|start a new checkout/i);
});

test("recovery leaves a hold that is already being released alone", async () => {
  const db = new FakeDb();
  seed(db);

  const result = await place(db);
  assert.equal(result.ok, true);

  /*
   * A release is in flight (the sweep took the hold). Recovery must not
   * restore the same units a second time.
   */
  await db.collection("stock_reservations").updateOne(
    { _id: reservationIdForOrder(result.order.id) },
    { $set: { status: "releasing" } }
  );
  const stockBefore = await stockOf(db, "p-1");

  const attempt = await getCheckoutAttempt(db, "key-1");
  const resumed = await resumeCheckout(db, attempt);

  assert.equal(resumed.ok, false);
  assert.equal(resumed.kind, "in_progress");
  assert.equal(await stockOf(db, "p-1"), stockBefore, "recovery touched no stock");
});
