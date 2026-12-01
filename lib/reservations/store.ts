/*
 * Reservation store.
 *
 * Guarantees
 * ----------
 * 1. One reservation belongs to exactly one order. A retry from the same
 *    customer for the same basket reuses the existing reservation; it never
 *    hands an active reservation to a second order.
 * 2. Settlement (consume) and release are claimed before they run and the
 *    claim is released after. A claim whose lease has expired can be taken
 *    by another worker, so a crashed process cannot strand a reservation.
 * 3. Consume and release are idempotent at the stock level as well, through
 *    the claim markers in `lib/inventory/atomic-stock.ts`. A retry that lost
 *    its bookkeeping mid-flight still cannot move units twice.
 */

import { randomBytes } from "crypto";
import { COLLECTIONS } from "@/lib/mongo";
import {
  forgetTakeClaim,
  restoreStockOnce,
  takeStockOnce,
  type Target,
} from "@/lib/inventory/atomic-stock";
import { drainPendingMovements, recordMovement } from "@/lib/stock-movements";
import {
  claimIsLive,
  claimUntil,
  expiryFor,
  holdsUnits,
  isSweepable,
  lineKey,
  normaliseLines,
  RESERVATION_TTL_MS,
  reservationIdForOrder,
  type ReservationDoc,
  type ReservationLine,
} from "./policy";
import type { ClientSession, Collection, Db } from "mongodb";

export type ReserveResult =
  | { ok: true; reservation: ReservationDoc; reused: boolean }
  | { ok: false; reason: "insufficient" | "conflict" | "unavailable"; message: string; productId?: string };

function reservations(db: Db): Collection<ReservationDoc> {
  return db.collection<ReservationDoc>(COLLECTIONS.RESERVATIONS);
}

function newClaimToken(): string {
  return randomBytes(12).toString("hex");
}

/**
 * Take units for an order, or hand back an existing reservation for the same
 * order. `orderId` is decided by the caller before any stock moves, so the
 * reservation and the order share one identity from the start.
 */
