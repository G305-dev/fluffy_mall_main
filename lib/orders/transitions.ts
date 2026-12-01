/*
 * Order status rules.
 *
 * The important one: cancelling a paid order must not put stock back by
 * itself. The goods may already be with the customer, so stock returns only
 * after staff confirm the refund they actually made. Restocking twice, or
 * restocking goods that were never returned, is worse than restocking late.
 */

import type { OrderStatus } from "@/lib/types";

export const ORDER_STATUSES: OrderStatus[] = [
  "pending_payment",
  "paid",
  "processing",
  "out_for_delivery",
  "awaiting_pickup",
  "completed",
  "cancelled",
  "refunded",
];

/** Staff may move an order along these edges. */
const ALLOWED: Record<OrderStatus, OrderStatus[]> = {
  pending_payment: ["paid", "cancelled"],
  paid: ["processing", "awaiting_pickup", "out_for_delivery", "cancelled", "refunded"],
  processing: ["out_for_delivery", "awaiting_pickup", "completed", "cancelled"],
  out_for_delivery: ["completed", "cancelled"],
  awaiting_pickup: ["completed", "cancelled"],
  completed: ["refunded"],
  cancelled: ["refunded"],
  refunded: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  if (from === to) return true;
  return (ALLOWED[from] || []).includes(to);
}

export function isPaidStatus(status: OrderStatus): boolean {
  return status !== "pending_payment" && status !== "cancelled";
}

/** Has the customer physically received or been promised the goods? */
export function isShipped(status: OrderStatus): boolean {
  return status === "out_for_delivery" || status === "completed";
}

export type CancellationPlan =
  | {
      kind: "release_hold";
      note: string;
    }
  | {
      kind: "refund_required";
      note: string;
      awaitingReturn: boolean;
    };

/**
 * What a cancellation should do.
 *
 * - Unpaid: nothing was ever taken, so give the held units straight back.
 * - Paid but not shipped: the money must be refunded before stock returns.
 * - Shipped: the goods must come back and be checked first.
 */
export function planCancellation(order: {
  status: OrderStatus;
  payment: { status: string };
  fulfilment: "delivery" | "pickup";
}): CancellationPlan {
  const paid = order.payment.status === "paid";

  if (!paid) {
    return {
      kind: "release_hold",
      note: "This order was not paid, so the held units go back on sale immediately.",
    };
  }

  if (isShipped(order.status)) {
    return {
      kind: "refund_required",
      note: "This order has shipped. Refund the customer, then record the return and inspect the goods before stock is restored.",
      awaitingReturn: true,
    };
  }

  return {
    kind: "refund_required",
    note: "Refund the customer, then confirm the refund here to return the units to stock.",
    awaitingReturn: false,
  };
}

export type ReviewState = "none" | "needs_review" | "refund_pending" | "return_pending" | "resolved";

export type RefundPlan =
  | { kind: "not_required"; note: string }
  | { kind: "blocked"; note: string }
  | { kind: "restore"; note: string };

/**
 * Confirm that staff refunded a paid order.
 *
 * Only a fully refunded payment unlocks the restock, and only once. A shipped
 * order additionally requires the return to be marked received.
 */
export function planRefundConfirmation(order: {
  status: OrderStatus;
  payment: { status: string };
  review?: { state?: string; returnReceived?: boolean; awaitingReturn?: boolean };
  refundReference?: string;
}): RefundPlan {
  if (order.payment.status !== "paid") {
    return {
      kind: "not_required",
      note: "This order was never paid, so there is no refund to confirm.",
    };
  }

  if (!String(order.refundReference || "").trim()) {
    return {
      kind: "blocked",
      note: "Record the refund reference from the bank or Paystack dashboard before confirming.",
    };
  }

  // Read the flag recorded at cancellation time: by now the status is
  // already "cancelled", so it can no longer tell us whether goods shipped.
  const returnReceived = Boolean(order.review?.returnReceived);
  const awaitingReturn = Boolean(order.review?.awaitingReturn) || isShipped(order.status);
  if (awaitingReturn && !returnReceived) {
    return {
      kind: "blocked",
      note: "Mark the returned goods as received and inspected before restoring stock.",
    };
  }

  if (order.status === "refunded") {
    return {
      kind: "blocked",
      note: "This order is already marked refunded.",
    };
  }

  return {
    kind: "restore",
    note: "Refund confirmed. The units will now return to stock, once.",
  };
}
