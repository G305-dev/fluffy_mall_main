import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeBusinessDashboard,
  dayKey,
  inWindow,
  isSale,
  resolveWindow,
  saleTimestamp,
} from "../lib/admin-business-dashboard.ts";
import {
  adminAccessForRole,
  BUILT_IN_STAFF_ROLES,
  isAdminRole,
} from "../lib/admin-staff.ts";
import { stockLevel, thresholdOf, toInventoryItems } from "../lib/admin-inventory.ts";

/*
 * Business dashboard: authorisation and arithmetic.
 *
 * These are the two things that must not be wrong. A wrong number on a money
 * screen is worse than a missing one, and a role check that leaks is worse than
 * both. Both are tested as pure functions, so the assertions are about the rule
 * itself rather than about a database being reachable.
 *
 * The dashboard is protected by the project's **existing Admin role**. No new
 * role is introduced, so there is deliberately no "super admin" case here.
 */

/* ------------------------------------------------------------------ *
 * 1. The existing Admin role protects the dashboard
 * ------------------------------------------------------------------ */

test("the role list is unchanged: no new role was added", () => {
  const keys = BUILT_IN_STAFF_ROLES.map((role) => role.key);
  assert.deepEqual(
    keys,
    ["admin", "manager", "accountant", "cfo", "sales_representative"],
    "the built-in roles are exactly what the project already had"
  );
  assert.equal(
    keys.some((key) => /super/i.test(key)),
    false,
    "no Super Admin role exists"
  );
});

test("only the Admin role passes the dashboard check", () => {
  assert.equal(isAdminRole("admin"), true);

  /*
   * Every other role the shop actually has, plus near-misses that a sloppy
   * `includes("admin")` implementation would have let through.
   */
  for (const role of [
    "manager",
    "accountant",
    "cfo",
    "sales_representative",
    "cashier",
    "custom-inventory-lead",
    "administrator",
    "not_admin",
    "admin_2",
    "Admin",
    "ADMIN",
    "super_admin",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isAdminRole(role), false, `${String(role)} must not pass`);
  }
});

test("Admin maps to full access, and the other roles keep theirs", () => {
  assert.equal(adminAccessForRole("admin"), "admin");
  assert.equal(adminAccessForRole("manager"), "manager");
  assert.equal(adminAccessForRole("accountant"), "manager");
  assert.equal(adminAccessForRole("cfo"), "manager");
  assert.equal(adminAccessForRole("sales_representative"), "sales_representative");
});

test("the dashboard check cannot be satisfied by the broader access level alone", () => {
  /*
   * The regression this guards: someone "simplifying" the gate to compare the
   * access level instead of the role. A Manager still has `manager` access, but
   * an implementation that accepted any "admin"-ish value would leak.
   */
  assert.equal(adminAccessForRole("manager"), "manager");
  assert.equal(isAdminRole("manager"), false);
  assert.equal(isAdminRole(adminAccessForRole("manager")), false);
});

/* ------------------------------------------------------------------ *
 * 2. The definitions reused from the reports page
 * ------------------------------------------------------------------ */

function order(overrides = {}) {
  return {
    id: "o-1",
    createdAt: "2026-03-10T10:00:00.000Z",
    updatedAt: "2026-03-10T10:00:00.000Z",
    status: "delivered",
    subtotal: 10000,
    deliveryFee: 0,
    pickupDiscount: 0,
    total: 10000,
    items: [{ productId: "p-1", name: "Kettle", unitPrice: 5000, qty: 2 }],
    payment: { method: "paystack", status: "paid", amount: 10000, paidAt: "2026-03-11T09:00:00.000Z" },
    ...overrides,
  };
}

test("a sale is a paid order that was not cancelled or refunded", () => {
  assert.equal(isSale(order()), true);
  assert.equal(isSale(order({ payment: { status: "paid" }, status: "cancelled" })), false);
  assert.equal(isSale(order({ payment: { status: "paid" }, status: "refunded" })), false);
  assert.equal(isSale(order({ payment: { status: "pending" } })), false);
  assert.equal(isSale(order({ payment: { status: "failed" } })), false);
});

