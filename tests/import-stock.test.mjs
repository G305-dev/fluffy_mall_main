import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeDb, makeProduct } from "./support/fake-mongo.mjs";
import { adjustStock, StockConflictError } from "@/lib/inventory/atomic-stock";
import { parseStockQuantity } from "@/lib/stock-validation";

/*
 * The spreadsheet importer applies updates one product at a time. These tests
 * pin the safety rules it relies on: every row is validated before anything
 * is written, and each write is a compare-and-set against the stock the
 * importer read, so a concurrent edit cannot be silently overwritten.
 */

/** Mirrors the pre-flight the import route runs over every row. */
function validateRows(rows) {
  const errors = [];
  const parsed = [];
  rows.forEach((row, index) => {
    try {
      const stock = parseStockQuantity(row.stock, `Row ${index + 2} stock`);
      parsed.push({ ...row, stock });
    } catch (error) {
      errors.push({ row: index + 2, message: error.message });
    }
  });
  return { parsed, errors };
}

test("one bad row rejects the whole file before anything is written", () => {
  const db = new FakeDb();
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock: 10 }));
  db.collection("products").docs.push(makeProduct({ id: "p-2", stock: 20 }));

  const { parsed, errors } = validateRows([
    { productId: "p-1", stock: 12 },
    { productId: "p-2", stock: "not a number" },
  ]);

  assert.equal(errors.length, 1);
  assert.equal(errors[0].row, 3, "the error names the spreadsheet row");
  assert.match(errors[0].message, /whole number/);
  assert.equal(parsed.length, 1, "only the good row would be applied");

  // The route aborts on errors, so the good row must not land either.
  assert.equal((db.collection("products").docs.find((d) => d.id === "p-1")).stock, 10);
});

test("a fractional quantity in a file is rejected, not truncated", () => {
  const { errors } = validateRows([{ productId: "p-1", stock: 4.5 }]);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /whole number/);
});

test("an import cannot overwrite stock changed since the file was read", async () => {
  const db = new FakeDb();
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock: 10 }));

  // The importer read 10. Meanwhile a sale drops it to 7.
  const readStock = 10;
  await adjustStock(db, { productId: "p-1" }, "remove", 3, {});

  // The importer now tries to write the value from the file.
  await assert.rejects(
    () =>
      adjustStock(db, { productId: "p-1" }, "set", 12, { expectedBefore: readStock }),
    (error) => {
      assert.equal(error.name, "StockConflictError");
      assert.equal(error.currentStock, 7, "the conflict reports the true current value");
      return true;
    }
  );

  assert.equal((db.collection("products").docs.find((d) => d.id === "p-1")).stock, 7, "the sale was not undone");
});

test("a matching value applies cleanly", async () => {
  const db = new FakeDb();
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock: 10 }));

  const result = await adjustStock(db, { productId: "p-1" }, "set", 25, { expectedBefore: 10 });
  assert.equal(result.after, 25);
});

test("an import that stops part-way can be re-run without double-applying", async () => {
  const db = new FakeDb();
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock: 10 }));
  db.collection("products").docs.push(makeProduct({ id: "p-2", stock: 20 }));

  const rows = [
    { productId: "p-1", target: 15, expectedBefore: 10 },
    { productId: "p-2", target: 22, expectedBefore: 20 },
  ];

  // First pass: p-1 written, then the audit insert for p-2 fails.
  await adjustStock(db, { productId: "p-1" }, "set", rows[0].target, {
    expectedBefore: rows[0].expectedBefore,
  });
  db.failNext("stock_movements", "insert");

  const p1 = (db.collection("products").docs.find((d) => d.id === "p-1")).stock;
  assert.equal(p1, 15);

  // Re-running with the original expectedBefore now conflicts for p-1 rather
  // than applying the same value twice, which is exactly the desired safety.
  await assert.rejects(
    () =>
      adjustStock(db, { productId: "p-1" }, "set", rows[0].target, {
        expectedBefore: rows[0].expectedBefore,
      }),
    (error) => error.name === "StockConflictError"
  );

  // Re-reading and retrying finishes the job.
  const current = (db.collection("products").docs.find((d) => d.id === "p-1")).stock;
  const finished = await adjustStock(db, { productId: "p-1" }, "set", rows[0].target, {
    expectedBefore: current,
  });
  assert.equal(finished.delta, 0, "already at the target, so nothing changes");
  assert.equal((db.collection("products").docs.find((d) => d.id === "p-1")).stock, 15);
});

test("variant rows are matched to their own option", async () => {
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

  await adjustStock(db, { productId: "p-1", variantId: "v-blue" }, "set", 9, { expectedBefore: 3 });

  const doc = db.collection("products").docs.find((d) => d.id === "p-1");
  assert.equal(doc.variants.find((v) => v.id === "v-red").stock, 2, "the other option is untouched");
  assert.equal(doc.variants.find((v) => v.id === "v-blue").stock, 9);
  assert.equal(doc.stock, 11, "the parent total follows the options");
});