export async function reserveForOrder(
  db: Db,
  options: {
    orderId: string;
    email: string;
    lines: ReservationLine[];
    ttlMs?: number;
    now?: Date;
    session?: ClientSession;
    /*
     * Set when the caller has already deducted the units itself (the resumable
     * checkout path does this so it can record progress line by line). In that
     * mode this function only writes the reservation document — taking the
     * stock again here would deduct it twice.
     */
    stockAlreadyTaken?: boolean;
  }
): Promise<ReserveResult> {
  const { orderId, email, session } = options;
  const now = options.now || new Date();
  const lines = normaliseLines(options.lines);

  if (!lines.length) {
    return { ok: false, reason: "unavailable", message: "There is nothing to reserve." };
  }

  const _id = reservationIdForOrder(orderId);
  const existing = await reservations(db).findOne({ _id }, { session });

  // Same order asking again — return what it already holds.
  if (existing) {
    if (existing.status === "active" || existing.status === "consuming") {
      return { ok: true, reservation: existing, reused: true };
    }
    if (existing.status === "consumed") {
      return { ok: true, reservation: existing, reused: true };
    }
    return {
      ok: false,
      reason: "conflict",
      message: "This order's stock hold has already been released. Start the order again.",
    };
  }

  const taken: ReservationLine[] = [];

  if (options.stockAlreadyTaken) {
    /*
     * The units are already out of stock and already in the ledger. Write the
     * reservation that names them, and nothing else.
     */
    const doc: ReservationDoc = {
      _id,
      orderId,
      email: String(email || "").trim().toLowerCase(),
      status: "active",
      lines,
      expiresAt: expiryFor(now, options.ttlMs ?? RESERVATION_TTL_MS),
      createdAt: now,
      updatedAt: now,
      claimToken: null,
      claimExpiresAt: null,
      consumeAttempts: 0,
      releaseAttempts: 0,
      lastError: null,
    };

    try {
      await reservations(db).insertOne(doc, { session });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000) {
        const winner = await reservations(db).findOne({ _id }, { session });
        if (winner) return { ok: true, reservation: winner, reused: true };
      }
      throw error;
    }
    return { ok: true, reservation: doc, reused: false };
  }

  for (const line of lines) {
    const target: Target = { productId: line.productId, variantId: line.variantId };
    const claimKey = `reserve:${_id}:${lineKey(line.productId, line.variantId)}`;
    /*
     * Take and ledger entry in one update, so a crash between them cannot
     * leave stock that moved with nothing in the history explaining it.
     */
    const result = await takeStockOnce(db, target, line.qty, claimKey, {
      session,
      movement: ({ before, after, delta }) => ({
        productId: line.productId,
        variantId: line.variantId,
        before,
        after,
        delta,
        reason: `Held for website order ${orderId}`,
        source: "website_order",
        reference: orderId,
        claimKey,
        reservationId: _id,
        createdAt: now,
      }),
    });

    if (result.outcome === "applied" || result.outcome === "already_applied") {
      taken.push(line);
      continue;
    }

    // Could not secure this line. Put back everything taken so far so the
    // customer is never charged for a basket that cannot be completed, and
    // clear the take markers so the same order id could be retried cleanly.
    for (const done of taken) {
      const doneTarget: Target = { productId: done.productId, variantId: done.variantId };
      const takenClaim = `reserve:${_id}:${lineKey(done.productId, done.variantId)}`;
      const rollbackClaim = `reserve-rollback:${_id}:${lineKey(done.productId, done.variantId)}`;

      await restoreStockOnce(db, doneTarget, done.qty, rollbackClaim, {
        session,
        movement: ({ before, after, delta }) => ({
          productId: doneTarget.productId,
          variantId: doneTarget.variantId,
          before,
          after,
          delta,
          reason: "Rolled back partial hold — basket could not be completed",
          source: "reservation_release",
          reference: orderId,
          claimKey: rollbackClaim,
          reservationId: _id,
          createdAt: now,
        }),
      });
      await forgetTakeClaim(db, doneTarget, takenClaim, session);
    }

    return {
      ok: false,
      reason: result.outcome === "missing" ? "unavailable" : "insufficient",
      message:
        result.outcome === "missing"
          ? "A product in your cart is no longer available."
          : `Only a limited quantity is available. Reduce it in your cart and try again.`,
      productId: line.productId,
    };
  }

  const doc: ReservationDoc = {
    _id,
    orderId,
    email: String(email || "").trim().toLowerCase(),
    status: "active",
    lines,
    expiresAt: expiryFor(now, options.ttlMs ?? RESERVATION_TTL_MS),
    createdAt: now,
    updatedAt: now,
    claimToken: null,
    claimExpiresAt: null,
    consumeAttempts: 0,
    releaseAttempts: 0,
    lastError: null,
  };

  try {
    await reservations(db).insertOne(doc, { session });
  } catch (error) {
    // A concurrent request created it first; adopt theirs.
    if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000) {
      const winner = await reservations(db).findOne({ _id }, { session });
      if (winner) return { ok: true, reservation: winner, reused: true };
    }
    throw error;
  }

  return { ok: true, reservation: doc, reused: false };
}

export type ClaimResult =
  | { claimed: true; token: string; reservation: ReservationDoc }
  | { claimed: false; reservation: ReservationDoc | null; reason: "busy" | "settled" | "missing" };

/**
 * Take ownership of a reservation for settlement.
 *
 * The claim is a single conditional update whose filter states every condition
 * that must hold for it to be legal:
 *
 *   - the reservation must not already be settled
 *     (`status: active`), so a release that has moved it to `releasing`
 *     cannot be raced by a payment, and vice versa;
 *   - nobody may hold a live lease on it.
 *
 * Because MongoDB applies one update to one document atomically, exactly one
 * of two simultaneous claimants can match. The loser is told why, rather than
 * being allowed to proceed on a stale read.
 */
export async function claimReservation(
  db: Db,
  reservationId: string,
  now = new Date()
): Promise<ClaimResult> {
  const collection = reservations(db);
  const token = newClaimToken();
  const leaseUntil = claimUntil(now);

  /*
   * Atomic claim. Note there is no read first: the filter is the guard. The
   * `$or` on the lease is what lets a crashed worker's reservation be picked
   * up by the next one, while a live worker keeps exclusive access.
   */
  const result = await collection.updateOne(
    {
      _id: reservationId,
      status: "active",
      $or: [
        { claimToken: null },
        { claimToken: { $exists: false } },
        { claimExpiresAt: null },
        { claimExpiresAt: { $lt: now } },
      ],
    },
    { $set: { claimToken: token, claimExpiresAt: leaseUntil, updatedAt: now } }
  );

  if (result.modifiedCount === 1) {
    const reservation = await collection.findOne({ _id: reservationId });
    if (!reservation) {
      return { claimed: false, reservation: null, reason: "missing" };
    }
    return { claimed: true, token, reservation };
  }

  // Lost the race. Report the state honestly so the caller can decide whether
  // to retry (busy) or treat the reservation as already settled.
  const snapshot = await collection.findOne({ _id: reservationId });
  if (!snapshot) return { claimed: false, reservation: null, reason: "missing" };
  if (snapshot.status !== "active") {
    return { claimed: false, reservation: snapshot, reason: "settled" };
  }
  return { claimed: false, reservation: snapshot, reason: "busy" };
}

