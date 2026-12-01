import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeDb, makeProduct, makeOrder } from "./support/fake-mongo.mjs";
import { takeStockOnce, restoreStockOnce, adjustStock, StockConflictError } from "@/lib/inventory/atomic-stock";
import { reserveForOrder, releaseReservation, getReservationForOrder } from "@/lib/reservations/store";
import { normaliseLines, reservationIdForOrder } from "@/lib/reservations/policy";
import { StockValidationError } from "@/lib/stock-validation";

function product(db, overrides = {}) {
  const doc = makeProduct(overrides);
  db.collection("products").docs.push(doc);
  return doc;
}

async function stockOf(db, id = "p-1") {
  const doc = await db.collection("products").findOne({ id });
  return doc.stock;
}

test("two checkouts cannot both take the last unit", async () => {
  const db = new FakeDb();
  product(db, { stock: 1 });

  // Both attempt to reserve the same single unit.
  const first = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 1 }],
  });
  const second = await reserveForOrder(db, {
    orderId: "FNY-20260101-BBBB",
    email: "bob@example.com",
    lines: [{ productId: "p-1", qty: 1 }],
  });

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.reason, "insufficient");
  assert.equal(await stockOf(db), 0, "only one unit left the shelf");
});

test("the second buyer gets a clear message, not a silent partial order", async () => {
  const db = new FakeDb();
  product(db, { stock: 1 });
  await reserveForOrder(db, { orderId: "FNY-20260101-AAAA", email: "a@x.com", lines: [{ productId: "p-1", qty: 1 }] });
  const second = await reserveForOrder(db, { orderId: "FNY-20260101-BBBB", email: "b@x.com", lines: [{ productId: "p-1", qty: 1 }] });
  assert.equal(second.ok, false);
  assert.match(second.message, /only a limited quantity|no longer available/i);
});

test("a retry from the same order reuses its hold instead of taking more units", async () => {
  const db = new FakeDb();
  product(db, { stock: 5 });

  const first = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });
  const retry = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "ada@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });

  assert.equal(first.ok, true);
  assert.equal(first.reused, false);
  assert.equal(retry.ok, true);
  assert.equal(retry.reused, true);
  assert.equal(retry.reservation._id, first.reservation._id);
  assert.equal(await stockOf(db), 3, "the retry took nothing extra");
});

test("a second order cannot be handed another order's active reservation", async () => {
  const db = new FakeDb();
  product(db, { stock: 5 });

  await reserveForOrder(db, { orderId: "FNY-20260101-AAAA", email: "a@x.com", lines: [{ productId: "p-1", qty: 2 }] });
  const other = await reserveForOrder(db, {
    orderId: "FNY-20260101-BBBB",
    email: "a@x.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });

  assert.equal(other.ok, true);
  assert.equal(other.reused, false);
  assert.notEqual(other.reservation._id, reservationIdForOrder("FNY-20260101-AAAA"));
  assert.equal(await stockOf(db), 1, "each order took its own units");
});

test("a basket that cannot be completed is fully rolled back", async () => {
  const db = new FakeDb();
  product(db, { id: "p-1", stock: 5 });
  product(db, { id: "p-2", stock: 1 });

  const result = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "a@x.com",
    lines: [
      { productId: "p-1", qty: 3 },
      { productId: "p-2", qty: 4 },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(await stockOf(db, "p-1"), 5, "the first line went back");
  assert.equal(await stockOf(db, "p-2"), 1);

  const reservation = await getReservationForOrder(db, "FNY-20260101-AAAA");
  assert.equal(reservation, null, "no half-built reservation is left behind");
});

test("a rolled-back basket can be retried with the same order id", async () => {
  const db = new FakeDb();
  product(db, { id: "p-1", stock: 5 });
  product(db, { id: "p-2", stock: 1 });

  await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "a@x.com",
    lines: [{ productId: "p-1", qty: 3 }, { productId: "p-2", qty: 4 }],
  });

  // Customer reduces the quantity and tries again with the same order id.
  const retry = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "a@x.com",
    lines: [{ productId: "p-1", qty: 3 }, { productId: "p-2", qty: 1 }],
  });

  assert.equal(retry.ok, true, "the rollback cleared its own take markers");
  assert.equal(await stockOf(db, "p-1"), 2);
  assert.equal(await stockOf(db, "p-2"), 0);
});

