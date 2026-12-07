/*
 * Idempotent, resumable payment settlement.
 *
 * Both the browser verify route and the Paystack webhook call
 * `reconcileSuccessfulPayment`, so the two can arrive in any order, at the
 * same time, or repeatedly, and still settle the order exactly once.
 *
 * Event lifecycle
 * ---------------
 *   processing -> done | failed
 *
 * An event is claimed with a lease before work starts. If the process dies
 * mid-way the lease expires and the next callback — a duplicate verify, a
 * webhook retry, or the sweeper — takes the claim and finishes the job. That
 * is what prevents an event being stuck as "processing" forever.
 *
 * Ordering rule: stock is settled first, then the order is marked paid. If
 * settlement fails the order is NOT marked paid, which is the gap the brief
 * calls out.
 */

import { randomBytes } from "crypto";
import { compareManualPaymentMinor, orderTotalToMinor } from "@/lib/payment-methods";
import { COLLECTIONS } from "@/lib/mongo";
import { takeStockOnce } from "@/lib/inventory/atomic-stock";
import { recordMovement } from "@/lib/stock-movements";
import { decidePaymentOutcome, type StockSnapshot } from "@/lib/orders/payment-resolve";
import {
  claimReservation,
  consumeReservation,
  getReservationForOrder,
  noteReservationError,
  releaseClaim,
  releaseReservation,
} from "@/lib/reservations/store";
import { lineKey } from "@/lib/reservations/policy";
import { amountsMatch } from "@/lib/payments/reference";
import type { Db } from "mongodb";

export const EVENT_LEASE_MS = 2 * 60 * 1000;

export type PaymentEvent = {
  _id: string;
  reference: string;
  orderId: string;
  kind: "charge.success" | "charge.failed" | "verify" | "manual_bank" | "manual_card";
  /** Staff member who confirmed a non-provider payment, when applicable. */
  actor?: string;
  status: "processing" | "done" | "failed";
  claimToken?: string | null;
  claimExpiresAt?: Date | null;
  attempts: number;
  result?: string | null;
  lastError?: string | null;
  amountMinor?: number | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ReconcileResult =
  | { outcome: "paid"; alreadyProcessed: boolean; orderStatus: string; note: string }
  | { outcome: "needs_review"; alreadyProcessed: boolean; orderStatus: string; note: string }
  | { outcome: "failed_payment"; alreadyProcessed: boolean; orderStatus: string; note: string }
  | { outcome: "amount_mismatch"; alreadyProcessed: boolean; orderStatus: string; note: string }
  | { outcome: "in_progress"; alreadyProcessed: boolean; orderStatus: string; note: string }
  | { outcome: "reference_conflict"; alreadyProcessed: boolean; orderStatus: string; note: string };

function events(db: Db) {
  return db.collection<PaymentEvent>(COLLECTIONS.PAYMENT_EVENTS);
}

function isDuplicateKey(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000
  );
}

/**
 * Create or claim the event document for a reference.
 *
 * Returns `{ claimed: false }` when another worker holds a live lease, so a
 * burst of duplicate callbacks resolves to one worker and a fast reply for
 * the rest.
 */
