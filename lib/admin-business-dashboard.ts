/*
 * Business dashboard figures.
 *
 * The rule this module follows: a number is shown only when the database
 * actually contains the data to compute it, using a rule that already exists in
 * this codebase. Where it cannot, the metric is returned as `unavailable` with
 * the reason, and the UI says so. Nothing is estimated, extrapolated or
 * back-filled from a current balance.
 *
 * Two definitions are borrowed rather than invented, because the reports page
 * already uses them and two screens disagreeing about "a sale" would be worse
 * than one screen being conservative:
 *
 *   - **A sale** is `payment.status === "paid"` and the order is neither
 *     cancelled nor refunded (`isSale` in app/admin/reports/page.tsx).
 *   - **The date of a sale** is `payment.paidAt`, falling back to `createdAt`
 *     (`saleDate` in the same file).
 */

import { COLLECTIONS } from "@/lib/mongo";
import { COSTS } from "@/lib/product-costs";
import { stockLevel, thresholdOf, toInventoryItems } from "@/lib/admin-inventory";
import type { Order, Product } from "@/lib/types";
import type { Db } from "mongodb";

/* ------------------------------------------------------------------ *
 * Period selection
 * ------------------------------------------------------------------ */

export type Period = "7" | "30" | "90" | "all" | "custom";