test("a sale is dated by when it was paid, not when it was placed", () => {
  assert.equal(saleTimestamp(order()), "2026-03-11T09:00:00.000Z");
  /* An unpaid order has no paidAt; fall back to creation rather than crash. */
  assert.equal(
    saleTimestamp(order({ payment: { status: "pending" }, createdAt: "2026-01-02T00:00:00.000Z" })),
    "2026-01-02T00:00:00.000Z"
  );
});

/* ------------------------------------------------------------------ *
 * 3. Date windows
 * ------------------------------------------------------------------ */

test("period windows are inclusive and anchored to Lagos days", () => {
  const window = resolveWindow({ period: "7" }, "2026-04-20");
  assert.deepEqual(window, { start: "2026-04-14", end: "2026-04-20", all: false });
  assert.equal(window.all, false);

  /*
   * Lagos is UTC+1, so the last instant of 20 April there is 22:59:59 UTC.
   * Using 23:59 UTC would actually be 00:59 on the 21st and must fall outside —
   * that is asserted separately below, because mixing the two up is exactly the
   * off-by-one-day bug this window logic exists to avoid.
   */
  assert.equal(inWindow("2026-04-14T00:00:00.000Z", window), true, "first day included");
  assert.equal(inWindow("2026-04-20T22:59:00.000Z", window), true, "last Lagos minute included");
  assert.equal(inWindow("2026-04-20T23:30:00.000Z", window), false, "already the 21st in Lagos");
  assert.equal(inWindow("2026-04-13T22:00:00.000Z", window), false, "day before excluded");
});

test("an impossible custom range is reported, not silently reordered", () => {
  const window = resolveWindow({ period: "custom", from: "2026-05-01", to: "2026-04-01" }, "2026-05-10");
  assert.equal(window.invalid, true);
  assert.equal(window.all, false);
});

test("'all time' disables filtering rather than defaulting to a month", () => {
  const window = resolveWindow({ period: "all" }, "2026-04-20");
  assert.equal(window.all, true);
  assert.equal(inWindow("2019-01-01T00:00:00.000Z", window), true);
});

test("an unknown period falls back to 30 days", () => {
  const window = resolveWindow({ period: "banana" }, "2026-04-20");
  assert.equal(window.start, "2026-03-22");
  assert.equal(window.end, "2026-04-20");
});

test("dayKey uses the Lagos calendar day", () => {
  /*
   * 23:30 UTC on 20 April is 00:30 on 21 April in Lagos (UTC+1). A dashboard
   * that bucketed by UTC would file this sale on the wrong day.
   */
  assert.equal(dayKey("2026-04-20T23:30:00.000Z"), "2026-04-21");
  assert.equal(dayKey("2026-04-20T10:00:00.000Z"), "2026-04-20");
  assert.equal(dayKey("not-a-date"), "");
});

/* ------------------------------------------------------------------ *
 * 4. Sales and cash arithmetic
 * ------------------------------------------------------------------ */

function product(overrides = {}) {
  return {
    id: "p-1",
    slug: "kettle",
    name: "Kettle",
    category: "electric-kettle",
    price: 5000,
    stock: 10,
    images: [],
    short: "",
    description: "",
    variants: [],
    ...overrides,
  };
}

const window30 = { start: "2026-03-22", end: "2026-04-20", all: false };

test("total sales and count include only paid, non-refunded orders in the window", () => {
  const orders = [
    order({ id: "a", total: 10000, payment: { status: "paid", paidAt: "2026-04-01T10:00:00.000Z" } }),
    order({ id: "b", total: 5000, payment: { status: "paid", paidAt: "2026-04-02T10:00:00.000Z" } }),
    /* Refunded — not a sale. */
    order({ id: "c", total: 7000, status: "refunded", payment: { status: "paid", paidAt: "2026-04-03T10:00:00.000Z" } }),
    /* Unpaid. */
    order({ id: "d", total: 9000, payment: { status: "pending" } }),
    /* Paid, but outside the window. */
    order({ id: "e", total: 11000, payment: { status: "paid", paidAt: "2026-01-05T10:00:00.000Z" } }),
  ];

  const result = computeBusinessDashboard({
    orders,
    products: [product()],
    costs: { "p-1": 3000 },
    window: window30,
  });

  assert.equal(result.sales.state, "ok");
  assert.equal(result.sales.value.total, 15000, "only the two in-window sales");
  assert.equal(result.sales.value.count, 2);
});

