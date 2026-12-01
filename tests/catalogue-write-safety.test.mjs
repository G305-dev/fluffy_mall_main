import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

/*
 * A catalogue-wide write is the classic way to lose a concurrent sale: read
 * every product, change one, write them all back. Any stock a checkout
 * decremented in between is resurrected, and the shop can oversell.
 *
 * These tests pin the handlers to targeted writes.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(root, file), "utf8");

const productsRoute = read("app/api/admin/products/route.ts");
const productDeletion = read("lib/inventory/product-deletion.ts");

test("the product PATCH writes one document, not the catalogue", () => {
  const patchStart = productsRoute.indexOf("export async function PATCH");
  const patchEnd = productsRoute.indexOf("export async function DELETE");
  assert.ok(patchStart > 0 && patchEnd > patchStart, "PATCH should be its own handler");

  const patch = productsRoute.slice(patchStart, patchEnd);
  assert.ok(
    patch.includes("updateOne("),
    "PATCH should use a targeted updateOne"
  );
  assert.ok(
    !patch.includes("await saveProducts("),
    "PATCH must not rebuild the whole catalogue — that undoes concurrent stock decrements"
  );
});

test("the product DELETE delegates to the guarded single-product lifecycle", () => {
  const deleteStart = productsRoute.indexOf("export async function DELETE");
  const deletion = productsRoute.slice(deleteStart);

  assert.ok(
    deletion.includes("deleteProductIfUnused("),
    "DELETE should use the shared claim and reference checks"
  );
  assert.ok(
    !deletion.includes("$nin"),
    "DELETE must not delete every product missing from a stale snapshot"
  );
  assert.ok(
    !deletion.includes("await saveProducts("),
    "DELETE must not rewrite the catalogue"
  );
});

test("the deletion lifecycle blocks live reservations, orders, history, and concurrent stock writes", () => {
  assert.ok(
    productDeletion.includes("COLLECTIONS.RESERVATIONS"),
    "deletion checks for live reservations"
  );
  assert.ok(
    productDeletion.includes("COLLECTIONS.ORDERS") && productDeletion.includes("COLLECTIONS.MOVEMENTS"),
    "deletion preserves order and stock-history references"
  );
  assert.ok(
    productDeletion.includes("revisionFilter(revision)") && productDeletion.includes("notClaimedFilter(now)"),
    "the claim is conditional on an unchanged product revision and no live claim"
  );
  assert.ok(productDeletion.includes("SETTLE_MS"), "in-flight checkout work gets a settle window");
});

test("PATCH only writes fields the caller supplied", () => {
  const patchStart = productsRoute.indexOf("export async function PATCH");
  const patchEnd = productsRoute.indexOf("export async function DELETE");
  const patch = productsRoute.slice(patchStart, patchEnd);

  for (const field of ["short", "description", "deliveryNote", "lowStockThreshold"]) {
    const guarded = new RegExp(`body\\.${field} !== undefined`);
    assert.match(
      patch,
      guarded,
      `${field} should be written only when supplied, so it cannot be cleared by an unrelated save`
    );
  }
});

test("creating a product inserts one document, not the catalogue", () => {
  const postStart = productsRoute.indexOf("export async function POST");
  const post = productsRoute.slice(postStart);

  assert.ok(post.includes("insertOne("), "POST should insert a single document");
  assert.ok(
    !post.includes("await saveProducts("),
    "POST must not rewrite every product — that undoes concurrent sales"
  );
});

test("no handler in the products route rewrites the catalogue wholesale", () => {
  assert.ok(
    !productsRoute.includes("saveProducts("),
    "the products route should never rebuild the catalogue from a snapshot"
  );
});

test("the PATCH reports a vanished product rather than silently succeeding", () => {
  const patchStart = productsRoute.indexOf("export async function PATCH");
  const patchEnd = productsRoute.indexOf("export async function DELETE");
  const patch = productsRoute.slice(patchStart, patchEnd);

  assert.ok(
    patch.includes("matchedCount"),
    "PATCH should check that a document actually matched"
  );
});