export async function claimPaymentEvent(
  db: Db,
  options: {
    reference: string;
    orderId: string;
    kind: PaymentEvent["kind"];
    actor?: string;
    amountMinor?: number | null;
    now?: Date;
  }
): Promise<{ claimed: boolean; event: PaymentEvent | null; conflict?: boolean }> {
  const now = options.now || new Date();
  const collection = events(db);
  const _id = `evt:${options.reference}`;
  const token = randomBytes(12).toString("hex");
  const leaseUntil = new Date(now.getTime() + EVENT_LEASE_MS);

  let existing: PaymentEvent | null = null;
  try {
    await collection.insertOne({
      _id,
      reference: options.reference,
      orderId: options.orderId,
      kind: options.kind,
      ...(options.actor ? { actor: options.actor } : {}),
      status: "processing",
      claimToken: token,
      claimExpiresAt: leaseUntil,
      attempts: 1,
      result: null,
      lastError: null,
      amountMinor: options.amountMinor ?? null,
      createdAt: now,
      updatedAt: now,
    });
    return { claimed: true, event: await collection.findOne({ _id }) };
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    existing = await collection.findOne({ _id });
  }

  if (!existing) return { claimed: false, event: null };

  /* A payment reference can belong to only one order. This is particularly
   * important for manual bank confirmations, where staff enters the bank's
   * transfer reference. Never let a reused reference settle another order. */
  if (existing.orderId && existing.orderId !== options.orderId) {
    return { claimed: false, event: existing, conflict: true };
  }
  /* A manually attested bank transfer must never be mistaken for a Paystack
   * provider event (or vice versa), even if someone reuses the same reference
   * on the same order. Verify and webhook remain compatible with each other. */
  if ((existing.kind.startsWith("manual_") || options.kind.startsWith("manual_")) && existing.kind !== options.kind) {
    return { claimed: false, event: existing, conflict: true };
  }

  // Finished already — nothing to do.
  if (existing.status === "done") {
    return { claimed: false, event: existing };
  }

  /*
   * Take over an abandoned or failed attempt.
   *
   * This is the recovery path that stops an event sitting in "processing"
   * forever, so it has to be safe when several workers run it at once. The
   * update therefore states the exact previous lease it is replacing:
   *
   *   - the event must not be done;
   *   - and either no lease is held, or the lease we read has genuinely
   *     expired.
   *
   * Two workers that both read the same expired lease race on that filter.
   * Only one matches, because the winner has already replaced `claimToken`
   * and `claimExpiresAt`; the loser's filter no longer describes the
   * document, so its update modifies nothing.
   */
  const claimed = await collection.updateOne(
    {
      _id,
      status: { $ne: "done" },
      $or: [
        { claimToken: null },
        { claimToken: { $exists: false } },
        { claimExpiresAt: null },
        // The lease we read must still be the lease that is present, and it
        // must already have lapsed.
        { claimToken: existing.claimToken ?? null, claimExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: "processing",
        ...(options.actor ? { actor: options.actor } : {}),
        claimToken: token,
        claimExpiresAt: leaseUntil,
        updatedAt: now,
        orderId: existing.orderId || options.orderId,
      },
      $inc: { attempts: 1 },
      $unset: { lastError: "" },
    }
  );

  if (claimed.modifiedCount !== 1) {
    // Another worker won the takeover, or the event finished while we looked.
    return { claimed: false, event: await collection.findOne({ _id }) };
  }

  return { claimed: true, event: await collection.findOne({ _id }) };
}

async function finishEvent(
  db: Db,
  reference: string,
  token: string,
  status: "done" | "failed",
  result: string,
  lastError?: string
): Promise<void> {
  await events(db).updateOne(
    { _id: `evt:${reference}`, claimToken: token },
    {
      $set: {
        status,
        result,
        updatedAt: new Date(),
        ...(lastError ? { lastError: lastError.slice(0, 500) } : {}),
      },
      $unset: { claimToken: "", claimExpiresAt: "" },
    }
  );
}

/** Live availability for each line of an order. */
async function sampleAvailability(
  db: Db,
  orderId: string
): Promise<StockSnapshot[]> {
  const order = await db.collection(COLLECTIONS.ORDERS).findOne({ id: orderId });
  if (!order) return [];
  const items = (order.items as Array<{ productId: string; variantId?: string; qty: number }>) || [];

  const snapshots: StockSnapshot[] = [];
  for (const item of items) {
    const query = item.variantId
      ? { id: item.productId, "variants.id": item.variantId }
      : { id: item.productId };
    const doc = await db.collection(COLLECTIONS.PRODUCTS).findOne(query);
    let available = 0;
    let exists = false;
    if (doc) {
      if (item.variantId) {
        const variant = ((doc.variants as Array<{ id: string; stock: number }>) || [])
          .find((entry) => entry.id === item.variantId);
        if (variant) {
          exists = true;
          available = Number(variant.stock) || 0;
        }
      } else {
        exists = true;
        available = Number(doc.stock) || 0;
      }
    }
    snapshots.push({
      productId: item.productId,
      variantId: item.variantId,
      requested: Number(item.qty) || 0,
      available,
      exists,
    });
  }
  return snapshots;
}

/**
 * Mark the order paid and record the movements for the units it kept.
 *
 * Called only after stock is safely settled.
 */
async function markOrderPaid(
  db: Db,
  options: {
    orderId: string;
    reference: string;
    paidMinor: number;
    note: string;
  }
): Promise<string> {
  const orders = db.collection(COLLECTIONS.ORDERS);
  const now = new Date().toISOString();
  const order = await orders.findOne({ id: options.orderId });
  if (!order) return "missing";

  const alreadyPaid = String(order.payment?.status || "") === "paid";
  const status = String(order.status || "");

  // A paid order is settled as-is. A cancelled order keeps its status but
  // records that money arrived, so staff can see it.
  const nextStatus = alreadyPaid
    ? status
    : status === "cancelled" || status === "refunded"
      ? status
      : order.fulfilment === "pickup"
        ? "awaiting_pickup"
        : "paid";

  await orders.updateOne(
    { id: options.orderId },
    {
      $set: {
        "payment.status": "paid",
        "payment.paidAt": order.payment?.paidAt || now,
        "payment.reference": options.reference,
        "payment.amount": Number(order.total) || 0,
        status: nextStatus,
        updatedAt: now,
      },
    }
  );
  return nextStatus;
}

/**
 * Settle a successful payment for an order.
 *
 * Safe to call repeatedly and from two places at once.
 */
export async function reconcileSuccessfulPayment(
  db: Db,
  options: {
    reference: string;
    orderId: string;
    amountMinor: number;
    kind?: PaymentEvent["kind"];
    actor?: string;
    now?: Date;
  }
): Promise<ReconcileResult> {
  const { reference, orderId, amountMinor } = options;
  const kind = options.kind || "verify";

  const order = await db.collection(COLLECTIONS.ORDERS).findOne({ id: orderId });
  if (!order) {
    return {
      outcome: "amount_mismatch",
      alreadyProcessed: false,
      orderStatus: "missing",
      note: "No order matches this reference.",
    };
  }

  const alreadyPaid = String(order.payment?.status || "") === "paid";

  // Amount must cover the order. Overpayment is recorded; underpayment is
  // never accepted as a completed sale.
  if (kind === "manual_bank" || kind === "manual_card") {
    const exact = compareManualPaymentMinor(amountMinor, orderTotalToMinor(order.total));
    if (!exact.ok) return { outcome: "amount_mismatch", alreadyProcessed: false, orderStatus: String(order.status || ""), note: exact.error };
  }
  const comparison = amountsMatch({ paidMinor: amountMinor, orderTotal: order.total });
  if (kind !== "manual_bank" && kind !== "manual_card" && !comparison.match && comparison.paid < comparison.expected) {
    return {
      outcome: "amount_mismatch",
      alreadyProcessed: false,
      orderStatus: String(order.status || ""),
      note: `Paid ${comparison.paid} is less than the ${comparison.expected} expected for this order.`,
    };
  }

  const claim = await claimPaymentEvent(db, {
    reference,
    orderId,
    kind,
    amountMinor,
    actor: options.actor,
    now: options.now,
  });
  if (claim.conflict) {
    return {
      outcome: "reference_conflict",
      alreadyProcessed: true,
      orderStatus: String(order.status || ""),
      note: "This payment reference has already been used for a different order.",
    };
  }
  if (!claim.claimed || !claim.event) {
    const settled = claim.event?.status === "done";
    return {
      outcome: alreadyPaid ? "paid" : "in_progress",
      alreadyProcessed: true,
      orderStatus: String(order.status || ""),
      note: settled
        ? "This payment was already processed."
        : "This payment is being processed by another request.",
    };
  }

  const token = claim.event.claimToken as string;

  try {
    const reservation = await getReservationForOrder(db, orderId);
    const availability = await sampleAvailability(db, orderId);

    const decision = decidePaymentOutcome({
      orderId,
      alreadyPaid,
      reservation: reservation
        ? { status: reservation.status, expiresAt: reservation.expiresAt }
        : null,
      stock: availability,
      now: options.now,
    });

    if (decision.kind === "already_settled") {
      const status = await markOrderPaid(db, {
        orderId,
        reference,
        paidMinor: amountMinor,
        note: decision.why,
      });
      await finishEvent(db, reference, token, "done", "already_settled");
      return {
        outcome: "paid",
        alreadyProcessed: true,
        orderStatus: status,
        note: decision.why,
      };
    }

    if (decision.kind === "consume") {
      /*
       * Claim the hold so the expiry sweeper, a cancellation, or another
       * payment callback cannot settle it underneath us. The claim is an
       * atomic compare-and-swap, so exactly one of them wins.
       */
      const reservationClaim = await claimReservation(db, `rsv:${orderId}`, options.now);

      if (!reservationClaim.claimed) {
        /*
         * We did not win the claim. This must NOT be treated as success.
         *
         *   settled -> the hold was already consumed or released by someone
         *              else; re-read it and either report the outcome or
         *              reconcile from the real state.
         *   busy    -> another worker is mid-settlement; ask for a retry.
         */
        const reason = reservationClaim.reason;

        /*
         * Busy: another worker is settling this hold right now. Nothing has
         * been decided yet, so we must not touch stock — re-taking it here
         * would deduct the units a second time. Leave the event open and let
         * the retry pick up the real outcome.
         */
        if (reason === "busy") {
          await finishEvent(
            db,
            reference,
            token,
            "failed",
            "claim_busy",
            "Another worker is settling this reservation."
          );
          return {
            outcome: "in_progress",
            alreadyProcessed: false,
            orderStatus: String(order.status || ""),
            note:
              "Settlement is in progress for this order. The order was not marked paid; retry shortly.",
          };
        }

        if (reason === "settled" && reservationClaim.reservation?.status === "consumed") {
          // A previous callback already settled this sale. Fine.
          const status = await markOrderPaid(db, {
            orderId,
            reference,
            paidMinor: amountMinor,
            note: "Reservation was already consumed.",
          });
          await finishEvent(db, reference, token, "done", "already_consumed");
          return {
            outcome: "paid",
            alreadyProcessed: true,
            orderStatus: status,
            note: "This payment was already settled against the stock hold.",
          };
        }

        if (reason === "missing") {
          await finishEvent(
            db,
            reference,
            token,
            "failed",
            "reservation_missing",
            "The reservation document could not be read."
          );
          return {
            outcome: "in_progress",
            alreadyProcessed: false,
            orderStatus: String(order.status || ""),
            note: "The stock hold could not be read. The order was not marked paid; a retry will reconcile it.",
          };
        }

        /*
         * The hold was released (expired, cancelled, or abandoned) before the
         * payment landed. That is a late payment: reconcile it as one, by
         * taking fresh stock, rather than pretending the units are ours.
         * Marking the order paid here would be the bug the brief names.
         */
        const lateDecision = decidePaymentOutcome({
          orderId,
          alreadyPaid,
          reservation: reservationClaim.reservation
            ? {
                status: reservationClaim.reservation.status,
                expiresAt: reservationClaim.reservation.expiresAt,
              }
            : null,
          stock: await sampleAvailability(db, orderId),
          now: options.now,
        });

        const lateResult = await reconcileLate(db, {
          order,
          orderId,
          reference,
          amountMinor,
          token,
          decision: lateDecision,
        });
        return lateResult;
      }

      /*
       * We hold the claim. Consume with it, so only this token can finalise.
       */
      const consumed = await consumeReservation(db, `rsv:${orderId}`, {
        token: reservationClaim.token,
        now: options.now,
      });

      if (consumed.status === "blocked" || consumed.status === "missing") {
        /*
         * A failed consumption is never ignored. Do not mark the order paid:
         * release the claim and leave the event open so a retry reconciles
         * against whatever really happened.
         */
        await releaseClaim(db, `rsv:${orderId}`, reservationClaim.token);
        await finishEvent(
          db,
          reference,
          token,
          "failed",
          "consume_failed",
          consumed.status === "blocked"
            ? `Reservation moved to ${consumed.reason} during settlement.`
            : "Reservation disappeared during settlement."
        );
        return {
          outcome: "in_progress",
          alreadyProcessed: false,
          orderStatus: String(order.status || ""),
          note:
            "The stock hold changed while the payment was being settled. The order was not marked paid; a retry will reconcile it.",
        };
      }

      /*
       * Units are already off the shelf and already in the ledger. Recording
       * the payment must not add a second deduction movement for the same
       * units — that is what double counted previously.
       */
      const status = await markOrderPaid(db, {
        orderId,
        reference,
        paidMinor: amountMinor,
        note: decision.why,
      });

      await releaseClaim(db, `rsv:${orderId}`, reservationClaim.token);
      await finishEvent(db, reference, token, "done", "settled_from_hold");
      return {
        outcome: "paid",
        alreadyProcessed: false,
        orderStatus: status,
        note: decision.why,
      };
    }

    /*
     * The hold is gone but the money is real. Either take fresh stock, or
     * flag the order for a person. `reconcileLate` owns both branches so the
     * claim-failure path above and this one cannot drift apart.
     */
    return reconcileLate(db, {
      order,
      orderId,
      reference,
      amountMinor,
      token,
      decision,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown settlement error.";
    await finishEvent(db, reference, token, "failed", "error", message);
    throw error;
  }
}

/** Put back units taken for a line, using a stable claim so retries are safe. */
async function releaseReservationUnits(
  db: Db,
  options: {
    orderId: string;
    productId: string;
    variantId?: string;
    qty: number;
    reason: string;
    claimKey: string;
  }
): Promise<void> {
  const { restoreStockOnce } = await import("@/lib/inventory/atomic-stock");
  /*
   * Restore and record in one update. Writing the entry separately would let a
   * crash between the two leave restored stock with no explanation in the
   * ledger.
   */
  await restoreStockOnce(
    db,
    { productId: options.productId, variantId: options.variantId },
    options.qty,
    options.claimKey,
    {
      movement: ({ before, after, delta }) => ({
        productId: options.productId,
        variantId: options.variantId,
        before,
        after,
        delta,
        reason: options.reason,
        source: "reservation_release",
        reference: options.orderId,
        claimKey: options.claimKey,
      }),
    }
  );
}

/**
 * Settle a payment whose stock hold is gone.
 *
 * Two outcomes, and only two:
 *
 *   - every line can be taken fresh -> the order is paid, and each take is
 *     recorded as its own movement, because these units really did leave the
 *     shelf just now (they were not deducted earlier);
 *   - any line cannot be taken -> everything already taken is put back, and
 *     the order is flagged for staff. Money is never silently kept against
 *     goods that do not exist.
 */
async function reconcileLate(
  db: Db,
  input: {
    order: Record<string, unknown>;
    orderId: string;
    reference: string;
    amountMinor: number;
    token: string;
    decision: ReturnType<typeof decidePaymentOutcome>;
  }
): Promise<ReconcileResult> {
  const { order, orderId, reference, amountMinor, token, decision, } = input;

  if (decision.kind !== "settle_after_release") {
    // Stock is short. Record the money, flag for staff, deduct nothing.
    const status = await markNeedsReview(db, {
      orderId,
      reference,
      amountMinor,
      reason:
        decision.kind === "late_payment_review"
          ? decision.why
          : "Stock is no longer available for this order.",
      shortages: decision.kind === "late_payment_review" ? decision.shortages : undefined,
    });
    await finishEvent(db, reference, token, "done", "needs_review");
    return {
      outcome: "needs_review",
      alreadyProcessed: false,
      orderStatus: status,
      note: "Payment recorded; the order needs a staff decision before it can be fulfilled.",
    };
  }

  const orderItems =
    (order.items as Array<{ productId: string; variantId?: string; qty: number }>) || [];
  const taken: Array<{ productId: string; variantId?: string; qty: number }> = [];

  for (const item of orderItems) {
    const lateKey = `late-reconcile:${orderId}:${lineKey(item.productId, item.variantId)}`;
    const result = await takeStockOnce(
      db,
      { productId: item.productId, variantId: item.variantId },
      item.qty,
      lateKey,
      {
        movement: ({ before, after, delta }) => ({
          productId: item.productId,
          variantId: item.variantId,
          before,
          after,
          delta,
          reason: `Late payment settled on website order ${orderId}`,
          source: "website_order",
          reference: orderId,
          claimKey: lateKey,
        }),
      }
    );

    if (result.outcome === "applied" || result.outcome === "already_applied") {
      taken.push(item);
      continue;
    }

    /*
     * One line failed. Put back the rest before flagging, so the order never
     * sits with stock deducted for goods it cannot deliver.
     */
    for (const done of taken) {
      await releaseReservationUnits(db, {
        orderId,
        productId: done.productId,
        variantId: done.variantId,
        qty: done.qty,
        reason: `Rolled back late-payment settlement for order ${orderId}`,
        claimKey: `late-rollback:${orderId}:${lineKey(done.productId, done.variantId)}`,
      });
    }

    const status = await markNeedsReview(db, {
      orderId,
      reference,
      amountMinor,
      reason:
        "Payment arrived after the stock hold expired and stock is no longer available. Nothing was deducted.",
    });
    await finishEvent(db, reference, token, "done", "needs_review_rolled_back");
    return {
      outcome: "needs_review",
      alreadyProcessed: false,
      orderStatus: status,
      note: "Payment recorded; the order needs a staff decision before it can be fulfilled.",
    };
  }

  const status = await markOrderPaid(db, {
    orderId,
    reference,
    paidMinor: amountMinor,
    note: "Settled after the hold expired.",
  });
  await finishEvent(db, reference, token, "done", "settled_after_release");
  return {
    outcome: "paid",
    alreadyProcessed: false,
    orderStatus: status,
    note: "Payment settled; the units were taken when the payment arrived.",
  };
}

/**
 * Record that money arrived but the goods could not be secured.
 *
 * The payment is real, so it is stored; the order is flagged so a person
 * decides whether to restock, substitute, or refund. Nothing is fulfilled and
 * nothing is refunded automatically.
 */
async function markNeedsReview(
  db: Db,
  options: {
    orderId: string;
    reference: string;
    amountMinor: number;
    reason: string;
    shortages?: Array<{ productId: string; variantId?: string; requested: number; available: number }>;
  }
): Promise<string> {
  const orders = db.collection(COLLECTIONS.ORDERS);
  const now = new Date().toISOString();

  await orders.updateOne(
    { id: options.orderId },
    {
      $set: {
        "payment.status": "paid",
        "payment.paidAt": now,
        "payment.reference": options.reference,
        "payment.amount": Math.round(options.amountMinor / 100),
        "payment.amountMinor": options.amountMinor,
        "payment.needsReview": true,
        "review.state": "needs_review",
        "review.kind": "late_payment",
        "review.reason": options.reason,
        "review.openedAt": now,
        ...(options.shortages ? { "review.shortages": options.shortages } : {}),
        status: "pending_payment",
        updatedAt: now,
      },
    }
  );
  return "pending_payment";
}

/**
 * Record a failed payment. The hold is released so the units go back on sale
 * immediately rather than waiting for the expiry sweep.
 */
export async function reconcileFailedPayment(
  db: Db,
  options: { reference: string; orderId: string; reason?: string }
): Promise<{ outcome: "failed_payment"; released: boolean }> {
  const orders = db.collection(COLLECTIONS.ORDERS);
  const order = await orders.findOne({ id: options.orderId });
  if (!order) return { outcome: "failed_payment", released: false };

  const alreadyPaid = String(order.payment?.status || "") === "paid";
  if (alreadyPaid) {
    // A success already landed for this order; never undo it here.
    return { outcome: "failed_payment", released: false };
  }

  await orders.updateOne(
    { id: options.orderId },
    {
      $set: {
        "payment.status": "failed",
        "payment.reference": options.reference,
        updatedAt: new Date().toISOString(),
      },
    }
  );

  const reservation = await getReservationForOrder(db, options.orderId);
  if (reservation && (reservation.status === "active" || reservation.status === "consuming")) {
    await releaseReservation(db, reservation._id, {
      reason: options.reason || `Payment failed for order ${options.orderId}`,
    });
    return { outcome: "failed_payment", released: true };
  }

  return { outcome: "failed_payment", released: false };
}

export async function getPaymentEvent(db: Db, reference: string): Promise<PaymentEvent | null> {
  return events(db).findOne({ _id: `evt:${reference}` });
}