export type DateWindow = {
  /** Inclusive first day, `YYYY-MM-DD`, in Africa/Lagos. Empty when "all". */
  start: string;
  /** Inclusive last day, `YYYY-MM-DD`, in Africa/Lagos. */
  end: string;
  /** True when no date filtering applies. */
  all: boolean;
  /** Set when the requested range was unusable and a fallback was used. */
  invalid?: boolean;
};

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Lagos",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The Africa/Lagos calendar day an ISO timestamp falls on. */
export function dayKey(iso: string | undefined | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = Object.fromEntries(
    dayFormat.formatToParts(date).map(({ type, value }) => [type, value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function shiftDay(day: string, amount: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function validDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Turn raw query parameters into a usable window.
 *
 * "all" is the honest default when the shop has no orders: a 30-day window over
 * an empty database is a real zero, but showing "0" when the shop simply has
 * older data would be misleading, so the caller decides between them.
 */
export function resolveWindow(
  params: { period?: string; from?: string; to?: string },
  today: string
): DateWindow {
  const requested = params.period;
  const period: Period = ["7", "30", "90", "all", "custom"].includes(String(requested))
    ? (requested as Period)
    : "30";

  if (period === "all") return { start: "", end: "", all: true };

  if (period === "custom") {
    const start = validDay(String(params.from || "")) ? String(params.from) : shiftDay(today, -29);
    const end = validDay(String(params.to || "")) ? String(params.to) : today;
    if (start > end) {
      /* An impossible range is reported, not silently swapped. */
      return { start: end, end: start, all: false, invalid: true };
    }
    return { start, end, all: false };
  }

  const days = Number(period);
  return { start: shiftDay(today, 1 - days), end: today, all: false };
}

/** Does an ISO timestamp fall inside the window? */
export function inWindow(iso: string | undefined, window: DateWindow): boolean {
  if (window.all) return true;
  const day = dayKey(iso);
  return Boolean(day && day >= window.start && day <= window.end);
}

/* ------------------------------------------------------------------ *
 * Existing business rules, reused
 * ------------------------------------------------------------------ */

/** Same rule as the reports page: a completed, paid, non-refunded order. */
export function isSale(order: Order): boolean {
  return (
    order.payment?.status === "paid" &&
    order.status !== "cancelled" &&
    order.status !== "refunded"
  );
}

/** When the money arrived, falling back to when the order was placed. */
export function saleTimestamp(order: Order): string {
  return order.payment?.paidAt || order.createdAt;
}

/* ------------------------------------------------------------------ *
 * Metric shape
 * ------------------------------------------------------------------ */

export type Metric<T = number> =
  | { state: "ok"; value: T }
  | { state: "unavailable"; reason: string };

function ok<T>(value: T): Metric<T> {
  return { state: "ok", value };
}

function unavailable<T>(reason: string): Metric<T> {
  return { state: "unavailable", reason };
}

export type InventoryCounts = {
  /** Sellable options — a variant counts as its own option, as the shop does. */
  options: number;
  units: number;
  out: number;
  low: number;
};

export type StockFacet = {
  options: number;
  stockUnits: number;
  /** Sum of stock × purchase cost, only over rows that have a cost. */
  value: Metric<number>;
  /** How many rows have no recorded cost, so the value is partial. */
  rowsWithoutCost: number;
  out: number;
  low: number;
};

export type BusinessDashboard = {
  window: DateWindow;
  generatedAt: string;

  sales: Metric<{ total: number; count: number }>;
  purchases: Metric<never>;
  /**
   * Cost of goods sold from recorded product costs.
   *
   * Deliberately **not** cash flow — see the note on the calculation. Named
   * for what it actually is so the page cannot mislabel it.
   */
  costOfGoods: Metric<{ costOfGoodsSold: number; salesLessCost: number }>;
  /** True cash flow. Always unavailable: no record of money leaving. */
  cashFlow: Metric<{ inflow: number; outflow: number; net: number }>;
  netIncome: Metric<never>;
  expenses: Metric<never>;

  /** Stock is a balance right now, so it ignores the date window by design. */
  inventory: StockFacet;

  /** Counts of things that need attention. */
  attention: {
    out: number;
    low: number;
    expiring: Metric<number>;
  };

  /** Anything the page needs to explain in words. */
  notes: string[];
};

/**
 * Compute the dashboard from data that already exists.
 *
 * `orders` and `products` are passed in rather than read here so the whole
 * calculation is a pure function of its inputs and can be tested without a
 * database.
 */
export function computeBusinessDashboard(input: {
  orders: Order[];
  products: Product[];
  costs: Record<string, number>;
  window: DateWindow;
  now?: Date;
}): BusinessDashboard {
  const { orders, products, costs, window } = input;
  const now = input.now ?? new Date();
  const notes: string[] = [];

  if (window.invalid) {
    notes.push(
      "The date range you entered starts after it ends, so no period figures are shown."
    );
  }

  /*
   * Sales — only orders that actually took money, dated when they took it.
   */
  const saleOrders = window.invalid
    ? []
    : orders.filter((order) => isSale(order) && inWindow(saleTimestamp(order), window));

  const salesTotal = saleOrders.reduce((sum, order) => sum + Number(order.total || 0), 0);
  const sales = ok({ total: salesTotal, count: saleOrders.length });

  /*
   * Stock — a present balance, so it is deliberately not filtered by date.
   * A windowed "inventory value" would be a historical valuation claim this
   * data cannot support: nothing records what stock was worth on an old date.
   */
  const items = toInventoryItems(products);
  const stockUnits = items.reduce((sum, item) => sum + Number(item.stock || 0), 0);

  let value = 0;
  let rowsWithoutCost = 0;
  for (const item of items) {
    const cost = costs[item.productId];
    if (cost === undefined || cost === null || !Number.isFinite(cost)) {
      rowsWithoutCost += 1;
      continue;
    }
    /*
     * Negative stock is a data-entry state, not a negative asset. It is
     * excluded from the valuation rather than allowed to reduce the total;
     * the stock count itself keeps the real figure.
     */
    value += Math.max(0, item.stock) * cost;
  }

  /*
   * Low and out counts use the shop's own per-option alert level, the same rule
   * the reports page and the stock overview use.
   */
  let out = 0;
  let low = 0;
  for (const product of products) {
    if (product.variants?.length) {
      for (const variant of product.variants) {
        const level = stockLevel(variant.stock, thresholdOf(product, variant));
        if (level === "out") out += 1;
        else if (level === "low") low += 1;
      }
    } else {
      const level = stockLevel(product.stock, thresholdOf(product, undefined));
      if (level === "out") out += 1;
      else if (level === "low") low += 1;
    }
  }

  const inventoryValue: Metric<number> =
    items.length === 0
      ? ok(0)
      : rowsWithoutCost === items.length
        ? unavailable(
            "No purchase cost has been recorded for any product, so stock cannot be valued."
          )
        : ok(value);

  if (rowsWithoutCost > 0 && items.length > 0) {
    notes.push(
      `${rowsWithoutCost} of ${items.length} stock option(s) have no purchase cost recorded, so the inventory value covers only the rest.`
    );
  }

  const inventory: StockFacet = {
    options: items.length,
    stockUnits,
    value: inventoryValue,
    rowsWithoutCost,
    out,
    low,
  };

  /*
   * Cost of goods sold — NOT cash flow.
   *
   * The purchase cost of the units actually sold in the period, from
   * `product_costs`. Two things make this deliberately different from a cash
   * figure, and both are stated on the page:
   *
   *  1. **A recorded product cost is not a supplier payment.** This database
   *     has no purchase transactions and no payment ledger, so nothing here
   *     knows when money actually left the business or to whom.
   *  2. **The cost is today's, not the sale date's.** `product_costs` holds one
   *     current figure per product with no history, so a sale from last year is
   *     valued at today's cost. If the owner changed a cost since, the figure
   *     for old sales is wrong by an unknown amount.
   *
   * For those reasons it is labelled "Cost of goods sold" and the difference
   * between sales and it is labelled "Sales less recorded product cost". It is
   * never called cash outflow, and the difference is never called net cash
   * flow or profit.
   */
  const costsHaveHistory = false; // `product_costs` stores one figure, no versions.

  const soldWithCost: Order["items"] = [];
  let unitsWithoutCost = 0;
  for (const order of saleOrders) {
    for (const item of order.items || []) {
      const cost = costs[item.productId];
      if (cost === undefined || cost === null || !Number.isFinite(cost)) {
        unitsWithoutCost += item.qty;
        continue;
      }
      soldWithCost.push(item);
    }
  }

  const costOfGoodsSold = soldWithCost.reduce((sum, item) => {
    const cost = costs[item.productId];
    return sum + cost * item.qty;
  }, 0);

  const anySaleHasCost = soldWithCost.length > 0;

  /*
   * Named for what it is: a cost, not a movement of money.
   */
  const costOfGoods: Metric<{ costOfGoodsSold: number; salesLessCost: number }> =
    saleOrders.length === 0
      ? ok({ costOfGoodsSold: 0, salesLessCost: 0 })
      : anySaleHasCost
        ? ok({
            costOfGoodsSold,
            salesLessCost: salesTotal - costOfGoodsSold,
          })
        : unavailable(
            "No purchase cost is recorded for anything sold in this period, so cost of goods sold cannot be worked out."
          );

  if (unitsWithoutCost > 0 && anySaleHasCost) {
    notes.push(
      `${unitsWithoutCost.toLocaleString("en-NG")} sold unit(s) in this period have no recorded purchase cost and are not in the cost of goods figure, so "sales less recorded product cost" is higher than it should be.`
    );
  }

  if (anySaleHasCost && !costsHaveHistory) {
    notes.push(
      "Purchase costs are stored as one current figure per product, with no history. Historical sales are valued at today's recorded cost, so if a product's cost has changed since it was sold, its cost of goods is not what it was on the day."
    );
  }

  /*
   * True cash flow needs records of money actually moving — payments received
   * and payments made, with dates and counterparties. Sales give the money in,
   * but there is nothing at all for money out: no purchases, no supplier
   * payments, no expense records. A sales figure on its own is not cash flow,
   * so both are reported as unavailable rather than approximated.
   */
  const cashFlow = unavailable<{ inflow: number; outflow: number; net: number }>(
    "True cash flow needs a record of money in and money out. Money received from sales can be found from paid orders, but the database records no supplier payments, purchases or expenses, so outflow and net cash flow cannot be calculated."
  );

  /*
   * The four figures below are genuinely not in this database. They are
   * returned as unavailable with the specific missing data, never as zero —
   * a zero would read as "the business spent nothing", which is a false
   * statement about money.
   */
  const purchases = unavailable<never>(
    "There is no purchases or supplier table. The shop stores a purchase cost per product (product_costs) but never records individual purchase transactions, so a purchase count and total cannot be produced."
  );

  const expenses = unavailable<never>(
    "There is no expenses or accounting table. Only the purchase cost of a product exists, which is a cost of goods, not a record of operating expenses such as rent, salaries or transport."
  );

  const netIncome = unavailable<never>(
    "Net income needs revenue minus total expenses. Revenue is available from paid orders, but total expenses are not recorded anywhere, so any figure would be sales minus a guessed cost — not profit."
  );

  /*
   * Expiry. The product model has no batch, lot or expiry field at all, and no
   * `expiring_soon` list exists. Returning 0 would claim "nothing is expiring",
   * which nobody can know from this data.
   */
  const expiring = unavailable<number>(
    "No expiry or batch-lot date is stored on products, so expiring-soon stock cannot be identified."
  );

  notes.push(
    "Stock figures are a balance as of now and ignore the date filter — the database keeps no history of past stock levels to value."
  );

  return {
    window,
    generatedAt: now.toISOString(),
    sales,
    purchases,
    costOfGoods,
    cashFlow,
    netIncome,
    expenses,
    inventory,
    attention: { out, low, expiring },
    notes,
  };
}

/* ------------------------------------------------------------------ *
 * Loading from MongoDB
 * ------------------------------------------------------------------ */

/**
 * Read what the dashboard needs in four queries, not one per product.
 *
 * Deliberately project only the fields used: the orders collection holds
 * customer names, phone numbers and addresses, and a financial dashboard has no
 * business pulling those into memory.
 */
export async function loadBusinessDashboard(
  db: Db,
  window: DateWindow,
  now: Date = new Date()
): Promise<BusinessDashboard> {
  const [orders, products, costDocs] = await Promise.all([
    db
      .collection(COLLECTIONS.ORDERS)
      .find(
        {},
        {
          projection: {
            _id: 0,
            id: 1,
            createdAt: 1,
            status: 1,
            total: 1,
            payment: 1,
            items: 1,
          },
        }
      )
      .toArray(),
    db
      .collection(COLLECTIONS.PRODUCTS)
      .find(
        {},
        {
          projection: {
            _id: 0,
            id: 1,
            name: 1,
            category: 1,
            price: 1,
            stock: 1,
            barcode: 1,
            variants: 1,
            lowStockThreshold: 1,
          },
        }
      )
      .toArray(),
    db.collection(COSTS).find({}).toArray(),
  ]);

  const costs: Record<string, number> = {};
  for (const doc of costDocs as unknown as Array<{ _id: string; purchaseCost?: number }>) {
    if (typeof doc.purchaseCost === "number" && Number.isFinite(doc.purchaseCost)) {
      costs[String(doc._id)] = doc.purchaseCost;
    }
  }

  return computeBusinessDashboard({
    orders: orders as unknown as Order[],
    products: products as unknown as Product[],
    costs,
    window,
    now,
  });
}