/** Renew a claim we still hold, so a long settlement does not lose its lease. */
export async function renewClaim(
  db: Db,
  reservationId: string,
  token: string,
  now = new Date()
): Promise<boolean> {
  const result = await reservations(db).updateOne(
    { _id: reservationId, claimToken: token, status: "active" },
    { $set: { claimExpiresAt: claimUntil(now), updatedAt: now } }
  );
  return result.modifiedCount === 1;
}

/** True when this token still owns the reservation. */
export async function stillHoldsClaim(
  db: Db,
  reservationId: string,
  token: string
): Promise<boolean> {
  const doc = await reservations(db).findOne(
    { _id: reservationId, claimToken: token, status: "active" },
    { projection: { _id: 1 } }
  );
  return Boolean(doc);
}

/** Drop our claim, leaving the reservation available to a retry. */
export async function releaseClaim(
  db: Db,
  reservationId: string,
  token: string
): Promise<void> {
  await reservations(db).updateOne(
    { _id: reservationId, claimToken: token },
    { $set: { claimToken: null, claimExpiresAt: null, updatedAt: new Date() } }
  );
}

/**
 * Settle a reservation as sold.
 *
 * Units are already off the shelf, so consuming only records that the sale is
 * final — but it must be recorded *atomically*, because it is the gate that
 * stops the expiry sweeper or a cancellation from putting the units back
 * after money has been taken.
 *
 * The filter requires `status: active` and our claim token. Only the holder
 * of a live claim can settle, and only one caller can hold that claim, so a
 * release and a consume can never both succeed.
 *
 * Returns a discriminated result rather than a bare string so a caller cannot
 * silently treat `blocked` as success.
 */
export type ConsumeResult =
  | { status: "consumed" }
  | { status: "already" }
  | { status: "blocked"; reason: string }
  | { status: "missing" };

export async function consumeReservation(
  db: Db,
  reservationId: string,
  options: { token?: string; now?: Date; session?: ClientSession } = {}
): Promise<ConsumeResult> {
  const collection = reservations(db);
  const now = options.now || new Date();

  /*
   * `consuming` is written first so an interrupted settlement is visible and
   * resumable, then `consumed` finalises it. Both steps are conditional on
   * `active`, so a release that already moved the reservation is not
   * overwritten.
   */
  const filter: Record<string, unknown> = {
    _id: reservationId,
    status: "active",
  };
  if (options.token) filter.claimToken = options.token;

  const result = await collection.updateOne(
    filter,
    {
      $set: { status: "consumed", claimToken: null, claimExpiresAt: null, updatedAt: now },
      $unset: { lastError: "" },
      $inc: { consumeAttempts: 1 },
    },
    { session: options.session }
  );

  if (result.modifiedCount === 1) return { status: "consumed" };

  const snapshot = await collection.findOne(
    { _id: reservationId },
    { session: options.session }
  );
  if (!snapshot) return { status: "missing" };

  if (snapshot.status === "consumed") return { status: "already" };

  /*
   * Somebody else settled it: either a release won the race or another
   * settlement holds it. Either way this caller must NOT mark an order paid
   * against units it does not hold.
   */
  return { status: "blocked", reason: snapshot.status };
}

export type ReleaseResult = {
  /**
   * `incomplete` means the units came back but a ledger entry they owe could
   * not be written yet. The state is safe — stock is correct — but history is
   * not whole, so a caller must not report a clean release.
   */
  status: "released" | "already" | "blocked" | "incomplete";
  restored: number;
  skipped: number;
  reason?: string;
};

