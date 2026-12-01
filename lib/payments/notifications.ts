import { getOrder } from "@/lib/db";
import { sendPaymentEmail } from "@/lib/email";
import { COLLECTIONS } from "@/lib/mongo";
import type { Db } from "mongodb";

const EMAIL_CLAIM_MS = 5 * 60 * 1000;

/** Send each payment outcome once, with an expiring claim so crashes can retry. */
export async function notifyPaymentOnce(
  db: Db,
  orderId: string,
  kind: "success" | "failure",
): Promise<void> {
  const orders = db.collection(COLLECTIONS.ORDERS);
  const now = new Date();
  const claimPath = `customerNotifications.${kind}.claimUntil`;
  const sentPath = `customerNotifications.${kind}.sentAt`;
  const claimUntil = new Date(now.getTime() + EMAIL_CLAIM_MS);
  const claim = await orders.updateOne(
    {
      id: orderId,
      [sentPath]: { $exists: false },
      $or: [{ [claimPath]: { $exists: false } }, { [claimPath]: { $lte: now } }],
    },
    { $set: { [claimPath]: claimUntil } },
  );
  if (claim.modifiedCount !== 1) return;

  try {
    const order = await getOrder(orderId);
    if (!order) throw new Error(`Order ${orderId} not found for payment email.`);
    if (!await sendPaymentEmail(order, kind)) {
      throw new Error(`Payment ${kind} email could not be delivered.`);
    }
    await orders.updateOne(
      { id: orderId, [claimPath]: claimUntil },
      { $set: { [sentPath]: new Date() }, $unset: { [claimPath]: "" } },
    );
  } catch (error) {
    await orders.updateOne(
      { id: orderId, [claimPath]: claimUntil },
      { $unset: { [claimPath]: "" } },
    );
    console.error(`[email] Could not send ${kind} notification for ${orderId}`, error);
  }
}