test("variant stock is reserved per option, not shared", async () => {
  const db = new FakeDb();
  product(db, {
    stock: 4,
    variants: [
      { id: "v-red", name: "Red", price: 1000, stock: 1, image: "" },
      { id: "v-blue", name: "Blue", price: 1000, stock: 3, image: "" },
    ],
  });

  const red = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "a@x.com",
    lines: [{ productId: "p-1", variantId: "v-red", qty: 1 }],
  });
  const redAgain = await reserveForOrder(db, {
    orderId: "FNY-20260101-BBBB",
    email: "b@x.com",
    lines: [{ productId: "p-1", variantId: "v-red", qty: 1 }],
  });
  const blue = await reserveForOrder(db, {
    orderId: "FNY-20260101-CCCC",
    email: "c@x.com",
    lines: [{ productId: "p-1", variantId: "v-blue", qty: 3 }],
  });

  assert.equal(red.ok, true);
  assert.equal(redAgain.ok, false, "the red option is exhausted");
  assert.equal(blue.ok, true, "blue is unaffected");

  const doc = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(doc.variants.find((v) => v.id === "v-red").stock, 0);
  assert.equal(doc.variants.find((v) => v.id === "v-blue").stock, 0);
});

test("taking the same claim twice moves stock only once", async () => {
  const db = new FakeDb();
  product(db, { stock: 5 });

  const first = await takeStockOnce(db, { productId: "p-1" }, 2, "claim-1");
  const second = await takeStockOnce(db, { productId: "p-1" }, 2, "claim-1");

  assert.equal(first.outcome, "applied");
  assert.equal(second.outcome, "already_applied");
  assert.equal(await stockOf(db), 3, "one deduction, not two");
});

test("restoring the same claim twice puts units back only once", async () => {
  const db = new FakeDb();
  product(db, { stock: 0 });

  const first = await restoreStockOnce(db, { productId: "p-1" }, 2, "restore-1");
  const second = await restoreStockOnce(db, { productId: "p-1" }, 2, "restore-1");

  assert.equal(first.outcome, "applied");
  assert.equal(second.outcome, "already_applied");
  assert.equal(await stockOf(db), 2, "not 4");
});

test("releasing a reservation twice restores exactly once", async () => {
  const db = new FakeDb();
  product(db, { stock: 5 });

  const hold = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "a@x.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });
  assert.equal(hold.ok, true);
  assert.equal(await stockOf(db), 3);

  const first = await releaseReservation(db, hold.reservation._id, { reason: "test" });
  const second = await releaseReservation(db, hold.reservation._id, { reason: "test" });

  assert.equal(first.status, "released");
  assert.equal(first.restored, 1);
  assert.equal(second.status, "already");
  assert.equal(await stockOf(db), 5, "back to the original figure");
});

test("releasing after a crash mid-way finishes the remaining lines", async () => {
  const db = new FakeDb();
  product(db, { id: "p-1", stock: 5 });
  product(db, { id: "p-2", stock: 5 });

  const hold = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "a@x.com",
    lines: [{ productId: "p-1", qty: 2 }, { productId: "p-2", qty: 3 }],
  });
  assert.equal(await stockOf(db, "p-1"), 3);
  assert.equal(await stockOf(db, "p-2"), 2);

  // Crash while writing p-2's movement record during the release.
  db.failNext("stock_movements", "insert");
  await assert.rejects(() => releaseReservation(db, hold.reservation._id, { reason: "crash" }));

  // p-1 was restored before the crash; p-2 was not.
  const p1 = await stockOf(db, "p-1");
  const p2 = await stockOf(db, "p-2");
  assert.ok(p1 === 5 || p1 === 3, "p-1 is either restored or still held, never doubled");

  // Retry: the whole release is safe to repeat.
  const retry = await releaseReservation(db, hold.reservation._id, { reason: "retry" });
  assert.equal(retry.status, "released");
  assert.equal(await stockOf(db, "p-1"), 5, "restored exactly once");
  assert.equal(await stockOf(db, "p-2"), 5, "restored exactly once");
});

