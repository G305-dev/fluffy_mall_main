import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getDb } from "@/lib/mongo";
import { getOrder } from "@/lib/db";
import { sendPaymentEmail } from "@/lib/email";
import { orderIdFromReference } from "@/lib/payments/reference";
import {
  reconcileFailedPayment,
  reconcileSuccessfulPayment,
} from "@/lib/payments/reconcile";

/*
 * Paystack webhook.
 *
 * The body is used exactly as received for the signature: re-serialising it
 * would change the bytes and break verification.
 *
 * Every accepted event goes through the same reconciler as the verify route,
 * so a webhook and a browser verification arriving together, or a retry
 * arriving hours later, settle the order once.
 *
 * Paystack expects a 200 for anything it has delivered. Returning 200 for an
 * event we cannot act on stops it retrying forever.
 */

const ACCEPTED_EVENTS = new Set(["charge.success", "charge.failed"]);

export async function POST(req: NextRequest) {
  const raw = await req.text();
  const secret = process.env.PAYSTACK_SECRET_KEY?.trim();

  if (!secret) {
    // Without a secret there is no way to prove the caller is Paystack.
    return NextResponse.json({ error: "Paystack is not configured." }, { status: 503 });
  }

  const signature = req.headers.get("x-paystack-signature") || "";
  const expected = crypto.createHmac("sha512", secret).update(raw).digest("hex");

  const signatureBuffer = Buffer.from(signature, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  const valid =
    signatureBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(signatureBuffer, expectedBuffer);

  if (!valid) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: { event?: string; data?: { reference?: string; amount?: number; status?: string } };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  const eventName = String(event?.event || "");
  if (!ACCEPTED_EVENTS.has(eventName)) {
    return NextResponse.json({ received: true, ignored: true });
  }

  const reference = String(event?.data?.reference || "").trim();
  const orderId = orderIdFromReference(reference);
  if (!orderId) {
    return NextResponse.json({ received: true, ignored: true });
  }

  const order = await getOrder(orderId);
  if (!order) {
    return NextResponse.json({ received: true, ignored: true });
  }

  const db = await getDb();

  try {
    if (eventName === "charge.success") {
      const result = await reconcileSuccessfulPayment(db, {
        reference,
        orderId,
        amountMinor: Number(event?.data?.amount) || 0,
        kind: "charge.success",
      });

      if (result.outcome === "paid" || result.outcome === "needs_review") {
        await notifyOnce(db, orderId, "success");
      } else if (result.outcome === "amount_mismatch") {
        console.warn(`[paystack] amount mismatch for ${orderId}: ${result.note}`);
      }

      return NextResponse.json({ received: true, outcome: result.outcome });
    }

    const outcome = await reconcileFailedPayment(db, {
      reference,
      orderId,
      reason: "Paystack reported a failed charge.",
    });
    if (outcome.released) {
      await notifyOnce(db, orderId, "failure");
    }
    return NextResponse.json({ received: true, outcome: outcome.outcome });
  } catch (error) {
    /*
     * A genuine failure (not a business outcome) is reported as 500 so
     * Paystack retries. The event document records the failure, and the next
     * delivery resumes the work.
     */
    console.error("[paystack] webhook processing failed", error);
    return NextResponse.json({ error: "Processing failed; retry." }, { status: 500 });
  }
}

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
    await orders.updateOne({ id: orderId }, { $set: { customerNotified: false } });
  }
}