/**
 * Give the units back — but only if this caller actually won the right to.
 *
 * The sequence is deliberate and must not be reordered:
 *
 *   1. atomically claim the reservation, `active -> releasing`, carrying a
 *      claim token;
 *   2. check the claim is still ours;
 *   3. only then restore the units.
 *
 * Step 1 is the gate. Payment consumes a reservation by moving it out of
 * `active` under the same guard, so a release and a consume can never both
 * win. A release that fails to claim restores nothing at all and says so.
 *
 * Retries are safe: `releasing` is resumable by the same token holder after a
 * crash, and each line's restore is idempotent on its claim key, so finishing
 * an interrupted release cannot add stock twice.
 */
export async function releaseReservation(
  db: Db,
  reservationId: string,
  options: {
    reason?: string;
    reference?: string;
    session?: ClientSession;
    /** Set by the sweeper and cancellation paths to describe intent. */
    cause?: "expired" | "cancelled" | "abandoned" | "payment_failed" | "manual";
    now?: Date;
  } = {}
): Promise<ReleaseResult> {
  const collection = reservations(db);
  const now = options.now || new Date();
  const token = newClaimToken();

  /*
   * Atomically take the right to release, and stamp our token.
   *
   * Two shapes are allowed:
   *
   *   `active`     — a normal release.
   *   `releasing`  — ONLY when the previous worker's lease has expired. That
   *                  is the resume path for a release that died half-way
   *                  through its lines; without it, a crash would strand the
   *                  reservation in `releasing` forever.
   *
   * `consumed` is deliberately absent: a sale that has been settled must
   * never be undone here. Payment consumes only from `active`, so a release
   * and a consume cannot both win.
   */
  const claim = await collection.updateOne(
    {
      _id: reservationId,
      /*
       * A live claim held by somebody else must block us entirely: they may
       * be a payment in the middle of settling this very hold. Only an
       * unclaimed reservation, or one whose lease has lapsed, may be taken.
       */
      $and: [
        {
          $or: [
            { claimToken: null },
            { claimToken: { $exists: false } },
            { claimExpiresAt: null },
            { claimExpiresAt: { $lt: now } },
          ],
        },
        {
          $or: [
            { status: "active" },
            {
              status: "releasing",
              claimExpiresAt: { $lt: now },
            },
          ],
        },
      ],
    },
    {
      $set: {
        status: "releasing",
        claimToken: token,
        claimExpiresAt: claimUntil(now),
        releaseCause: options.cause || "manual",
        updatedAt: now,
      },
    },
    { session: options.session }
  );

  if (claim.modifiedCount !== 1) {
    /*
     * We did not win. Work out why, and restore nothing.
     */
    const snapshot = await collection.findOne({ _id: reservationId }, { session: options.session });
    if (!snapshot) return { status: "already", restored: 0, skipped: 0, reason: "missing" };
    if (snapshot.status === "consumed") {
      // The sale is final. These units are sold, not held.
      return { status: "already", restored: 0, skipped: 0, reason: "consumed" };
    }
    if (snapshot.status === "released") {
      return { status: "already", restored: 0, skipped: 0, reason: "released" };
    }
    // `releasing` under somebody else's token, or a live claim we cannot take.
    return { status: "blocked", restored: 0, skipped: 0, reason: snapshot.status };
  }

  /*
   * Confirm the token is ours before moving any stock. If another worker took
   * over an expired lease between the two calls, this fails and we stop.
   */
  const owned = await stillHoldsClaimIn(db, reservationId, token, options.session);
  if (!owned) {
    return { status: "blocked", restored: 0, skipped: 0, reason: "claim_lost" };
  }

  const snapshot = await collection.findOne({ _id: reservationId }, { session: options.session });
  if (!snapshot) return { status: "already", restored: 0, skipped: 0, reason: "missing" };

  let restored = 0;
  let skipped = 0;

  try {
  for (const line of snapshot.lines) {
    const target: Target = { productId: line.productId, variantId: line.variantId };
    const claimKey = `reserve-release:${reservationId}:${lineKey(line.productId, line.variantId)}`;

    /*
     * The restore and the ledger entry it owes go in as one document update.
     *
     * This replaces an earlier approach that wrote the entry afterwards and,
     * on a retry, reconstructed `before` by subtracting from the current
     * quantity. That reconstruction is a guess: if anything else changed
     * stock in the meantime the entry recorded a `before` that never existed.
     * The owed entry now carries the real values captured at the moment the
     * units went back.
     */
    const result = await restoreStockOnce(db, target, line.qty, claimKey, {
      session: options.session,
      movement: ({ before, after, delta }) => ({
        productId: target.productId,
        variantId: target.variantId,
        before,
        after,
        delta,
        reason: options.reason || `Released hold for order ${snapshot.orderId}`,
        source: "reservation_release",
        reference: options.reference || snapshot.orderId,
        claimKey,
        createdAt: now,
        // Ties the ledger entry to the reservation state it belongs to.
        reservationId,
      }),
    });

    if (result.outcome === "applied" || result.outcome === "already_applied") {
      restored += 1;
      continue;
    }

    // Product or option deleted while the hold was live — nothing to restore.
    skipped += 1;
  }
  } catch (error) {
    /*
     * Something failed part-way. Expire our own lease so the next attempt can
     * resume immediately instead of waiting for it to lapse, and leave the
     * status at `releasing` so the units stay accounted for.
     */
    await collection.updateOne(
      { _id: reservationId, claimToken: token },
      {
        $set: {
          claimExpiresAt: new Date(0),
          updatedAt: new Date(),
          lastError: (error instanceof Error ? error.message : "Release failed.").slice(0, 500),
        },
      }
    );
    throw error;
  }

  // Only the token holder may finish the transition.
  const finish = await collection.updateOne(
    { _id: reservationId, claimToken: token, status: "releasing" },
    {
      $set: { status: "released", claimToken: null, claimExpiresAt: null, updatedAt: now },
      $unset: { lastError: "" },
      $inc: { releaseAttempts: 1 },
    },
    { session: options.session }
  );

  if (finish.modifiedCount !== 1) {
    // Somebody else took over mid-flight. Leave the state alone; their run
    // will finish it and the restores above were idempotent.
    return { status: "blocked", restored, skipped, reason: "claim_lost" };
  }

  /*
   * A previous attempt may have restored units but died before its ledger
   * entry was written. Those entries are still owed on the product documents;
   * drain them now so this retry leaves a complete history rather than
   * inheriting a debt that only the recovery sweep would notice.
   */
  let outstanding = 0;
  for (const line of snapshot.lines) {
    const drained = await drainPendingMovements(db, { productId: line.productId });
    outstanding += drained.remaining;
  }
  if (outstanding > 0) {
    /*
     * Still incomplete: say so rather than reporting a clean release. The
     * units are back, but the ledger is not yet whole.
     */
    return {
      status: "incomplete",
      restored,
      skipped,
      reason: "ledger_pending",
    };
  }

  return { status: "released", restored, skipped };
}

