import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import { placeOrder } from "@/lib/orders/checkout";
import { resolveAvailableOrderItems, StockUnavailableError } from "@/lib/product-availability";


/*
 * Add New Order, round 9.
 *
 * Two things have to be true, and they are tested separately:
 *
 *   A. Creating an order takes stock through the existing hold machinery, so the
 *      screen can never be a way to overwrite a quantity or to create a paid
 *      order out of thin air. These run the real placeOrder against FakeDb.
 *
 *   B. Only an Admin may use the endpoint. A route handler needs a Next.js
 *      request context, so that claim is checked by reading the route source,
 *      which is a weaker claim and is labelled as such.
 */

function makeProductWithStock(overrides = {}) {
  return makeProduct({ id: "p-1", name: "Kettle", stock: 5, price: 20000, ...overrides });
}

/** @param {string} orderId @param {Array<object>} items */
function orderBuilder(orderId, items) {
  const now = new Date().toISOString();
  const order = {
    ...makeOrder({
      id: orderId,
      createdAt: now,
      updatedAt: now,
      items,
      subtotal: items.reduce((sum, item) => sum + item.unitPrice * item.qty, 0),
      deliveryFee: 0,
      pickupDiscount: 0,
      total: items.reduce((sum, item) => sum + item.unitPrice * item.qty, 0),
      status: "pending_payment",
      payment: { method: "bank", status: "pending" },
    }),
  };
  return Promise.resolve(order);
}

/* ---------------------------------------------------------------- *
 * A. Stock safety
 * ---------------------------------------------------------------- */

test("creating an order holds the stock it sells", async () => {
  const db = new FakeDb({ replicaSet: true });
  db.collection("products").docs.push(makeProductWithStock({ stock: 5 }));

  const items = resolveAvailableOrderItems(
    [{ productId: "p-1", qty: 2 }],
    await db.collection("products").find({}).toArray()
  );

  const placed = await placeOrder(db, {
    checkoutKey: "admin-key-one",
    email: "admin@fluffy.mall",
    lines: [{ productId: "p-1", qty: 2 }],
    buildOrder: (orderId) => orderBuilder(orderId, items),
  });

  assert.equal(placed.ok, true, "the order is placed");
  const product = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(product.stock, 3, "two units are held, not overwritten");
  assert.equal(
    await db.collection("stock_reservations").countDocuments({}),
    1,
    "the hold exists"
  );
});

test("an order for more than is available is refused and holds nothing", async () => {
  const db = new FakeDb({ replicaSet: true });
  db.collection("products").docs.push(makeProductWithStock({ stock: 2 }));

  /* Pricing finds the shortfall before anything is reserved. */
  assert.throws(
    () =>
      resolveAvailableOrderItems(
        [{ productId: "p-1", qty: 5 }],
        db.collection("products").docs
      ),
    (error) => error instanceof StockUnavailableError && /only 2/i.test(error.message)
  );

  /*
   * buildOrder is documented as running before the hold: it prices the basket
   * and is allowed to run, because a failure there cannot strand stock. What
   * must be true is that the refusal leaves nothing behind.
   */
  const placed = await placeOrder(db, {
    checkoutKey: "admin-key-two",
    email: "admin@fluffy.mall",
    lines: [{ productId: "p-1", qty: 5 }],
    buildOrder: (orderId) =>
      orderBuilder(orderId, resolveAvailableOrderItems([{ productId: "p-1", qty: 2 }], db.collection("products").docs)),
  });

  assert.equal(placed.ok, false, "the reservation refuses");
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 2, "stock unchanged");
  assert.equal(await db.collection("stock_reservations").countDocuments({}), 0, "no hold left behind");

  /*
   * A rolled-back basket does leave an order document behind, and that is
   * deliberate: rollbackAttempt cancels it and fails its payment so it can never
   * stay payable ("if an order was written, it must not stay payable — it has no
   * stock"). What matters is that nothing payable remains.
   */
  const orders = await db.collection("orders").find({}).toArray();
  assert.equal(
    orders.filter((order) => order.status !== "cancelled").length,
    0,
    "no live order exists for a basket that could not be filled"
  );
  for (const order of orders) {
    assert.equal(order.payment?.status, "failed", "and no cancelled order is left payable");
  }
});

test("the same submission twice creates one order, not two", async () => {
  const db = new FakeDb({ replicaSet: true });
  db.collection("products").docs.push(makeProductWithStock({ stock: 5 }));

  let built = 0;
  const items = resolveAvailableOrderItems([{ productId: "p-1", qty: 1 }], db.collection("products").docs);

  const first = await placeOrder(db, {
    checkoutKey: "admin-key-three",
    email: "admin@fluffy.mall",
    lines: [{ productId: "p-1", qty: 1 }],
    buildOrder: (orderId) => {
      built += 1;
      return orderBuilder(orderId, items);
    },
  });
  const second = await placeOrder(db, {
    checkoutKey: "admin-key-three",
    email: "admin@fluffy.mall",
    lines: [{ productId: "p-1", qty: 1 }],
    buildOrder: (orderId) => {
      built += 1;
      return orderBuilder(orderId, items);
    },
  });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true, "the retry replays rather than fails");
  if (first.ok && second.ok) {
    assert.equal(second.order.id, first.order.id, "the same order comes back");
    assert.equal(second.replayed, true, "and is marked as a replay");
  }
  assert.equal(await db.collection("orders").countDocuments({}), 1, "one order");
  assert.equal(built, 1, "the form was built once, so no second discount or price");
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 4, "one unit held");
});

