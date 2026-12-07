/*
 * Append-only stock movement ledger.
 *
 * Every quantity change records who/what caused it. Records are never
 * updated or deleted; corrections are new entries.
 *
 * Restores are the dangerous case: a retried release must not add units
 * twice. Each movement carries a `claimKey` that is unique in the ledger, so
 * a duplicate insert is rejected by the database rather than by hope.
 */

import { createHash } from "crypto";
import { COLLECTIONS } from "@/lib/mongo";
import type { Collection, ClientSession, Db } from "mongodb";

/**
 * Where a product records the ledger entries its stock changes owe.
 *
 * Written in the same document update as the quantity change, so the record
 * exists exactly when the change landed. The leading `~` keeps it clear of any
 * real product field.
 */
export const PENDING_FIELD = "~pendingMovements";

export type MovementSource =
  | "adjustment"
  | "pos_sale"
  | "website_order"
  /*
   * Units held for an order that an Admin entered. The hold itself goes through
   * exactly the same placeOrder path as a website basket, which is why it is
   * written as `website_order` and then relabelled at creation — the quantity,
   * before/after and claim key are untouched. Without this the inventory
   * history would tell staff a phone order was a website sale.
   */
  | "admin_order"
  | "import"
  | "reservation_release"
  | "restock";

export type StockMovement = {
  _id: string;
  productId: string;
  variantId?: string;
  before: number | null;
  after: number | null;
  delta: number;
  reason: string;
  source: MovementSource;
  reference?: string;
  actor?: string;
  createdAt: Date;
  claimKey?: string;
  /** Which hold this change belongs to, when it is a hold or a release. */
  reservationId?: string;
};

export type MovementInput = {
  productId: string;
  variantId?: string;
  before: number | null;
  after: number | null;
  delta: number;
  reason: string;
  source: MovementSource;
  reference?: string;
  actor?: string;
  /** Makes the write idempotent. Defaults to a random id. */
  claimKey?: string;
  createdAt?: Date;
  reservationId?: string;
};

export function movementsCollection(db: Db): Collection<StockMovement> {
  return db.collection<StockMovement>("stock_movements");
}

/**
 * Build the exact ledger record for a described change.
 *
 * Callers use this when the record must exist *before* the stock moves, so it
 * can be stored atomically with the change itself rather than hoped for
 * afterwards.
 */
export function movementFrom(input: MovementInput): StockMovement {
  const claimKey = input.claimKey;
  if (!claimKey) throw new Error("A durable movement requires a claim key.");
  return {
    _id: movementIdFor(claimKey),
    productId: input.productId,
    ...(input.variantId ? { variantId: input.variantId } : {}),
    before: input.before,
    after: input.after,
    delta: input.delta === 0 ? 0 : input.delta,
    reason: input.reason,
    source: input.source,
    ...(input.reference ? { reference: input.reference } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    createdAt: input.createdAt || new Date(),
    claimKey,
    ...(input.reservationId ? { reservationId: input.reservationId } : {}),
  };
}

/**
 * Stable id derived from the claim key, so an identical logical movement maps
 * to the same document id and cannot be inserted twice.
 */
export function movementIdFor(claimKey: string): string {
  return createHash("sha256").update(claimKey).digest("hex");
}

/**
 * Record one movement.
 *
 * Returns `{ inserted: false }` when this claim key was already used, which is
 * how a retried release is recognised as already done.
 */
export async function recordMovement(
  db: Db,
  input: MovementInput,
  session?: ClientSession
): Promise<{ inserted: boolean; movement: StockMovement }> {
  const claimKey = input.claimKey;
  const _id = claimKey ? movementIdFor(claimKey) : movementIdFor(`${Date.now()}:${Math.random()}`);

  const movement: StockMovement = {
    _id,
    productId: input.productId,
    ...(input.variantId ? { variantId: input.variantId } : {}),
    before: input.before,
    after: input.after,
    // `before - 0` can produce -0, which breaks equality checks downstream.
    delta: input.delta === 0 ? 0 : input.delta,
    reason: input.reason,
    source: input.source,
    ...(input.reference ? { reference: input.reference } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    createdAt: input.createdAt || new Date(),
    ...(claimKey ? { claimKey } : {}),
    ...(input.reservationId ? { reservationId: input.reservationId } : {}),
  };

  try {
    await movementsCollection(db).insertOne(movement, { session });
    return { inserted: true, movement };
  } catch (error) {
    if (isDuplicateKey(error)) {
      return { inserted: false, movement };
    }
    throw error;
  }
}

/** Record the movements produced by a list of stock changes. */
export async function recordChanges(
  db: Db,
  changes: Array<MovementInput>,
  session?: ClientSession
): Promise<{ inserted: number; duplicates: number }> {
  let inserted = 0;
  let duplicates = 0;
  for (const change of changes) {
    const result = await recordMovement(db, change, session);
    if (result.inserted) inserted += 1;
    else duplicates += 1;
  }
  return { inserted, duplicates };
}

/**
 * Has this exact logical movement already been recorded?
 * Used to prove a restore happened before retrying it.
 */
export async function movementExists(
  db: Db,
  claimKey: string,
  session?: ClientSession
): Promise<boolean> {
  const doc = await movementsCollection(db).findOne(
    { _id: movementIdFor(claimKey) },
    { session, projection: { _id: 1 } }
  );
  return Boolean(doc);
}

export function isDuplicateKey(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === 11000
  );
}

/**
 * Claim keys.
 *
 * Restores use the reservation or order plus the line, so retrying the same
 * restore maps to the same key. Sales use the order plus the line, so a
 * duplicated payment callback cannot create a second deduction record.
 */
export function reservationReleaseClaim(reservationId: string, productId: string, variantId?: string): string {
  return `reserve-release:${reservationId}:${productId}:${variantId || "default"}`;
}

export function orderConsumeClaim(orderId: string, productId: string, variantId?: string): string {
  return `order-consume:${orderId}:${productId}:${variantId || "default"}`;
}

export function adjustmentClaim(adjustmentId: string, productId: string, variantId?: string): string {
  return `adjust:${adjustmentId}:${productId}:${variantId || "default"}`;
}

/** Newest-first history for the admin ledger screen. */
export async function listMovements(
  db: Db,
  options: {
    productId?: string;
    source?: MovementSource;
    limit?: number;
    before?: Date;
  } = {}
): Promise<StockMovement[]> {
  const filter: Record<string, unknown> = {};
  if (options.productId) filter.productId = options.productId;
  if (options.source) filter.source = options.source;
  if (options.before) filter.createdAt = { $lt: options.before };

  return movementsCollection(db)
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(options.limit || 50, 1), 500))
    .toArray();
}

