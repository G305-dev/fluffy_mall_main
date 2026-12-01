/*
 * Order lifecycle operations.
 *
 * Each function here is safe to run twice. Cancelling a paid order records
 * that a refund is owed; the units only move when staff confirm the refund,
 * and that confirmation uses a stable claim key so a double click cannot
 * restock the goods twice.
 */

import { COLLECTIONS } from "@/lib/mongo";
import { restoreStockOnce } from "@/lib/inventory/atomic-stock";
import { recordMovement } from "@/lib/stock-movements";
import { getReservationForOrder, releaseReservation } from "@/lib/reservations/store";
import { lineKey } from "@/lib/reservations/policy";
import { planCancellation, planRefundConfirmation } from "@/lib/orders/transitions";
import type { Order, OrderStatus } from "@/lib/types";
import type { Db } from "mongodb";

export type CancelResult =
  | { kind: "released"; note: string }
  | { kind: "refund_required"; note: string; awaitingReturn: boolean }
  | { kind: "unchanged"; note: string };

/**
 * Cancel an order.
 *
 * Unpaid orders return their held units at once. Paid orders are flagged and
 * their stock is left alone until the refund is confirmed.
 */
export async function cancelOrder(
  db: Db,
  order: Order,
  options: { by?: string; note?: string } = {}
): Promise<CancelResult> {
  const orders = db.collection(COLLECTIONS.ORDERS);
  const now = new Date().toISOString();
  const plan = planCancellation({
    status: order.status,
    payment: { status: order.payment?.status || "pending" },
    fulfilment: order.fulfilment,
  });

  if (plan.kind === "release_hold") {
    const reservation = await getReservationForOrder(db, order.id);
    if (reservation && (reservation.status === "active" || reservation.status === "consuming")) {
      await releaseReservation(db, reservation._id, {
        reason: `Cancelled before payment — order ${order.id}`,
      });
    }

    await orders.updateOne(
      { id: order.id },
      {
        $set: {
          status: "cancelled",
          "payment.status": order.payment?.status === "paid" ? "paid" : "failed",
          updatedAt: now,
        },
      }
    );

    return { kind: "released", note: plan.note };
  }

  // Paid: money is involved, so a person completes the refund outside the app.
  await orders.updateOne(
    { id: order.id },
    {
      $set: {
        status: "cancelled",
        "review.state": "refund_pending",
        "review.kind": "paid_cancellation",
        "review.reason": plan.note,
        "review.openedAt": now,
        "review.awaitingReturn": plan.awaitingReturn,
        "review.returnReceived": false,
        ...(options.by ? { "review.openedBy": options.by } : {}),
        ...(options.note ? { "review.staffNote": options.note } : {}),
        updatedAt: now,
      },
    }
  );

  return { kind: "refund_required", note: plan.note, awaitingReturn: plan.awaitingReturn };
}

export type ConfirmRefundResult =
  | { kind: "restored"; restored: number; skipped: number; note: string }
  | { kind: "blocked"; note: string }
  | { kind: "not_required"; note: string };

/**
 * Staff has refunded the customer. Return the units, exactly once.
 *
 * The claim key is derived from the order id, so pressing the button again —
 * or a retry after a crash halfway through the lines — finishes the job
 * without adding stock twice.
 */
