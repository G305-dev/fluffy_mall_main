import { test } from "node:test";
import assert from "node:assert/strict";
import { heldCarts, restoreLines } from "../lib/held-pos-sales.ts";

const item = { key: "glass:set4", productId: "glass", variantId: "set4", name: "Glasses", variantName: "Set of 4", stock: 5, price: 1200 };
const basket = { lines: [{ item, qty: 3 }], name: "A", phone: "", reference: "", amount: "", method: "card" };

test("resuming uses the same variant's latest price and stock and keeps the requested quantity", () => {
  const updated = { ...item, price: 1250, stock: 1 };
  const other = { ...item, key: "glass:set6", variantId: "set6" };
  assert.deepEqual(restoreLines(basket, [other, updated]), { lines: [{ item: updated, qty: 3 }], priceChanged: true });
  assert.equal(basket.lines[0].item.stock, 5);
});

test("a missing product stays visible with zero availability", () => {
  assert.deepEqual(restoreLines(basket, []), { lines: [{ item: { ...item, stock: 0 }, qty: 3 }], priceChanged: false });
});

test("a cashier identity is required before opening storage", async () => {
  await assert.rejects(heldCarts("", { action: "list" }), /Sign in/);
});
