/*
 * Deciding what a successful payment should do to an order.
 *
 * This is pure decision logic so it can be tested without a database: given
 * the state of the order, its reservation and the live stock, decide whether
 * the sale can complete, must be reconciled, or has to go to staff.
 */

export type ReservationSnapshot = {
  status: "active" | "consuming" | "consumed" | "releasing" | "released";
  expiresAt: Date;
} | null;

export type StockSnapshot = {
  productId: string;
  variantId?: string;
  requested: number;
  available: number;
  exists: boolean;
};

export type PaymentDecision =
  | { kind: "consume"; reservationId: string; why: string }
  | { kind: "settle_after_release"; why: string }
  | { kind: "late_payment_review"; why: string; shortages: StockSnapshot[] }
  | { kind: "already_settled"; why: string };

/**
 * Choose the settlement path for a successful payment.
 *
 * - Hold still live: consume it. The units never went back on the shelf, so
 *   the sale is safe.
 * - Hold released (expired) but every unit is available right now: take the
 *   units again and complete the sale; the customer did pay for them.
 * - Hold released and something is gone: the money is real but the goods are
 *   not. Record the payment and send the order to staff. Never fulfil, never
 *   refund automatically.
 */
export function decidePaymentOutcome(options: {
  orderId: string;
  alreadyPaid: boolean;
  reservation: ReservationSnapshot;
  stock: StockSnapshot[];
  now?: Date;
}): PaymentDecision {
  const { orderId, alreadyPaid, reservation, stock } = options;

  if (alreadyPaid) {
    return { kind: "already_settled", why: "This order is already marked paid." };
  }

  const shortages = stock.filter((line) => !line.exists || line.available < line.requested);

  if (reservation && (reservation.status === "active" || reservation.status === "consuming")) {
    const expires = reservation.expiresAt instanceof Date
      ? reservation.expiresAt
      : new Date(reservation.expiresAt);
    const now = options.now || new Date();
    if (expires.getTime() > now.getTime()) {
      return {
        kind: "consume",
        reservationId: `rsv:${orderId}`,
        why: "The stock hold is still live; settling it completes the sale.",
      };
    }
    // Expired but not yet swept: the units are still off the shelf, so the
    // sale is safe. Consuming is correct and cheaper than re-taking.
    return {
      kind: "consume",
      reservationId: `rsv:${orderId}`,
      why: "The hold expired but has not been released yet; the units are still held.",
    };
  }

  if (reservation && reservation.status === "consumed") {
    return { kind: "already_settled", why: "The stock for this order was already settled." };
  }

  // Hold is gone. Can the units be taken again right now?
  if (!shortages.length) {
    return {
      kind: "settle_after_release",
      why: "The hold was released, but every unit is available, so the sale can still complete.",
    };
  }

  return {
    kind: "late_payment_review",
    why: "Payment arrived after the hold expired and stock is no longer available.",
    shortages,
  };
}

/** Statuses that mean the money is already accounted for. */
export function paymentAlreadyRecorded(status: unknown): boolean {
  const value = String(status || "");
  return value === "paid" || value === "recorded_shortfall";
}

/** Should this order be visible to staff as needing a decision? */
export function needsReviewFlag(order: { payment?: { status?: string }; review?: { state?: string } }): boolean {
  const state = String(order.review?.state || "none");
  return state !== "none" && state !== "resolved";
}