export async function confirmRefundAndRestock(
  db: Db,
  order: Order,
  options: { refundReference: string; by?: string; note?: string }
): Promise<ConfirmRefundResult> {
  const plan = planRefundConfirmation({
    status: order.status,
    payment: { status: order.payment?.status || "pending" },
    review: {
      state: (order as unknown as { review?: { state?: string } }).review?.state,
      returnReceived: (order as unknown as { review?: { returnReceived?: boolean } }).review?.returnReceived,
      awaitingReturn: (order as unknown as { review?: { awaitingReturn?: boolean } }).review?.awaitingReturn,
    },
    refundReference: options.refundReference,
  });

  if (plan.kind !== "restore") {
    return { kind: plan.kind, note: plan.note };
  }

  const now = new Date();
  let restored = 0;
  let skipped = 0;

  for (const item of order.items) {
    const claimKey = `refund-restore:${order.id}:${lineKey(item.productId, item.variantId)}`;
    const result = await restoreStockOnce(
      db,
      { productId: item.productId, variantId: item.variantId },
      item.qty,
      claimKey,
      {}
    );

    if (result.outcome === "applied" && result.before !== null && result.after !== null) {
      restored += 1;
      await recordMovement(db, {
        productId: item.productId,
        variantId: item.variantId,
        before: result.before,
        after: result.after,
        delta: result.delta,
        reason: `Refund confirmed for order ${order.id}`,
        source: "restock",
        reference: order.id,
        actor: options.by,
        claimKey,
        createdAt: now,
      });
      continue;
    }

    if (result.outcome === "already_applied") {
      restored += 1;
      continue;
    }

    // Product or option deleted since the sale.
    skipped += 1;
  }

  await db.collection(COLLECTIONS.ORDERS).updateOne(
    { id: order.id },
    {
      $set: {
        status: "refunded",
        "payment.status": "paid",
        "payment.refundedAt": now.toISOString(),
        "payment.refundReference": options.refundReference.trim(),
        "review.state": "resolved",
        "review.resolvedAt": now.toISOString(),
        "review.resolvedBy": options.by || "staff",
        "review.restocked": restored,
        "review.restockSkipped": skipped,
        ...(options.note ? { "review.resolutionNote": options.note } : {}),
        updatedAt: now.toISOString(),
      },
    }
  );

  return { kind: "restored", restored, skipped, note: plan.note };
}

/**
 * Mark returned goods as received and inspected.
 *
 * Separate from the refund confirmation so the two facts are recorded
 * independently: the money went back, and the goods came back.
 */
export async function markReturnReceived(
  db: Db,
  order: Order,
  options: { by?: string; note?: string } = {}
): Promise<{ kind: "recorded" | "blocked"; note: string }> {
  if (order.payment?.status !== "paid") {
    return { kind: "blocked", note: "This order was never paid, so there is no return to record." };
  }

  const review = (order as unknown as { review?: { returnReceived?: boolean; awaitingReturn?: boolean } }).review;
  if (!review?.awaitingReturn && !review?.returnReceived) {
    return {
      kind: "blocked",
      note: "This order was not shipped, so there is nothing to return. Confirm the refund instead.",
    };
  }

  await db.collection(COLLECTIONS.ORDERS).updateOne(
    { id: order.id },
    {
      $set: {
        "review.returnReceived": true,
        "review.returnReceivedAt": new Date().toISOString(),
        "review.returnInspectedBy": options.by || "staff",
        ...(options.note ? { "review.returnNote": options.note } : {}),
        updatedAt: new Date().toISOString(),
      },
    }
  );

  return { kind: "recorded", note: "Return recorded. Stock still waits for the refund confirmation." };
}

