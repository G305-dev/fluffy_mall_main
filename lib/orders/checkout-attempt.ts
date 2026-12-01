/*
 * Checkout attempt: the record that makes placing an order resumable and
 * idempotent.
 *
 * Why this exists
 * ---------------
 * An order is more than one document write:
 *
 *   1. reserve the attempt key (idempotency)
 *   2. write the order
 *   3. take the units, one line at a time
 *   4. write the reservation that owns those units
 *
 * A process that dies between any two of those used to leave units deducted
 * with nothing pointing at them, or a second order for a retried request.
 *
 * The attempt document is written *before* any stock moves and is updated
 * after every step, so recovery always knows where it stopped. Two recovery
 * strategies are supported:
 *
 *   transactional   — steps 2-4 run in one MongoDB transaction. A crash
 *                     aborts the whole thing and a retry starts clean.
 *   resumable       — no transactions available. Each step is idempotent on
 *                     its own (claim keys, conditional updates), the attempt
 *                     records progress, and `resumeCheckout` finishes or
 *                     rolls back from wherever it stopped.
 *
 * Either way the invariant holds: units are only ever held by a reservation,
 * and that reservation points at an order. Nothing is held anonymously.
 */

import { randomUUID } from "crypto";
import { COLLECTIONS } from "@/lib/mongo";
import { lineKey, expiryFor, RESERVATION_TTL_MS, type ReservationLine } from "@/lib/reservations/policy";
import type { ClientSession, Collection, Db } from "mongodb";

export type CheckoutAttemptStatus = "started" | "committed" | "rolling_back" | "rolled_back";

export type CheckoutLineState = {
  productId: string;
  variantId?: string;
  qty: number;
  /** Has the conditional stock deduction been applied for this line? */
  taken: boolean;
  /** Set when the take was applied, for the report and the ledger. */
  before?: number | null;
  after?: number | null;
};

export type CheckoutAttempt = {
  _id: string;
  /** The key the client sent; stable across retries of the same request. */
  checkoutKey: string;
  email: string;
  orderId: string;
  /** Hash of the basket, so a reused key with a different cart is refused. */
  basketHash: string;
  status: CheckoutAttemptStatus;
  lines: CheckoutLineState[];
  /** How the attempt is being carried out. */
  mode: "transactional" | "resumable";
  reservationExpiresAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  lastError?: string | null;
};

function attempts(db: Db): Collection<CheckoutAttempt> {
  return db.collection<CheckoutAttempt>(COLLECTIONS.CHECKOUT_ATTEMPTS);
}

/** One attempt document per checkout key. */
export function attemptIdFor(checkoutKey: string): string {
  return `attempt:${checkoutKey}`;
}

/**
 * Fingerprint the basket so a retry with the same key but a different cart is
 * refused instead of silently returning the wrong order.
 */
export function basketHashFor(lines: ReservationLine[]): string {
  const normalised = [...lines]
    .map((line) => ({
      productId: String(line.productId),
      variantId: line.variantId ? String(line.variantId) : "",
      qty: Number(line.qty),
    }))
    .sort((a, b) => lineKey(a.productId, a.variantId).localeCompare(lineKey(b.productId, b.variantId)));
  return JSON.stringify(normalised);
}

export type BeginAttemptResult =
  | { kind: "new"; attempt: CheckoutAttempt }
  | { kind: "retry"; attempt: CheckoutAttempt }
  | { kind: "in_progress"; attempt: CheckoutAttempt }
  | { kind: "key_reused"; attempt: CheckoutAttempt };

/**
 * Reserve the key for this checkout.
 *
 * A brand-new key creates the attempt. The same key with the same basket is a
 * retry — the caller resumes it rather than starting again. The same key with
 * a different basket is refused, because returning another order would be
 * worse than an error.
 */
