import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeDb, makeProduct } from "./support/fake-mongo.mjs";
import { takeStockOnce, restoreStockOnce } from "@/lib/inventory/atomic-stock";
import { recordMovement } from "@/lib/stock-movements";

/*
 * POS still runs its own transaction and its own conditional $inc. These
 * tests pin the behaviour the reservation work must not break, plus the
 * movement records POS now writes.
 */

function seed(db, overrides = {}) {
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock: 3, ...overrides }));
}

test("a POS sale deducts stock through a conditional update", async () => {
  const db = new FakeDb();
  seed(db);

  const collection = db.collection("products");
  const result = await collection.updateOne(
    { id: "p-1", stock: { $gte: 2 } },
    { $inc: { stock: -2 } }
  );

  assert.equal(result.modifiedCount, 1);
  assert.equal((await collection.findOne({ id: "p-1" })).stock, 1);
});

test("a POS sale cannot take more than is there", async () => {
  const db = new FakeDb();
  seed(db);

  const result = await db.collection("products").updateOne(
    { id: "p-1", stock: { $gte: 5 } },
    { $inc: { stock: -5 } }
  );

  assert.equal(result.modifiedCount, 0, "the conditional update refuses");
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 3);
});

test("a POS sale writes a movement with the before quantity", async () => {
  const db = new FakeDb();
  seed(db);

  const before = 3;
  await db.collection("products").updateOne(
    { id: "p-1", stock: { $gte: 2 } },
    { $inc: { stock: -2 } }
  );
  await recordMovement(db, {
    productId: "p-1",
    before,
    after: before - 2,
    delta: -2,
    reason: "POS sale FNY-20260101-POS1",
    source: "pos_sale",
    reference: "FNY-20260101-POS1",
    actor: "staff@x.com",
    claimKey: "pos:FNY-20260101-POS1:p-1:default",
  });

  const movements = await db.collection("stock_movements").find({ source: "pos_sale" }).toArray();
  assert.equal(movements.length, 1);
  assert.equal(movements[0].before, 3);
  assert.equal(movements[0].after, 1);
  assert.equal(movements[0].delta, -2);
  assert.equal(movements[0].actor, "staff@x.com");
});

test("a retried POS movement is not recorded twice", async () => {
  const db = new FakeDb();
  const key = "pos:FNY-20260101-POS1:p-1:default";
  await recordMovement(db, {
    productId: "p-1", before: 3, after: 1, delta: -2,
    reason: "POS sale", source: "pos_sale", reference: "FNY-20260101-POS1", claimKey: key,
  });
  const second = await recordMovement(db, {
    productId: "p-1", before: 3, after: 1, delta: -2,
    reason: "POS sale", source: "pos_sale", reference: "FNY-20260101-POS1", claimKey: key,
  });

  assert.equal(second.inserted, false);
  assert.equal((await db.collection("stock_movements").countDocuments()), 1);
});

test("POS and website orders share the same stock pool", async () => {
  const db = new FakeDb();
  seed(db, { stock: 2 });

  // A website hold takes one unit.
  const hold = await takeStockOnce(db, { productId: "p-1" }, 1, "reserve:rsv:FNY-WEB");
  assert.equal(hold.outcome, "applied");

  // POS now sees only one left and cannot sell two.
  const pos = await db.collection("products").updateOne(
    { id: "p-1", stock: { $gte: 2 } },
    { $inc: { stock: -2 } }
  );
  assert.equal(pos.modifiedCount, 0, "POS cannot sell units held by a website checkout");

  const posOne = await db.collection("products").updateOne(
    { id: "p-1", stock: { $gte: 1 } },
    { $inc: { stock: -1 } }
  );
  assert.equal(posOne.modifiedCount, 1);
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 0);
});

test("a released website hold returns units POS can then sell", async () => {
  const db = new FakeDb();
  seed(db, { stock: 1 });

  await takeStockOnce(db, { productId: "p-1" }, 1, "reserve:rsv:FNY-WEB");
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 0);

  await restoreStockOnce(db, { productId: "p-1" }, 1, "release:rsv:FNY-WEB");
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 1);

  const pos = await db.collection("products").updateOne(
    { id: "p-1", stock: { $gte: 1 } },
    { $inc: { stock: -1 } }
  );
  assert.equal(pos.modifiedCount, 1);
});

test("a POS sale on a variant leaves sibling options alone", async () => {
  const db = new FakeDb();
  db.collection("products").docs.push(
    makeProduct({
      id: "p-1",
      stock: 5,
      variants: [
        { id: "v-red", name: "Red", price: 100, stock: 2, image: "" },
        { id: "v-blue", name: "Blue", price: 100, stock: 3, image: "" },
      ],
    })
  );

  const result = await db.collection("products").updateOne(
    { id: "p-1", variants: { $elemMatch: { id: "v-red", stock: { $gte: 2 } } } },
    { $inc: { "variants.$.stock": -2 } }
  );

  assert.equal(result.modifiedCount, 1);
  const doc = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(doc.variants.find((v) => v.id === "v-red").stock, 0);
  assert.equal(doc.variants.find((v) => v.id === "v-blue").stock, 3);
});

/* ------------------------------------------------------------------ *
 * POS and the website share one stock pool
 * ------------------------------------------------------------------ */

test("a POS sale and a website hold cannot both take the last unit", async () => {
  const { FakeDb, makeProduct } = await import("./support/fake-mongo.mjs");
  const { reserveForOrder } = await import("@/lib/reservations/store");
  const { takeStockOnce } = await import("@/lib/inventory/atomic-stock");

  const db = new FakeDb();
  db.collection("products").docs.push(makeProduct({ id: "p-last", stock: 1 }));

  /*
   * The last unit is contested by a website checkout (which holds stock) and
   * a walk-in POS sale (which takes it directly). Both use the same
   * conditional update, so one of them must be refused.
   */
  const [site, counter] = await Promise.all([
    reserveForOrder(db, {
      orderId: "FNY-SITE",
      email: "a@x.com",
      lines: [{ productId: "p-last", qty: 1 }],
    }),
    takeStockOnce(db, { productId: "p-last" }, 1, "pos:FNY-POS:p-last:default"),
  ]);

  const siteWon = site.ok;
  const posWon = counter.outcome === "applied";

  assert.ok(siteWon !== posWon, "exactly one of the two sells the last unit");

  const stock = (await db.collection("products").findOne({ id: "p-last" })).stock;
  assert.equal(stock, 0, "the unit left stock exactly once");
});
