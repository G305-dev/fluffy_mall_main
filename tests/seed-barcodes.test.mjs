import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { existingBarcodes, newBarcode, claimBarcode } from "@/lib/product-barcodes";

/*
 * The seed must give every sellable unit a barcode using the SAME generator
 * the admin screen uses. These tests pin the rules; they run against the real
 * checked-in catalogue so a regression is caught here rather than on a label.
 */

const catalogue = () =>
  JSON.parse(readFileSync(path.join(process.cwd(), "data", "products.json"), "utf8"));

test("the checked-in catalogue really has no barcodes", () => {
  const products = catalogue();
  assert.ok(products.length > 0, "the seed file has products");
  assert.equal(existingBarcodes(products).size, 0, "this is the gap being fixed");
});

test("seeding would generate a unique code for every product and option", () => {
  const products = catalogue();
  const used = existingBarcodes(products);
  let generated = 0;

  for (const product of products) {
    if (!product.barcode) {
      product.barcode = newBarcode(used);
      generated += 1;
    }
    for (const variant of product.variants || []) {
      if (!variant.barcode) {
        variant.barcode = newBarcode(used);
        generated += 1;
      }
    }
  }

  const units = products.reduce(
    (total, product) => total + 1 + (product.variants || []).length,
    0
  );
  const codes = products.flatMap((product) => [
    product.barcode,
    ...(product.variants || []).map((variant) => variant.barcode),
  ]);

  assert.equal(generated, units, "one code per sellable unit");
  assert.equal(codes.length, units);
  assert.equal(new Set(codes).size, units, "every code is unique");
  assert.ok(codes.every((code) => /^FM[0-9A-F]{20}$/.test(code)), "matches the admin format");
});

test("existing barcodes are kept, never replaced", () => {
  const products = [
    { id: "p-1", name: "A", barcode: "EXISTING-1", variants: [] },
    { id: "p-2", name: "B", variants: [{ id: "v-1", barcode: "EXISTING-2" }, { id: "v-2" }] },
  ];
  const used = existingBarcodes(products);

  assert.equal(used.has("EXISTING-1"), true);
  assert.equal(used.has("EXISTING-2"), true);

  const generated = newBarcode(used);
  assert.notEqual(generated, "EXISTING-1");
  assert.notEqual(generated, "EXISTING-2");
});

test("a generated code never collides with one already in use", () => {
  const used = new Set();
  const seen = new Set();
  for (let i = 0; i < 500; i += 1) {
    const code = newBarcode(used);
    assert.equal(seen.has(code), false, "no duplicate across 500 generations");
    seen.add(code);
  }
});

test("claiming a duplicate barcode is refused", () => {
  const used = new Set(["TAKEN"]);
  assert.throws(() => claimBarcode("TAKEN", used));
  assert.equal(claimBarcode("FREE", used), "FREE");
});

test("the seed script uses the shared generator rather than its own", () => {
  const source = readFileSync(path.join(process.cwd(), "scripts", "seed.mjs"), "utf8");
  assert.match(source, /from "\.\.\/lib\/product-barcodes\.ts"/, "imports the app's helpers");
  assert.match(source, /newBarcode\(/, "calls the shared generator");
  assert.doesNotMatch(
    source,
    /randomBytes|Math\.random\(\).*barcode/i,
    "no second barcode implementation"
  );
});

/*
 * The seed only tells us what a fresh install looks like. It says nothing
 * about what is already in the live database.
 */
test("checked-in seed data cannot be read as the live catalogue", () => {
  const products = catalogue();
  assert.ok(Array.isArray(products));
  // There is no timestamp or version marker tying these rows to the database,
  // so any claim that seed == live would be unfounded.
  assert.equal(
    products.every((product) => product.syncedAt === undefined),
    true,
    "seed rows carry no live-sync marker"
  );
});
