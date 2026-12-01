import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import { deleteProductIfUnused } from "@/lib/inventory/product-deletion";
import { takeStockOnce } from "@/lib/inventory/atomic-stock";

function seed(db, product = {}) {
  db.collection("products").docs.push(makeProduct({ id: "p-delete", stock: 4, ...product }));
}

test("an unused product is deleted through the claim lifecycle", async () => {
  const db = new FakeDb();
  seed(db);

  const result = await deleteProductIfUnused(db, "p-delete");

  assert.equal(result.status, "deleted");
  assert.equal(await db.collection("products").countDocuments({ id: "p-delete" }), 0);
});

test("a product referenced by an order is kept and its deletion claim released", async () => {
  const db = new FakeDb();
  seed(db);
  await db.collection("orders").insertOne(
    makeOrder({ items: [{ productId: "p-delete", name: "Kettle", unitPrice: 100, qty: 1 }] })
  );

  const result = await deleteProductIfUnused(db, "p-delete");
  const product = await db.collection("products").findOne({ id: "p-delete" });

  assert.equal(result.status, "blocked");
  assert.match(result.reason, /order/);
  assert.equal(product["~deletingImportProduct"], undefined);
});

test("an active reservation blocks deletion even when its status is active", async () => {
  const db = new FakeDb();
  seed(db);
  await db.collection("stock_reservations").insertOne({
    _id: "reservation-active",
    lines: [{ productId: "p-delete", qty: 1 }],
    status: "active",
    expiresAt: new Date(Date.now() + 60_000),
  });

  const result = await deleteProductIfUnused(db, "p-delete");

  assert.equal(result.status, "blocked");
  assert.match(result.reason, /active checkout/);
  assert.equal(await db.collection("products").countDocuments({ id: "p-delete" }), 1);
});

test("a stock write that wins before the deletion claim prevents deletion", async () => {
  const db = new FakeDb();
  seed(db);
  const products = db.collection("products");
  const originalUpdate = products.updateOne.bind(products);
  let raced = false;
  products.updateOne = async (filter, update, options) => {
    if (!raced && update?.$set?.["~deletingImportProduct"]) {
      raced = true;
      const sale = await takeStockOnce(db, { productId: "p-delete" }, 1, "pos:before-delete-claim");
      assert.equal(sale.outcome, "applied");
    }
    return originalUpdate(filter, update, options);
  };

  const result = await deleteProductIfUnused(db, "p-delete");

  products.updateOne = originalUpdate;
  assert.equal(result.status, "blocked");
  assert.equal((await products.findOne({ id: "p-delete" })).stock, 3);
});