test("a consumed reservation is never returned to stock", async () => {
  const db = new FakeDb();
  product(db, { stock: 5 });
  const hold = await reserveForOrder(db, {
    orderId: "FNY-20260101-AAAA",
    email: "a@x.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });

  const { consumeReservation } = await import("@/lib/reservations/store");
  await consumeReservation(db, hold.reservation._id);

  const release = await releaseReservation(db, hold.reservation._id, { reason: "should not run" });
  assert.equal(release.status, "already");
  assert.equal(await stockOf(db), 3, "sold units stay sold");
});

test("adjustments respect the value the operator was shown", async () => {
  const db = new FakeDb();
  product(db, { stock: 10 });

  const applied = await adjustStock(db, { productId: "p-1" }, "remove", 3, { expectedBefore: 10 });
  assert.equal(applied.before, 10);
  assert.equal(applied.after, 7);

  await assert.rejects(
    () => adjustStock(db, { productId: "p-1" }, "remove", 1, { expectedBefore: 10 }),
    (error) => {
      assert.equal(error.name, "StockConflictError");
      assert.equal(error.currentStock, 7);
      return true;
    }
  );
  assert.equal(await stockOf(db), 7, "the stale edit did not land");
});

test("an adjustment cannot take stock below zero", async () => {
  const db = new FakeDb();
  product(db, { stock: 2 });
  await assert.rejects(
    () => adjustStock(db, { productId: "p-1" }, "remove", 5, {}),
    (error) => {
      // Name-based check: tsx loads this module twice across the "@/..." alias
      // boundary, so `instanceof` is unreliable under the test runner only.
      // Application code under Next resolves the alias once and uses instanceof.
      assert.equal(error.name, "StockValidationError");
      assert.match(error.message, /only 2 in stock/);
      return true;
    }
  );
  assert.equal(await stockOf(db), 2);
});

test("set-to-quantity writes the exact figure", async () => {
  const db = new FakeDb();
  product(db, { stock: 10 });
  const result = await adjustStock(db, { productId: "p-1" }, "set", 42, {});
  assert.equal(result.after, 42);
  assert.equal(await stockOf(db), 42);
});

test("adjusting a variant keeps the parent total in step", async () => {
  const db = new FakeDb();
  product(db, {
    stock: 4,
    productType: "variable",
    variants: [
      { id: "v-red", name: "Red", price: 1000, stock: 1, image: "" },
      { id: "v-blue", name: "Blue", price: 1000, stock: 3, image: "" },
    ],
  });

  await adjustStock(db, { productId: "p-1", variantId: "v-red" }, "add", 6, {});
  const doc = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(doc.variants.find((v) => v.id === "v-red").stock, 7);
  assert.equal(doc.stock, 10, "parent total is the sum of its options");
});

test("adjusting a deleted product fails clearly instead of creating one", async () => {
  const db = new FakeDb();
  await assert.rejects(
    () => adjustStock(db, { productId: "gone" }, "add", 1, {}),
    (error) => error.name === "StockConflictError"
  );
  const doc = await db.collection("products").findOne({ id: "gone" });
  assert.equal(doc, null);
});

test("cart lines for the same option merge before any stock moves", async () => {
  const merged = normaliseLines([
    { productId: "p-1", variantId: "v-red", qty: 1 },
    { productId: "p-1", variantId: "v-red", qty: 2 },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].qty, 3);
});

test("invalid reservation quantities are rejected, never rounded", async () => {
  for (const qty of [0, -1, 1.5, "2.5", "", null, NaN, Infinity]) {
    assert.throws(() => normaliseLines([{ productId: "p-1", qty }]));
  }
});

test("concurrent reservations for the final unit produce exactly one winner", async () => {
  const db = new FakeDb();
  product(db, { stock: 1 });

  const attempts = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      reserveForOrder(db, {
        orderId: `FNY-20260101-${String(index).padStart(4, "0")}`,
        email: `buyer${index}@x.com`,
        lines: [{ productId: "p-1", qty: 1 }],
      })
    )
  );

  const winners = attempts.filter((entry) => entry.ok);
  assert.equal(winners.length, 1, "exactly one buyer got the unit");
  assert.equal(await stockOf(db), 0);
  assert.equal(attempts.filter((entry) => !entry.ok).length, 11);
});
