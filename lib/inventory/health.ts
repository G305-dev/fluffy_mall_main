/*
 * What "the inventory is healthy" means, in one place.
 *
 * Separated from the script so the rule can be tested: the exit code of
 * `npm run inventory:verify` is a deploy gate, and a gate that says "fine"
 * while an unfinished checkout is sitting in the database is worse than no
 * gate at all.
 */

import type { Db } from "mongodb";
import { COLLECTIONS } from "@/lib/mongo";
import { listUnfinishedBatches, type ImportBatch } from "@/lib/inventory/import-runner";
import { countOwedMovements } from "@/lib/stock-movements";

export type InventoryHealth = {
  liveHolds: number;
  overdueHolds: number;
  stuckEvents: number;
  needsReview: number;
  awaitingRefund: number;
  movements: number;
  stalledCheckouts: number;
  unfinishedImports: number;
  orphanedHolds: number;
  owedMovements: number;
  productsMidImport: number;
  /** Any condition that means "run recovery before using this deployment". */
  needsRecovery: boolean;
  /** Conditions that are wrong but do not block a deploy by themselves. */
  warnings: string[];
};

export async function checkInventoryHealth(
  db: Db,
  options: { now?: Date; stalledAfterMs?: number } = {}
): Promise<InventoryHealth> {
  const now = options.now || new Date();
  const stalledAfterMs = options.stalledAfterMs ?? 2 * 60 * 1000;

  const holds = await db.collection(COLLECTIONS.RESERVATIONS).find({}).toArray();
  const live = holds.filter((entry) => entry.status === "active");
  const overdue = live.filter((entry) => new Date(entry.expiresAt).getTime() < now.getTime());

  const events = await db.collection(COLLECTIONS.PAYMENT_EVENTS).find({}).toArray();
  const stuckEvents = events.filter((entry) => entry.status === "processing");
  const abandonedEvents = stuckEvents.filter(
    (entry) => entry.claimExpiresAt && new Date(entry.claimExpiresAt).getTime() < now.getTime()
  );

  const orders = await db.collection(COLLECTIONS.ORDERS).find({}).toArray();
  const needsReview = orders.filter((order) => order.status === "needs_review");
  const awaitingRefund = orders.filter(
    (order) => order.refund && order.refund.status === "awaiting_staff"
  );

  const movements = await db.collection(COLLECTIONS.MOVEMENTS).countDocuments({});

  const stalledCheckouts = await db
    .collection(COLLECTIONS.CHECKOUT_ATTEMPTS)
    .find({
      status: { $in: ["started", "rolling_back"] },
      updatedAt: { $lt: new Date(now.getTime() - stalledAfterMs) },
    })
    .toArray();

  const unfinishedImports = await listUnfinishedBatches(db);

  /*
   * Holds whose owning order does not exist. The checkout state machine exists
   * to make this impossible, so it is reported as a hard failure: units are
   * held by nothing.
   */
  const orderIds = new Set(orders.map((order) => order.id));
  const orphanedHolds = live.filter((entry) => !orderIds.has(entry.orderId));

  const owedMovements = await countOwedMovements(db);

  const stamped = await db
    .collection(COLLECTIONS.PRODUCTS)
    .find({ "~importStamp": { $exists: true, $ne: null } }, { projection: { id: 1 } })
    .toArray();

  const warnings: string[] = [];
  if (overdue.length) warnings.push("Some holds are past their expiry — the sweep may not be running.");

  return {
    liveHolds: live.length,
    overdueHolds: overdue.length,
    stuckEvents: stuckEvents.length,
    needsReview: needsReview.length,
    awaitingRefund: awaitingRefund.length,
    movements,
    stalledCheckouts: stalledCheckouts.length,
    unfinishedImports: unfinishedImports.length,
    orphanedHolds: orphanedHolds.length,
    owedMovements,
    productsMidImport: stamped.length,
    needsRecovery:
      orphanedHolds.length > 0 ||
      unfinishedImports.length > 0 ||
      stalledCheckouts.length > 0 ||
      owedMovements > 0 ||
      stamped.length > 0,
    warnings,
  };
}

export type { ImportBatch };
