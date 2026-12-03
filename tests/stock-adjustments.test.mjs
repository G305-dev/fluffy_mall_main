import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FakeDb, makeProduct } from "./support/fake-mongo.mjs";
import { adjustStock } from "@/lib/inventory/atomic-stock";
import {
  listMovements,
  recordMovement,
  movementsCollection,
} from "@/lib/stock-movements";
import { parseStockQuantity } from "@/lib/stock-validation";

/*
 * tsx compiles each module separately, so a class imported here is not the
 * same object as the one thrown inside lib/. The existing suite compares
 * `error.name` for exactly this reason; these tests do the same.
 */
const isValidationError = (error) => error.name === "StockValidationError";
const isConflictError = (error) => error.name === "StockConflictError";

/*
 * Stock adjustments, round 9.
 *
 * Two separate claims are tested here, and they are deliberately kept apart:
 *
 *   A. The screen cannot become a second stock ledger. Every change still goes
 *      through adjustStock's compare-and-set and writes one movement record.
 *      These tests run against the real code with the FakeDb harness.
 *
 *   B. Only an Admin may create an adjustment. A route handler cannot be
 *      imported without a Next.js request context, so that claim is checked by
 *      reading the route source. It is labelled as a source assertion rather
 *      than dressed up as an executed request.
 */

function seed(db, overrides = {}) {
  db.collection("products").docs.push(makeProduct({ id: "p-1", stock: 10, ...overrides }));
}

/* ---------------------------------------------------------------- *
 * A. The stock path is the existing one
 * ---------------------------------------------------------------- */

test("an add adjustment moves stock and reports before and after", async () => {
  const db = new FakeDb();
  seed(db);

  const result = await adjustStock(db, { productId: "p-1" }, "add", 5);

  assert.deepEqual(
    { before: result.before, after: result.after, delta: result.delta },
    { before: 10, after: 15, delta: 5 }
  );
  const product = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(product.stock, 15);
});

test("a remove adjustment cannot take stock below zero", async () => {
  const db = new FakeDb();
  seed(db, { stock: 3 });

  await assert.rejects(
    () => adjustStock(db, { productId: "p-1" }, "remove", 5),
    (error) => isValidationError(error) && /only 3 in stock/.test(error.message)
  );
  const product = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(product.stock, 3, "nothing was moved");
});

test("a set adjustment writes the counted quantity", async () => {
  const db = new FakeDb();
  seed(db, { stock: 40 });

  const result = await adjustStock(db, { productId: "p-1" }, "set", 7);

  assert.equal(result.before, 40);
  assert.equal(result.after, 7);
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 7);
});

test("a stale expected quantity is refused instead of overwriting a sale", async () => {
  const db = new FakeDb();
  seed(db, { stock: 4 });

  /*
   * The form was opened when 10 were on the shelf; a sale has since taken six.
   * Saving must fail loudly, not silently restore the old figure.
   */
  await assert.rejects(
    () => adjustStock(db, { productId: "p-1" }, "set", 10, { expectedBefore: 10 }),
    (error) => isConflictError(error) && /Stock changed while this form was open/.test(error.message)
  );
  const product = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(product.stock, 4, "the sale was not undone");
});

test("a variant adjustment leaves its sibling options alone", async () => {
  const db = new FakeDb();
  seed(db, {
    variants: [
      { id: "v-red", name: "Red", price: 20000, stock: 5 },
      { id: "v-blue", name: "Blue", price: 20000, stock: 8 },
    ],
  });

  await adjustStock(db, { productId: "p-1", variantId: "v-red" }, "set", 2);

  const product = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(product.variants[0].stock, 2, "the counted option changed");
  assert.equal(product.variants[1].stock, 8, "the other option did not");
});

test("the adjustment and its ledger record are written together", async () => {
  const db = new FakeDb();
  seed(db, { stock: 10 });

  /*
   * This is the shape the route uses: one movement describing the change, saved
   * by adjustStock itself rather than by a second write afterwards.
   */
  await adjustStock(db, { productId: "p-1" }, "remove", 4, {
    movement: ({ before, after, delta }) => ({
      productId: "p-1",
      before,
      after,
      delta,
      reason: "Damaged in transit",
      source: "adjustment",
      actor: "admin@fluffy.mall",
      /*
       * adjustStock requires a claim key on any movement it stores, because the
       * write must be idempotent if the same change is retried.
       */
      claimKey: "adjust:test-1:p-1:default",
    }),
  });

  const movements = await movementsCollection(db).find({}).toArray();
  assert.equal(movements.length, 1, "exactly one ledger entry");
  const entry = movements[0];
  assert.equal(entry.before, 10);
  assert.equal(entry.after, 6);
  assert.equal(entry.delta, -4);
  assert.equal(entry.actor, "admin@fluffy.mall");
  assert.equal(entry.source, "adjustment");
  assert.equal(entry.reason, "Damaged in transit");
});

test("a movement that exists but a stock change that fails leaves no entry", async () => {
  const db = new FakeDb();
  seed(db, { stock: 2 });

  await assert.rejects(
    () =>
      adjustStock(db, { productId: "p-1" }, "remove", 9, {
        movement: ({ before, after, delta }) => ({
          productId: "p-1",
          before,
          after,
          delta,
          reason: "Count correction",
          source: "adjustment",
          claimKey: "adjust:test-2:p-1:default",
        }),
      }),
    isValidationError
  );

  assert.equal(await movementsCollection(db).countDocuments({}), 0, "no orphaned ledger entry");
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 2);
});