export async function beginCheckoutAttempt(
  db: Db,
  options: {
    checkoutKey: string;
    email: string;
    orderId: string;
    lines: ReservationLine[];
    mode: "transactional" | "resumable";
    now?: Date;
  }
): Promise<BeginAttemptResult> {
  const now = options.now || new Date();
  const _id = attemptIdFor(options.checkoutKey);
  const collection = attempts(db);
  const basketHash = basketHashFor(options.lines);

  const existing = await collection.findOne({ _id });

  if (existing) {
    if (existing.basketHash !== basketHash) {
      return { kind: "key_reused", attempt: existing };
    }
    // Recover anything left mid-flight rather than refusing; that is the whole
    // point of recording progress.
    return { kind: "retry", attempt: existing };
  }

  const doc: CheckoutAttempt = {
    _id,
    checkoutKey: options.checkoutKey,
    email: String(options.email || "").trim().toLowerCase(),
    orderId: options.orderId,
    basketHash,
    status: "started",
    lines: normaliseLineStates(options.lines),
    mode: options.mode,
    reservationExpiresAt: null,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };

  try {
    await collection.insertOne(doc);
  } catch (error) {
    // Two requests with the same key raced. Whoever lost adopts the winner.
    if (isDuplicateKey(error)) {
      const winner = await collection.findOne({ _id });
      if (winner) {
        return winner.basketHash === basketHash
          ? { kind: "retry", attempt: winner }
          : { kind: "key_reused", attempt: winner };
      }
    }
    throw error;
  }

  return { kind: "new", attempt: doc };
}

export function normaliseLineStates(lines: ReservationLine[]): CheckoutLineState[] {
  return lines.map((line) => ({
    productId: String(line.productId),
    ...(line.variantId ? { variantId: String(line.variantId) } : {}),
    qty: Number(line.qty),
    taken: false,
    before: null,
    after: null,
  }));
}

/** Record that one line's deduction landed, before moving to the next. */
export async function markLineTaken(
  db: Db,
  attemptId: string,
  line: { productId: string; variantId?: string; qty: number },
  result: { before: number | null; after: number | null },
  session?: ClientSession
): Promise<void> {
  const key = lineKey(line.productId, line.variantId);
  await attempts(db).updateOne(
    { _id: attemptId },
    {
      $set: {
        "lines.$[target].taken": true,
        "lines.$[target].before": result.before,
        "lines.$[target].after": result.after,
        updatedAt: new Date(),
      },
    },
    {
      arrayFilters: [
        {
          "target.productId": line.productId,
          // A standard product's line state has no variantId field at all.
          ...(line.variantId
            ? { "target.variantId": line.variantId }
            : { "target.variantId": { $exists: false } }),
        },
      ],
      session,
    }
  );
  void key;
}

export async function setAttemptStatus(
  db: Db,
  attemptId: string,
  status: CheckoutAttemptStatus,
  patch: Partial<Pick<CheckoutAttempt, "reservationExpiresAt" | "lastError">> = {},
  session?: ClientSession
): Promise<void> {
  await attempts(db).updateOne(
    { _id: attemptId },
    {
      $set: {
        status,
        updatedAt: new Date(),
        ...(patch.reservationExpiresAt !== undefined
          ? { reservationExpiresAt: patch.reservationExpiresAt }
          : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      },
    },
    { session }
  );
}

export async function getCheckoutAttempt(
  db: Db,
  checkoutKey: string
): Promise<CheckoutAttempt | null> {
  return attempts(db).findOne({ _id: attemptIdFor(checkoutKey) });
}

/**
 * Attempts that were started but never finished, and are old enough that the
 * process that began them is gone. Recovery finishes or rolls these back.
 */
export async function findStalledAttempts(
  db: Db,
  options: { olderThanMs?: number; now?: Date; limit?: number } = {}
): Promise<CheckoutAttempt[]> {
  const now = options.now || new Date();
  const cutoff = new Date(now.getTime() - (options.olderThanMs ?? 2 * 60 * 1000));

  return attempts(db)
    .find({
      status: { $in: ["started", "rolling_back"] },
      updatedAt: { $lt: cutoff },
    })
    .sort({ updatedAt: 1 })
    .limit(Math.min(options.limit || 50, 200))
    .toArray();
}

/**
 * A random attempt key. The browser generates one per checkout so that a
 * network retry of that same checkout carries the same key.
 */
export function newCheckoutKey(): string {
  return randomUUID();
}

/** Expiry for a hold taken by this attempt, kept in one place. */
export function holdExpiry(now: Date, ttlMs = RESERVATION_TTL_MS): Date {
  return expiryFor(now, ttlMs);
}

function isDuplicateKey(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000
  );
}