/** Count movements, used by setup checks and tests. */
export async function countMovements(
  db: Db,
  filter: Record<string, unknown> = {}
): Promise<number> {
  return movementsCollection(db).countDocuments(filter);
}

/* ------------------------------------------------------------------ *
 * Replaying ledger entries owed by a stock change
 * ------------------------------------------------------------------ */

/**
 * Write the ledger entries a product document still owes.
 *
 * The `~pendingMovements` array on a product is written in the *same* update
 * as the quantity change, so it exists exactly when a change landed. It holds
 * the real `before`, `after` and `delta` from the instant of the change.
 *
 * This drains that array. Two things make it safe:
 *
 *  - entries are inserted with the id derived from their claim key, so a
 *    replay after a partial run cannot double-write;
 *  - an entry is only removed from the array *after* its insert is known to
 *    have landed, and removal is by its own id, so a concurrent drainer that
 *    already removed it causes no harm.
 *
 * The values replayed are the stored ones. They are never recomputed from
 * current stock, because by now other changes may have intervened and doing
 * so would attribute another change's delta to this claim.
 */
export async function drainPendingMovements(
  db: Db,
  options: { productId?: string; limit?: number } = {}
): Promise<{ drained: number; failed: number; remaining: number }> {
  const products = db.collection(COLLECTIONS.PRODUCTS);
  const filter: Record<string, unknown> = {
    [PENDING_FIELD]: { $exists: true, $ne: [] },
  };
  if (options.productId) filter.id = options.productId;

  const docs = (await products
    .find(filter, { projection: { id: 1, [PENDING_FIELD]: 1 } })
    .limit(Math.min(options.limit || 200, 1000))
    .toArray()) as Array<Record<string, unknown>>;

  let drained = 0;
  let failed = 0;

  for (const doc of docs) {
    const owed = (doc[PENDING_FIELD] as StockMovement[] | undefined) || [];
    for (const movement of owed) {
      try {
        await movementsCollection(db).insertOne(movement);
        drained += 1;
      } catch (error) {
        if (!isDuplicateKey(error)) {
          failed += 1;
          continue;
        }
        // Already written by a previous run; fall through to the removal.
      }
      /*
       * Remove only after the entry is durable. Pulling first and inserting
       * second would let a crash in between lose the entry entirely.
       */
      await products.updateOne(
        { id: doc.id as string },
        { $pull: { [PENDING_FIELD]: { _id: movement._id } } } as Record<string, unknown>
      );
    }
  }

  const remaining = await countOwedMovements(db, options.productId);
  return { drained, failed, remaining };
}

/** How many ledger entries are still owed across the catalogue. */
export async function countOwedMovements(db: Db, productId?: string): Promise<number> {
  const filter: Record<string, unknown> = { [PENDING_FIELD]: { $exists: true, $ne: [] } };
  if (productId) filter.id = productId;
  const docs = (await db
    .collection(COLLECTIONS.PRODUCTS)
    .find(filter, { projection: { [PENDING_FIELD]: 1 } })
    .toArray()) as Array<Record<string, unknown>>;
  return docs.reduce((total, doc) => total + ((doc[PENDING_FIELD] as unknown[] | undefined)?.length || 0), 0);
}
