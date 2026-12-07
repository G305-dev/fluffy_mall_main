import { isInstorePaymentMethod, validatePaymentReference, compareManualPaymentMinor, orderTotalToMinor, type InstorePaymentMethod } from "@/lib/payment-methods";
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
    method?: InstorePaymentMethod;
    now?: Date;
  }
): Promise<ManualBankConfirmation> {
  const method = input.method ?? "bank";
  if (!isInstorePaymentMethod(method)) return { ok: false, status: 400, error: "Only bank transfer or card is accepted." };
  const check = validatePaymentReference(input.reference);
  if (!check.ok) return { ok: false, status: 400, error: check.error };
  const reference = check.reference;
  const kind = method === "bank" ? "manual_bank" : "manual_card";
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
  if (order.payment?.method !== method) {
    return { ok: false, status: 409, error: "This order is not awaiting the selected payment method." };
  }

  const amount = compareManualPaymentMinor(input.amountMinor, orderTotalToMinor(order.total));
  if (!amount.ok) {
    return { ok: false, status: 400, error: `The amount received must exactly match the order total. ${amount.error}` };
  }

  const events = db.collection<PaymentEvent>(COLLECTIONS.PAYMENT_EVENTS);
  const existing = await events.findOne({ _id: `evt:${reference}` });
  if (existing && existing.orderId !== input.orderId) {
    return { ok: false, status: 409, error: "That transfer reference is already recorded against another order." };
  }
  if (existing && existing.kind !== kind) {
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
    kind,
    actor: input.actor.trim().slice(0, 160),
    now: input.now,
  });

  if (result.outcome === "reference_conflict") {
    return { ok: false, status: 409, error: result.note };
  }
  if ((result.outcome === "paid" || result.outcome === "needs_review") && !result.alreadyProcessed) {
    await db.collection(COLLECTIONS.ORDERS).updateOne(
      { id: input.orderId },
      { $set: { "payment.confirmation": {
        by: input.actor.trim().slice(0, 160), at: (input.now || new Date()).toISOString(), method,
        amountReceived: input.amountMinor / 100, amountReceivedMinor: input.amountMinor, reference,
      } } }
    );
  }
  return { ok: true, result };
}