test("cost of goods sold uses the recorded product cost of the units sold", () => {
  const orders = [
    order({ id: "a", total: 10000, items: [{ productId: "p-1", name: "Kettle", unitPrice: 5000, qty: 2 }], payment: { status: "paid", paidAt: "2026-04-01T10:00:00.000Z" } }),
  ];

  const result = computeBusinessDashboard({
    orders,
    products: [product()],
    costs: { "p-1": 3000 },
    window: window30,
  });

  assert.equal(result.costOfGoods.state, "ok");
  assert.deepEqual(result.costOfGoods.value, {
    costOfGoodsSold: 6000, // 2 units × 3,000
    salesLessCost: 4000, // 10,000 - 6,000
  });
});

test("cost of goods is unavailable, never zero, when no sold item has a recorded cost", () => {
  const orders = [
    order({ id: "a", total: 10000, items: [{ productId: "p-unknown", name: "Thing", unitPrice: 10000, qty: 1 }], payment: { status: "paid", paidAt: "2026-04-01T10:00:00.000Z" } }),
  ];

  const result = computeBusinessDashboard({
    orders,
    products: [product()],
    costs: {}, // nothing recorded
    window: window30,
  });

  assert.equal(result.costOfGoods.state, "unavailable");
  assert.match(result.costOfGoods.reason, /purchase cost/i);
});

test("true cash flow is always unavailable, because nothing records money leaving", () => {
  /*
   * Even with costs recorded, a product cost is not a supplier payment and the
   * database has no purchase or expense records. Calling cost of goods "cash
   * outflow" would be a false statement about money, so cash flow is reported
   * as unavailable regardless of how much cost data exists.
   */
  const orders = [
    order({ id: "a", total: 10000, items: [{ productId: "p-1", name: "Kettle", unitPrice: 5000, qty: 2 }], payment: { status: "paid", paidAt: "2026-04-01T10:00:00.000Z" } }),
  ];

  const withCosts = computeBusinessDashboard({
    orders,
    products: [product()],
    costs: { "p-1": 3000 },
    window: window30,
  });
  assert.equal(withCosts.cashFlow.state, "unavailable");
  assert.match(withCosts.cashFlow.reason, /supplier|purchase|expense/i);

  const withoutCosts = computeBusinessDashboard({
    orders,
    products: [product()],
    costs: {},
    window: window30,
  });
  assert.equal(withoutCosts.cashFlow.state, "unavailable");
});

test("a period with no sales reports zero, not unavailable", () => {
  /*
   * Zero is a real, knowable figure here: there were no sales. It is not the
   * same as "we cannot tell", and the two must not be conflated.
   */
  const result = computeBusinessDashboard({
    orders: [order({ payment: { status: "paid", paidAt: "2020-01-01T00:00:00.000Z" } })],
    products: [product()],
    costs: {},
    window: window30,
  });

  assert.equal(result.sales.state, "ok");
  assert.equal(result.sales.value.count, 0);
  assert.equal(result.sales.value.total, 0);
  assert.equal(result.costOfGoods.state, "ok");
  assert.deepEqual(result.costOfGoods.value, { costOfGoodsSold: 0, salesLessCost: 0 });
});