/** Resolve a late-payment review once staff has decided what to do. */
export async function resolveLatePaymentReview(
  db: Db,
  order: Order,
  options: {
    decision: "restocked_and_fulfil" | "refunded";
    by?: string;
    note?: string;
    refundReference?: string;
  }
): Promise<{ kind: "resolved" | "blocked"; note: string }> {
  const review = (order as unknown as { review?: { state?: string; kind?: string } }).review;
  if (!review || review.state === "none" || review.state === "resolved") {
    return { kind: "blocked", note: "This order is not waiting on a staff decision." };
  }

  const now = new Date().toISOString();
  const orders = db.collection(COLLECTIONS.ORDERS);

  if (options.decision === "refunded") {
    if (!String(options.refundReference || "").trim()) {
      return {
        kind: "blocked",
        note: "Record the refund reference before closing this review.",
      };
    }
    const update = await orders.updateOne(
      { id: order.id, "payment.status": "paid", "review.state": review.state },
      {
        $set: {
          status: "refunded",
          "payment.refundedAt": now,
          "payment.refundReference": String(options.refundReference).trim(),
          "review.state": "resolved",
          "review.resolvedAt": now,
          "review.resolvedBy": options.by || "staff",
          "review.resolution": "refunded_late_payment",
          ...(options.note ? { "review.resolutionNote": options.note } : {}),
          updatedAt: now,
        },
      }
    );
    if (update.matchedCount !== 1) {
      return { kind: "blocked", note: "Another staff action changed this review. Reload the order before resolving it." };
    }
    return { kind: "resolved", note: "Late payment refunded and the review closed." };
  }

  // Staff has restocked the missing units by hand (recorded as an adjustment),
  // so the order can proceed.
  const update = await orders.updateOne(
    { id: order.id, "payment.status": "paid", "review.state": review.state },
    {
      $set: {
        status: order.fulfilment === "pickup" ? "awaiting_pickup" : "processing",
        "review.state": "resolved",
        "review.resolvedAt": now,
        "review.resolvedBy": options.by || "staff",
        "review.resolution": "restocked_and_fulfil",
        ...(options.note ? { "review.resolutionNote": options.note } : {}),
        updatedAt: now,
      },
    }
  );
  if (update.matchedCount !== 1) {
    return { kind: "blocked", note: "Another staff action changed this review. Reload the order before resolving it." };
  }
  return { kind: "resolved", note: "Review closed; the order can be fulfilled." };
}

/** Abandon an unpaid checkout, returning its held units. */
export async function abandonCheckout(
  db: Db,
  order: Order
): Promise<{ kind: "released" | "unchanged"; note: string }> {
  if (order.payment?.status === "paid") {
    return { kind: "unchanged", note: "This order is already paid." };
  }
  const reservation = await getReservationForOrder(db, order.id);
  if (!reservation || reservation.status === "released" || reservation.status === "consumed") {
    return { kind: "unchanged", note: "There is no hold to release for this order." };
  }
  await releaseReservation(db, reservation._id, {
    reason: `Customer left checkout — order ${order.id}`,
  });
  await db.collection(COLLECTIONS.ORDERS).updateOne(
    { id: order.id },
    { $set: { status: "cancelled", "payment.status": "failed", updatedAt: new Date().toISOString() } }
  );
  return { kind: "released", note: "The held units are back on sale." };
}

/** Sweep expired holds. Idempotent and safe to run on a schedule. */
export async function releaseExpiredReservations(
  db: Db,
  options: { now?: Date; limit?: number } = {}
): Promise<{ checked: number; released: number; restored: number; skipped: number }> {
  const { findSweepable } = await import("@/lib/reservations/store");
  const candidates = await findSweepable(db, options);
  let released = 0;
  let restored = 0;
  let skipped = 0;

  for (const reservation of candidates) {
    // Re-check the order first. If a late payment is landing right now the
    // settlement path owns this reservation and the sweep must not race it.
    const order = await db.collection(COLLECTIONS.ORDERS).findOne({ id: reservation.orderId });
    const paymentStatus = String(order?.payment?.status || "pending");
    if (paymentStatus === "paid") {
      // Money already arrived. Leave the reservation alone; settlement is
      // settling it, or will reconcile the sale.
      skipped += 1;
      continue;
    }

    const result = await releaseReservation(db, reservation._id, {
      reason: `Hold expired for order ${reservation.orderId}`,
    });
    if (result.status === "released") {
      released += 1;
      restored += result.restored;
      skipped += result.skipped;
    }

    // Only cancel an order that still has no money against it. A payment that
    // lands during the sweep leaves the order for the reconciliation path.
    await db.collection(COLLECTIONS.ORDERS).updateOne(
      {
        id: reservation.orderId,
        "payment.status": { $nin: ["paid", "recorded_shortfall"] },
      },
      { $set: { status: "cancelled", updatedAt: new Date().toISOString() } }
    );
  }

  return { checked: candidates.length, released, restored, skipped };
}
