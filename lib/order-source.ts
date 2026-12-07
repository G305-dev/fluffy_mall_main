import type { Order } from "@/lib/types";

/*
 * The one place that decides what kind of order this is.
 *
 * `channel` records where an order came from; the payment method is a separate
 * field and is never derived from it. Keeping the classification here means the
 * table, the filters, the CSV and the POS summary cannot drift apart — a
 * mistake in any one of them would either hide a sale or report an admin-entry
 * order as till takings.
 */

export type OrderSource = "website" | "pos" | "admin";

/**
 * The source of an order.
 *
 * Orders written before the `admin` channel existed have no channel at all.
 * Those are website orders: the website was the only thing writing them, so the
 * fallback is a fact about the data, not a guess. Treating them as POS would
 * inflate the in-store figures.
 */
export function orderSource(order: Pick<Order, "channel">): OrderSource {
  if (order.channel === "pos") return "pos";
  if (order.channel === "admin") return "admin";
  return "website";
}

export const ORDER_SOURCE_LABEL: Record<OrderSource, string> = {
  website: "Website",
  pos: "In-store",
  admin: "Admin entry",
};

/**
 * A sale that came over the counter at the till.
 *
 * This is what the POS summary must count. An Admin-entered order is not a POS
 * sale even though it may be settled in cash at the same desk.
 */
export function isPointOfSale(order: Pick<Order, "channel">): boolean {
  return orderSource(order) === "pos";
}

/** True for an order typed in from the admin screen. */
export function isAdminEntered(order: Pick<Order, "channel">): boolean {
  return orderSource(order) === "admin";
}