test("partial cost coverage is disclosed rather than hidden", () => {
  const orders = [
    order({
      id: "a",
      total: 15000,
      items: [
        { productId: "p-1", name: "Kettle", unitPrice: 5000, qty: 1 },
        { productId: "p-2", name: "Unknown", unitPrice: 10000, qty: 1 },
      ],
      payment: { status: "paid", paidAt: "2026-04-01T10:00:00.000Z" },
    }),
  ];

  const result = computeBusinessDashboard({
    orders,
    products: [product(), product({ id: "p-2", name: "Unknown" })],
    costs: { "p-1": 3000 }, // p-2 has none
    window: window30,
  });

  assert.equal(result.costOfGoods.state, "ok");
  assert.equal(result.costOfGoods.value.costOfGoodsSold, 3000, "only the known cost");
  assert.ok(
    result.notes.some((note) => /no recorded purchase cost/i.test(note)),
    "the missing unit is disclosed in the notes"
  );
});

test("the fact that costs have no history is disclosed", () => {
  /*
   * `product_costs` stores one current figure per product. A sale from last
   * year is therefore valued at today's cost. That is a real limitation and it
   * is stated on the page rather than left for the owner to discover.
   */
  const orders = [
    order({ id: "a", total: 10000, items: [{ productId: "p-1", name: "Kettle", unitPrice: 5000, qty: 2 }], payment: { status: "paid", paidAt: "2026-04-01T10:00:00.000Z" } }),
  ];

  const result = computeBusinessDashboard({
    orders,
    products: [product()],
    costs: { "p-1": 3000 },
    window: window30,
  });

  assert.ok(
    result.notes.some((note) => /no history|today's recorded cost/i.test(note)),
    "the missing cost snapshot from the sale date is explained"
  );
});

test("no metric is labelled as cash flow or profit in the returned data", () => {
  /*
   * A structural guard: the shape of the dashboard must not tempt a future
   * caller into printing "Net cash flow" over a cost-of-goods figure.
   */
  const result = computeBusinessDashboard({
    orders: [],
    products: [product()],
    costs: {},
    window: window30,
  });

  assert.ok("costOfGoods" in result, "the cost figure is named for what it is");
  assert.ok("cashFlow" in result, "and true cash flow is its own, separate field");
  assert.equal(
    JSON.stringify(result.costOfGoods).includes("cashFlow"),
    false,
    "the cost figure does not masquerade as cash flow"
  );
});

/* ------------------------------------------------------------------ *
 * 5. Metrics that genuinely cannot be computed
 * ------------------------------------------------------------------ */

test("purchases, expenses and net income are unavailable with a specific reason", () => {
  const result = computeBusinessDashboard({
    orders: [order({ payment: { status: "paid", paidAt: "2026-04-01T10:00:00.000Z" } })],
    products: [product()],
    costs: { "p-1": 3000 },
    window: window30,
  });

  for (const [label, metric] of [
    ["purchases", result.purchases],
    ["expenses", result.expenses],
    ["netIncome", result.netIncome],
  ]) {
    assert.equal(metric.state, "unavailable", `${label} must not be faked`);
    assert.ok(metric.reason.length > 30, `${label} explains what is missing`);
  }

  assert.match(result.purchases.reason, /purchases|supplier/i);
  assert.match(result.expenses.reason, /expense|accounting/i);
  assert.match(result.netIncome.reason, /expense/i);
});

test("expiring-soon is unavailable because no expiry date is stored", () => {
  const result = computeBusinessDashboard({
    orders: [],
    products: [product()],
    costs: {},
    window: window30,
  });

  assert.equal(result.attention.expiring.state, "unavailable");
  assert.match(result.attention.expiring.reason, /expiry|expire/i);
});

/* ------------------------------------------------------------------ *
 * 6. Inventory
 * ------------------------------------------------------------------ */

test("stock balance counts variants as separate sellable options", () => {
  const products = [
    product({ id: "p-1", stock: 3 }), // standard
    product({
      id: "p-2",
      stock: 999, // parent figure is replaced by the variant total
      variants: [
        { id: "v-1", name: "Small", stock: 5, price: 1000 },
        { id: "v-2", name: "Large", stock: 7, price: 2000 },
      ],
    }),
  ];

  const items = toInventoryItems(products);
  assert.equal(items.length, 3, "one standard product plus two options");
  assert.equal(
    items.reduce((sum, item) => sum + item.stock, 0),
    15,
    "3 + 5 + 7"
  );

  const result = computeBusinessDashboard({
    orders: [],
    products,
    costs: {},
    window: window30,
  });
  assert.equal(result.inventory.stockUnits, 15);
  assert.equal(result.inventory.options, 3);
});

test("inventory value is stock units times recorded cost, excluding negative stock", () => {
  const products = [
    product({ id: "p-1", stock: 10 }),
    product({ id: "p-2", stock: -2 }), // data-entry state, not an asset
  ];

  const result = computeBusinessDashboard({
    orders: [],
    products,
    costs: { "p-1": 1000, "p-2": 500 },
    window: window30,
  });

  assert.equal(result.inventory.value.state, "ok");
  assert.equal(result.inventory.value.value, 10000, "10 × 1,000; the negative row adds nothing");
});

test("inventory value is unavailable when no product has a cost", () => {
  const result = computeBusinessDashboard({
    orders: [],
    products: [product({ id: "p-1" })],
    costs: {},
    window: window30,
  });

  assert.equal(result.inventory.value.state, "unavailable");
  assert.match(result.inventory.value.reason, /cost/i);
});

test("out-of-stock and low-stock use the item's own alert level", () => {
  const products = [
    product({ id: "p-out", stock: 0 }),
    product({ id: "p-low", stock: 4, lowStockThreshold: 5 }),
    product({ id: "p-healthy", stock: 50 }),
    /* A variant with its own threshold must be judged on its own level. */
    product({
      id: "p-var",
      stock: 0,
      variants: [{ id: "v-1", name: "Only", stock: 2, price: 100, lowStockThreshold: 3 }],
    }),
  ];

  const result = computeBusinessDashboard({
    orders: [],
    products,
    costs: {},
    window: window30,
  });

  assert.equal(result.attention.out, 1, "one option at zero");
  assert.equal(result.attention.low, 2, "the product at 4/5 and the variant at 2/3");

  /* Cross-check against the shop's own helpers so the rules cannot drift. */
  assert.equal(stockLevel(0, thresholdOf(products[0], undefined)), "out");
  assert.equal(stockLevel(4, thresholdOf(products[1], undefined)), "low");
});

test("stock figures ignore the date window by design and the page says so", () => {
  const result = computeBusinessDashboard({
    orders: [],
    products: [product({ stock: 10 })],
    costs: { "p-1": 100 },
    window: { start: "2026-01-01", end: "2026-01-02", all: false },
  });

  assert.equal(result.inventory.stockUnits, 10, "a balance is a balance, whatever the period");
  assert.ok(
    result.notes.some((note) => /balance as of now/i.test(note)),
    "the limitation is stated in words"
  );
});

/* ------------------------------------------------------------------ *
 * 7. Empty database
 * ------------------------------------------------------------------ */

test("a brand-new shop gets honest zeros and honest gaps, not a crash", () => {
  const result = computeBusinessDashboard({
    orders: [],
    products: [],
    costs: {},
    window: window30,
  });

  assert.equal(result.sales.state, "ok");
  assert.equal(result.sales.value.count, 0);
  assert.equal(result.inventory.stockUnits, 0);
  assert.equal(result.inventory.options, 0);
  assert.equal(result.inventory.value.state, "ok");
  assert.equal(result.inventory.value.value, 0);
  assert.equal(result.attention.out, 0);
  assert.equal(result.attention.low, 0);
  /* The unknowable ones stay unknowable even with no data. */
  assert.equal(result.purchases.state, "unavailable");
  assert.equal(result.netIncome.state, "unavailable");
});

test("an invalid date range suppresses period figures rather than guessing", () => {
  const result = computeBusinessDashboard({
    orders: [order({ payment: { status: "paid", paidAt: "2026-04-01T10:00:00.000Z" } })],
    products: [product()],
    costs: { "p-1": 1000 },
    window: { start: "2026-05-01", end: "2026-04-01", all: false, invalid: true },
  });

  assert.equal(result.sales.value.count, 0, "nothing is attributed to a broken range");
  assert.ok(result.notes.some((note) => /starts after it ends/i.test(note)));
});
