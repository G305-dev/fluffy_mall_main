import { randomUUID } from "crypto";
import { COLLECTIONS } from "@/lib/mongo";
import { drainPendingMovements, PENDING_FIELD } from "@/lib/stock-movements";
import {
  DELETING_FIELD,
  deletingOn,
  notClaimedFilter,
  revisionFilter,
  revisionOf,
} from "@/lib/inventory/product-touch";
import type { Db } from "mongodb";

const SETTLE_MS = 25;

export type ProductDeleteResult =
  | { status: "deleted" | "missing" }
  | { status: "blocked"; reason: string };

/**
 * Delete only an unused product, while blocking new stock writers.
 *
 * Stock changes and the deletion claim share the product document. The
 * revision CAS means either a stock writer lands first and defeats the claim,
 * or the claim lands first and the writer's notClaimedFilter rejects it. The
 * short settle window lets a checkout that already took stock finish writing
 * its reservation before references are checked.
 */
export async function deleteProductIfUnused(
  db: Db,
  productId: string,
  expectedFilter: Record<string, unknown> = {}
): Promise<ProductDeleteResult> {
  const products = db.collection(COLLECTIONS.PRODUCTS);
  const product = (await products.findOne({ id: productId, ...expectedFilter })) as
    | Record<string, unknown>
    | null;
  if (!product) return { status: "missing" };

  const revision = revisionOf(product);
  const claimId = `admin-delete:${randomUUID()}`;
  const now = new Date();
  const claim = await products.updateOne(
    {
      id: productId,
      ...revisionFilter(revision),
      $and: [expectedFilter, notClaimedFilter(now)],
    },
    { $set: deletingOn(claimId, now, "admin_delete") }
  );
  if (claim.modifiedCount !== 1) {
    return { status: "blocked", reason: "The product changed or is already being removed." };
  }

  const release = async () => {
    await products.updateOne(
      { id: productId, [`${DELETING_FIELD}.batchId`]: claimId },
      { $unset: { [DELETING_FIELD]: "" } }
    );
  };

  try {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    const current = (await products.findOne({ id: productId })) as Record<string, unknown> | null;
    const marker = current?.[DELETING_FIELD] as { batchId?: string } | undefined;
    if (!current || marker?.batchId !== claimId) {
      return { status: "blocked", reason: "The deletion claim expired or was replaced." };
    }
    if (revisionOf(current) !== revision) {
      await release();
      return { status: "blocked", reason: "Stock or product data changed during deletion." };
    }

    const liveReservation = {
      lines: { $elemMatch: { productId } },
      status: { $in: ["active", "consuming", "held"] },
      expiresAt: { $gt: new Date() },
    };
    const [orders, reservations, movements] = await Promise.all([
      db.collection(COLLECTIONS.ORDERS).countDocuments({ "items.productId": productId }),
      db.collection(COLLECTIONS.RESERVATIONS).countDocuments(liveReservation),
      db.collection(COLLECTIONS.MOVEMENTS).countDocuments({ productId }),
    ]);
    if (orders || reservations || movements) {
      await release();
      return {
        status: "blocked",
        reason: "The product has order, active checkout, or stock-history records; keep it for fulfilment and audit.",
      };
    }

    const pending = current[PENDING_FIELD];
    if (Array.isArray(pending) && pending.length) {
      await drainPendingMovements(db, { productId });
      const afterDrain = (await products.findOne({ id: productId })) as Record<string, unknown> | null;
      const remaining = afterDrain?.[PENDING_FIELD];
      if (Array.isArray(remaining) && remaining.length) {
        await release();
        return { status: "blocked", reason: "Pending stock history could not be safely recorded." };
      }
      /*
       * The newly recovered ledger entry is valuable history. Keep the
       * product so staff can inspect it instead of deleting it immediately.
       */
      await release();
      return { status: "blocked", reason: "Pending stock history was recovered; the product was kept for audit." };
    }

    const deleted = await products.deleteOne({
      id: productId,
      ...revisionFilter(revision),
      $and: [
        expectedFilter,
        { [`${DELETING_FIELD}.batchId`]: claimId },
        { [`${DELETING_FIELD}.expiresAt`]: { $gt: new Date() } },
      ],
    });
    if (deleted.deletedCount === 1) return { status: "deleted" };
    await release();
    return { status: "blocked", reason: "The product changed before deletion completed." };
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
}
