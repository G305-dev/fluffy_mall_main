import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import { getOrder } from "@/lib/db";
import { sendPaymentEmail } from "@/lib/email";
import { orderIdFromReference } from "@/lib/payments/reference";
import {
  reconcileFailedPayment,
  reconcileSuccessfulPayment,
} from "@/lib/payments/reconcile";
import { isDemoModeEnabled } from "@/lib/payments/config";

/*
 * Browser-side verification.
 *
 * Paystack is the authority: this route asks Paystack what happened, then
 * hands the answer to the shared reconciler. It never trusts the request.
 */

const VERIFY_ENDPOINT = "https://api.paystack.co/transaction/verify/";

export async function POST(req: NextRequest) {
  const secret = process.env.PAYSTACK_SECRET_KEY?.trim();

  if (!secret) {
    if (isDemoModeEnabled()) {
      return NextResponse.json(
        {
          error:
            "Paystack is not configured. Demo mode is active, so orders stay unpaid until it is configured.",
        },
        { status: 501 }
      );
    }
    return NextResponse.json(
      { error: "Paystack is not configured on this server." },
      { status: 501 }
    );
  }

  let reference = "";
  try {
    const body = await req.json();
    reference = String(body?.reference || "").trim();
  } catch {
    return NextResponse.json({ error: "Send the transaction reference." }, { status: 400 });
  }

  if (!reference) {
    return NextResponse.json(
      { error: "Missing transaction reference." },
      { status: 400 }
    );
  }

  const response = await fetch(`${VERIFY_ENDPOINT}${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${secret}` },
    cache: "no-store",
  });

  let data: {
    status?: boolean;
    message?: string;
    data?: {
      status?: string;
      reference?: string;
      amount?: number;
      gateway_response?: string;
    };
  };

  try {
    data = await response.json();
  } catch {
    return NextResponse.json({ error: "Paystack returned an unreadable response." }, { status: 502 });
  }

  if (!response.ok || !data.status || !data.data) {
    return NextResponse.json(
      { error: data.message || "Could not verify transaction." },
      { status: 502 }
    );
  }

  const transaction = data.data;
  const orderId = orderIdFromReference(transaction.reference || reference);

  if (!orderId) {
    return NextResponse.json({ error: "This reference does not belong to an order." }, { status: 404 });
  }

  const order = await getOrder(orderId);
  if (!order) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }

  const db = await getDb();

  if (transaction.status !== "success") {
    const outcome = await reconcileFailedPayment(db, {
      reference: String(transaction.reference || reference),
      orderId,
      reason: transaction.gateway_response || "Payment was not completed.",
    });

    return NextResponse.json({
      ok: false,
      order: await getOrder(orderId),
      released: outcome.released,
      note: outcome.released
        ? "The payment did not go through, so the held items are back on sale."
        : undefined,
    });
  }

  const result = await reconcileSuccessfulPayment(db, {
    reference: String(transaction.reference || reference),
    orderId,
    amountMinor: Number(transaction.amount) || 0,
    kind: "verify",
  });

  if (result.outcome === "amount_mismatch") {
    return NextResponse.json({ error: result.note }, { status: 400 });
  }

  if (result.outcome === "needs_review") {
    // Money arrived; the goods did not. Staff will decide what happens next.
    await notifyOnce(db, orderId, "success");
    return NextResponse.json({
      ok: true,
      needsReview: true,
      order: await getOrder(orderId),
      note: result.note,
    });
  }

  if (result.outcome === "in_progress") {
    return NextResponse.json(
      { error: result.note, retry: true },
      { status: 409 }
    );
  }

  await notifyOnce(db, orderId, "success");

  return NextResponse.json({
    ok: true,
    order: await getOrder(orderId),
    alreadyProcessed: result.alreadyProcessed,
  });
}

/**
 * Send the payment email at most once per order.
 *
 * The flag is set with a conditional update so two callbacks arriving
 * together cannot both send.
 */
async function notifyOnce(db: Awaited<ReturnType<typeof getDb>>, orderId: string, kind: "success" | "failure") {
  const orders = db.collection("orders");
  const claim = await orders.updateOne(
    { id: orderId, customerNotified: { $ne: true } },
    { $set: { customerNotified: true } }
  );
  if (claim.modifiedCount !== 1) return;

  const order = await getOrder(orderId);
  if (!order) return;

  try {
    await sendPaymentEmail(order, kind);
  } catch {
    // The order is already correct; a failed email must not fail the payment.
    await orders.updateOne({ id: orderId }, { $set: { customerNotified: false } });
  }
}
