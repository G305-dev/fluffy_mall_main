import { COLLECTIONS } from "@/lib/mongo";
import { reconcileSuccessfulPayment, type PaymentEvent, type ReconcileResult } from "@/lib/payments/reconcile";
import type { Db } from "mongodb";

export type ManualBankConfirmation = {
  ok: true;
  result: ReconcileResult;
} | {
  ok: false;
  status: 400 | 404 | 409;
  error: string;
};

/**
 * Record an Admin's confirmation of a bank transfer for an Admin-entered order.
 *
 * The Admin must have checked the business bank account first. The submitted
 * transfer reference and confirming staff identity are stored in the
 * idempotent payment-event ledger. Stock is settled only through the shared
 * payment reconciler, so retries and expired holds follow the same safeguards
 * as verified Paystack payments.
 */
export async function confirmManualBankTransfer(
  db: Db,
  input: {
    orderId: string;
    reference: string;
    amountMinor: number;
    actor: string;
    now?: Date;
  }
): Promise<ManualBankConfirmation> {
  const reference = input.reference.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{2,119}$/.test(reference)) {
    return { ok: false, status: 400, error: "Enter a valid bank transfer reference." };
  }
  if (!input.actor.trim()) {
    return { ok: false, status: 400, error: "The confirming Admin could not be identified." };
  }
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor < 0) {
    return { ok: false, status: 400, error: "Enter the exact amount received in kobo." };
  }

  const order = await db.collection(COLLECTIONS.ORDERS).findOne({ id: input.orderId });
  if (!order) return { ok: false, status: 404, error: "Order not found." };
  if (order.channel !== "admin") {
    return { ok: false, status: 409, error: "Only Admin-entered orders can use this confirmation." };
  }
  if (order.payment?.method !== "bank") {
    return { ok: false, status: 409, error: "This order is not awaiting a bank transfer." };
  }

  const expectedMinor = Math.round(Number(order.total) * 100);
  if (!Number.isSafeInteger(expectedMinor) || input.amountMinor !== expectedMinor) {
    return {
      ok: false,
      status: 400,
      error: `The amount received must exactly match the order total of ₦${Number(order.total).toLocaleString("en-NG")}.`,
    };
  }

  const events = db.collection<PaymentEvent>(COLLECTIONS.PAYMENT_EVENTS);
  const existing = await events.findOne({ _id: `evt:${reference}` });
  if (existing && existing.orderId !== input.orderId) {
    return { ok: false, status: 409, error: "That transfer reference is already recorded against another order." };
  }
  if (existing && existing.kind !== "manual_bank") {
    return { ok: false, status: 409, error: "That reference was already used by another payment workflow." };
  }
  if (order.payment.status !== "pending" && !(order.payment.status === "paid" && existing?.status === "done")) {
    return { ok: false, status: 409, error: "This order is no longer awaiting payment." };
  }
  if (["cancelled", "refunded"].includes(String(order.status))) {
    return { ok: false, status: 409, error: "A cancelled or refunded order cannot be confirmed this way." };
  }

  const result = await reconcileSuccessfulPayment(db, {
    reference,
    orderId: input.orderId,
    amountMinor: input.amountMinor,
    kind: "manual_bank",
    actor: input.actor.trim().slice(0, 160),
    now: input.now,
  });

  if (result.outcome === "reference_conflict") {
    return { ok: false, status: 409, error: result.note };
  }
  return { ok: true, result };
}