test("quantities must be non-negative whole numbers", () => {
  assert.equal(parseStockQuantity(7), 7);
  /* A numeric string is accepted in its plain form, and rejected as anything else. */
  assert.equal(parseStockQuantity("7"), 7);
  for (const bad of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "1.5", "1e3", "-3", "7px", ""]) {
    assert.throws(
      () => parseStockQuantity(bad),
      isValidationError,
      `${String(bad)} should be refused`
    );
  }
});

test("adjustment history only returns adjustments, newest first", async () => {
  const db = new FakeDb();

  await recordMovement(db, {
    productId: "p-1",
    before: 10,
    after: 12,
    delta: 2,
    reason: "Recount",
    source: "adjustment",
    actor: "admin@fluffy.mall",
    createdAt: new Date("2026-01-01T10:00:00Z"),
  });
  await recordMovement(db, {
    productId: "p-1",
    before: 12,
    after: 11,
    delta: -1,
    reason: "POS sale",
    source: "pos_sale",
    createdAt: new Date("2026-01-02T10:00:00Z"),
  });
  await recordMovement(db, {
    productId: "p-1",
    before: 11,
    after: 14,
    delta: 3,
    reason: "Stock count",
    source: "adjustment",
    actor: "admin@fluffy.mall",
    createdAt: new Date("2026-01-03T10:00:00Z"),
  });

  const history = await listMovements(db, { source: "adjustment" });

  assert.equal(history.length, 2, "sales are not adjustments");
  assert.deepEqual(
    history.map((entry) => entry.reason),
    ["Stock count", "Recount"],
    "newest first"
  );
});

/* ---------------------------------------------------------------- *
 * B. Admin only — read from the route source
 * ---------------------------------------------------------------- */

const ADJUST_ROUTE = readFileSync(
  new URL("../app/api/admin/inventory/adjust/route.ts", import.meta.url),
  "utf8"
);
const ADJUST_PAGE = readFileSync(
  new URL("../app/admin/inventory/adjustments/page.tsx", import.meta.url),
  "utf8"
);
const WORKSPACE = readFileSync(
  new URL("../app/admin/inventory/adjustments/AdjustmentWorkspace.tsx", import.meta.url),
  "utf8"
);

test("the adjustment API refuses an anonymous request with 401", () => {
  assert.match(ADJUST_ROUTE, /getAdminSession\(\)/);
  assert.match(ADJUST_ROUTE, /status:\s*401/);
});

test("the adjustment API refuses a signed-in non-Admin with 403", () => {
  assert.match(ADJUST_ROUTE, /isAdminRole\(session\.role\)/, "uses the existing Admin role");
  assert.match(ADJUST_ROUTE, /Only an Admin can adjust stock/);
  assert.match(ADJUST_ROUTE, /status:\s*403/);
});

test("the role is checked before the request body is read", () => {
  const roleAt = ADJUST_ROUTE.indexOf("isAdminRole(");
  const bodyAt = ADJUST_ROUTE.indexOf("req.json()");
  assert.ok(roleAt > 0);
  assert.ok(bodyAt > roleAt, "a stranger cannot even get their payload parsed");
});

test("the route still writes the ledger through the atomic helper", () => {
  /*
   * The movement is handed to adjustStock, which stores the quantity change and
   * the ledger entry in the same write. A separate recordMovement call after the
   * fact would be the second-ledger mistake this round had to avoid.
   */
  assert.match(ADJUST_ROUTE, /adjustStock\(/, "compare-and-set stock");
  assert.match(ADJUST_ROUTE, /movement:\s*\(/, "the ledger entry is handed to the same write");
  assert.match(ADJUST_ROUTE, /source:\s*"adjustment"/, "as an adjustment");
  assert.match(ADJUST_ROUTE, /claimKey:/, "idempotently, so a retry cannot double-record");
  assert.match(ADJUST_ROUTE, /actor:/, "records who did it");
  assert.doesNotMatch(
    ADJUST_ROUTE,
    /await recordMovement\(/,
    "there is no second, separate ledger write"
  );
  assert.doesNotMatch(ADJUST_ROUTE, /\$set:\s*\{\s*stock/, "never overwrites a quantity directly");
});

test("the screen hides the create controls from a non-Admin", () => {
  assert.match(ADJUST_PAGE, /isAdminRole\(session\.role\)/, "the page reads the role");
  assert.match(ADJUST_PAGE, /canAdjust=\{canAdjust\}/, "and passes it down");
  assert.match(WORKSPACE, /if \(!canAdjust\) return null;/, "a non-Admin gets no form at all");
});

test("the screen tells a non-Admin why, rather than showing a broken form", () => {
  assert.match(ADJUST_PAGE, /You can view adjustments but not create them/);
});

test("the history shows the person, and does not invent an account", () => {
  /*
   * There is no chart of accounts in this codebase, so the Account column must
   * be an honest placeholder. A made-up value such as "Inventory shrinkage"
   * would look like real accounting data.
   */
  assert.match(ADJUST_PAGE, /Not tracked/, "the placeholder is explicit");
  assert.match(ADJUST_PAGE, /Created By/, "and the actor is shown separately");
  assert.match(ADJUST_PAGE, /no chart of accounts/i, "the limitation is stated on the page");
});

test("both create flows go through the one endpoint", () => {
  const posts = WORKSPACE.match(/fetch\("\/api\/admin\/inventory\/adjust"/g) || [];
  assert.equal(posts.length, 1, "there is one stock write path in this component");
  assert.doesNotMatch(WORKSPACE, /\/api\/admin\/products/, "it does not edit products directly");
});