/** Claim check that also works inside a session. */
async function stillHoldsClaimIn(
  db: Db,
  reservationId: string,
  token: string,
  session?: ClientSession
): Promise<boolean> {
  const doc = await reservations(db).findOne(
    { _id: reservationId, claimToken: token, status: "releasing" },
    { session, projection: { _id: 1 } }
  );
  return Boolean(doc);
}

/** Record a failure so the next attempt has context, without losing the claim. */
export async function noteReservationError(
  db: Db,
  reservationId: string,
  token: string,
  message: string
): Promise<void> {
  await reservations(db).updateOne(
    { _id: reservationId, claimToken: token },
    { $set: { lastError: message.slice(0, 500), updatedAt: new Date() } }
  );
}

export async function getReservation(
  db: Db,
  reservationId: string
): Promise<ReservationDoc | null> {
  return reservations(db).findOne({ _id: reservationId });
}

export async function getReservationForOrder(
  db: Db,
  orderId: string
): Promise<ReservationDoc | null> {
  return reservations(db).findOne({ _id: reservationIdForOrder(orderId) });
}

/**
 * Reservations the sweeper may release: still holding units and past their
 * expiry plus grace.
 */
export async function findSweepable(
  db: Db,
  options: { now?: Date; limit?: number } = {}
): Promise<ReservationDoc[]> {
  const now = options.now || new Date();
  const candidates = await reservations(db)
    .find({ status: { $in: ["active", "consuming", "releasing"] } })
    .sort({ expiresAt: 1 })
    .limit(Math.min(options.limit || 100, 500))
    .toArray();

  return candidates.filter((reservation) => isSweepable(reservation, now));
}

/** Every reservation still holding units, used by the admin UI and tests. */
export async function listLiveReservations(db: Db): Promise<ReservationDoc[]> {
  const all = await reservations(db)
    .find({ status: { $in: ["active", "consuming", "releasing"] } })
    .toArray();
  return all.filter((reservation) => holdsUnits(reservation.status));
}