test("a variant order holds the variant, not its siblings", async () => {
  const db = new FakeDb({ replicaSet: true });
  db.collection("products").docs.push(
    makeProductWithStock({
      stock: 13,
      variants: [
        { id: "v-red", name: "Red", price: 20000, stock: 5 },
        { id: "v-blue", name: "Blue", price: 20000, stock: 8 },
      ],
    })
  );

  const items = resolveAvailableOrderItems(
    [{ productId: "p-1", variantId: "v-red", qty: 2 }],
    db.collection("products").docs
  );
  const placed = await placeOrder(db, {
    checkoutKey: "admin-key-variant",
    email: "admin@fluffy.mall",
    lines: [{ productId: "p-1", variantId: "v-red", qty: 2 }],
    buildOrder: (orderId) => orderBuilder(orderId, items),
  });

  assert.equal(placed.ok, true);
  const product = await db.collection("products").findOne({ id: "p-1" });
  assert.equal(product.variants[0].stock, 3, "the chosen option is held");
  assert.equal(product.variants[1].stock, 8, "the other option is untouched");
});

test("prices come from the catalogue, not from the submitted payload", () => {
  /*
   * The route never reads a price from the body. Pricing is resolveAvailableOrderItems
   * over the stored catalogue, which is why a tampered request cannot set its own total.
   */
  const items = resolveAvailableOrderItems(
    [{ productId: "p-1", qty: 2 }],
    [makeProductWithStock({ price: 20000 })]
  );
  assert.equal(items[0].unitPrice, 20000);
  assert.equal(items[0].qty, 2);
});

/* ---------------------------------------------------------------- *
 * B. Admin only — read from the route source
 * ---------------------------------------------------------------- */

const CREATE_ROUTE = readFileSync(
  new URL("../app/api/admin/orders/create/route.ts", import.meta.url),
  "utf8"
);
const ORDERS_DASHBOARD = readFileSync(
  new URL("../app/admin/orders/OrdersDashboard.tsx", import.meta.url),
  "utf8"
);
const ORDERS_PAGE = readFileSync(
  new URL("../app/admin/orders/page.tsx", import.meta.url),
  "utf8"
);
const ADD_FORM = readFileSync(
  new URL("../app/admin/orders/AddOrderButton.tsx", import.meta.url),
  "utf8"
);

test("the create endpoint refuses an anonymous request with 401", () => {
  assert.match(CREATE_ROUTE, /getAdminSession\(\)/);
  assert.match(CREATE_ROUTE, /status:\s*401/);
});

test("the create endpoint refuses a signed-in non-Admin with 403", () => {
  assert.match(CREATE_ROUTE, /isAdminRole\(session\.role\)/);
  assert.match(CREATE_ROUTE, /Only an Admin can create an order/);
  assert.match(CREATE_ROUTE, /status:\s*403/);
});

test("the role is checked before the request body is read", () => {
  const roleAt = CREATE_ROUTE.indexOf("isAdminRole(");
  const bodyAt = CREATE_ROUTE.indexOf("req.json()");
  assert.ok(roleAt > 0);
  assert.ok(bodyAt > roleAt);
});

test("the endpoint reserves stock through placeOrder, never by writing a quantity", () => {
  assert.match(CREATE_ROUTE, /placeOrder\(/, "reuses the checkout primitive");
  assert.doesNotMatch(CREATE_ROUTE, /\$\$set|\$inc|updateOne\(/, "does not touch products directly");
  assert.doesNotMatch(CREATE_ROUTE, /collection\([^)]*PRODUCTS/, "never writes the products collection");
});

test("the endpoint cannot create a paid order", () => {
  assert.match(CREATE_ROUTE, /status:\s*"pending_payment"/, "orders start unpaid");
  assert.match(CREATE_ROUTE, /status:\s*"pending"/, "with a pending payment");
  assert.doesNotMatch(CREATE_ROUTE, /status:\s*"paid"/, "and never marks itself paid");
});

test("Admin-entered orders have their own source, separate from POS sales", () => {
  const route = readFileSync(new URL("../app/api/admin/orders/create/route.ts", import.meta.url), "utf8");
  assert.match(route, /channel:\s*["']admin["']/);
  assert.doesNotMatch(route, /channel:\s*["']pos["']/);
});

test("the endpoint is idempotent per submission", () => {
  assert.match(CREATE_ROUTE, /idempotency-key/i, "reads the submission key");
  assert.match(CREATE_ROUTE, /checkoutKey:/, "and passes it to the reservation");
  assert.match(CREATE_ROUTE, /replayed/, "reporting a replay rather than pretending it is new");
});

test("the button itself is hidden from a non-Admin", () => {
  assert.match(ORDERS_PAGE, /isAdminRole\(session\.role\)/, "the page reads the role");
  assert.match(ORDERS_DASHBOARD, /<AddOrderButton items=\{sellable\} canCreate=\{isAdmin(?: && isOnline)?\}/);
  assert.match(ADD_FORM, /if \(!canCreate\) return null;/, "and renders nothing at all");
});

test("the form collects a phone and validates it before sending", () => {
  assert.match(ADD_FORM, /validateCustomerPhone\(phone\)/);
  assert.match(ADD_FORM, /phone: phoneCheck\.phone/, "sends the normalised number");
});

test("the form keeps one submission key so a double click cannot duplicate", () => {
  assert.match(ADD_FORM, /"Idempotency-Key": requestKey/);
  assert.match(ADD_FORM, /useState\(\(\) => crypto\.randomUUID\(\)\)/, "one key per opened form");
});
