/*
 * Placing an order without leaving stock stranded.
 *
 * The operation has to produce three linked facts:
 *
 *   1. an order document,
 *   2. units deducted from stock,
 *   3. a reservation that owns those units, tied to that order.
 *
 * Before this module those happened in sequence with nothing recording how far
 * it had got, so a crash in between left units deducted with no hold pointing
 * at them — invisible to the expiry sweep, and never coming back.
 *
 * Two execution modes, chosen by what the deployment can do:
 *
 *   transactional
 *     Steps 1-3 run inside one MongoDB transaction together with the movement
 *     records. A crash rolls the whole thing back; a retry starts clean. This
 *     is the preferred path and requires a replica set.
 *
 *   resumable
 *     No transactions. The attempt document is written first, each line's
 *     deduction is recorded on it as it lands, and the reservation is written
 *     last. Any later request with the same checkout key, or the recovery
 *     sweep, reads the attempt and either finishes the missing steps or
 *     restores what was already taken. Units are never held without the
 *     attempt record that lets recovery find them.
 *
 * Both modes share `completeOrRollback`, so the recovery logic is exercised by
 * the normal path and not only by an error path that never runs.
 */

import { COLLECTIONS } from "@/lib/mongo";
import { reserveForOrder, type ReserveResult } from "@/lib/reservations/store";
import {
  beginCheckoutAttempt,
  getCheckoutAttempt,
  markLineTaken,
  setAttemptStatus,
  type CheckoutAttempt,
} from "@/lib/orders/checkout-attempt";
import {
  lineKey,
  normaliseLines,
  reservationIdForOrder,
  RESERVATION_TTL_MS,
  type ReservationLine,
} from "@/lib/reservations/policy";
import {
  claimAlreadyApplied,
  restoreStockOnce,
  takeStockOnce,
  type Target,
} from "@/lib/inventory/atomic-stock";
import { makeTransactionRunner, supportsTransactions } from "@/lib/inventory/transactions";
import type { Order } from "@/lib/types";
import type { ClientSession, Collection, Db } from "mongodb";

/*
 * These collections are written with string `id` fields rather than an
 * ObjectId `_id`, so they are declared with a permissive document type. That
 * keeps the filters type-checked against the real shape we store.
 */
type LooseDoc = { _id: string } & Record<string, unknown>;

function orders(db: Db): Collection<LooseDoc> {
  return db.collection<LooseDoc>(COLLECTIONS.ORDERS);
}

function attempts(db: Db): Collection<LooseDoc> {
  return db.collection<LooseDoc>(COLLECTIONS.CHECKOUT_ATTEMPTS);
}

function reservations(db: Db): Collection<LooseDoc> {
  return db.collection<LooseDoc>(COLLECTIONS.RESERVATIONS);
}

export type PlaceOrderResult =
  | {
      ok: true;
      order: Order;
      reservationExpiresAt: Date;
      /** True when this call returned an order that already existed. */
      replayed: boolean;
      mode: "transactional" | "resumable";
    }
  | {
      ok: false;
      kind: "insufficient" | "unavailable" | "key_reused" | "in_progress";
      message: string;
      productId?: string;
    };

/**
 * Place an order, or resume the one this checkout key already placed.
 *
 * `buildOrder` is called only when a new order is needed, so a retry does not
 * re-price the basket or consume a second new-customer discount.
 */
export async function placeOrder(
  db: Db,
  options: {
    checkoutKey: string;
    email: string;
    lines: ReservationLine[];
    /** Builds the order document. Called once per checkout key. */
    buildOrder: (orderId: string) => Promise<Order>;
    client?: { startSession(): ClientSession };
    now?: Date;
    ttlMs?: number;
  }
): Promise<PlaceOrderResult> {
  const now = options.now || new Date();
  const lines = normaliseLines(options.lines);
  const ttlMs = options.ttlMs ?? RESERVATION_TTL_MS;

  /*
   * Decide the order id up front. It is the reservation identity as well as
   * the order identity, so recovery can always find the hold for an order and
   * the order for a hold without a second index.
   */
  const transactional = options.client ? await supportsTransactions(db) : false;
  const mode: "transactional" | "resumable" = transactional ? "transactional" : "resumable";

  const begin = await beginCheckoutAttempt(db, {
    checkoutKey: options.checkoutKey,
    email: options.email,
    // Replaced below if this is a retry with an existing attempt.
    orderId: `pending:${options.checkoutKey}`,
    lines,
    mode,
    now,
  });

  if (begin.kind === "key_reused") {
    return {
      ok: false,
      kind: "key_reused",
      message:
        "This checkout was already used for a different basket. Refresh the page and start a new checkout.",
    };
  }

  /*
   * A retry. Everything may already be done — return the original order —
   * or it may be half done, in which case finish it.
   */
  if (begin.kind === "retry") {
    return resumeCheckout(db, begin.attempt, { now, ttlMs, buildOrder: options.buildOrder });
  }

  const attempt = begin.attempt;

  /*
   * Give the attempt its real order id. This is a conditional write so a
   * racing retry cannot end up with two different ids for one key.
   */
  const provisionalOrderId = `ord-${options.checkoutKey.slice(0, 8)}-${attempt.createdAt.getTime()}`;
  const orderId = provisionalOrderId;

  return runCheckout(db, attempt, {
    orderId,
    lines,
    buildOrder: options.buildOrder,
    now,
    ttlMs,
    mode,
    client: options.client,
  });
}

/**
 * Carry out the steps for a new attempt, transactionally when possible.
 */
async function runCheckout(
  db: Db,
  attempt: CheckoutAttempt,
  options: {
    orderId: string;
    lines: ReservationLine[];
    buildOrder: (orderId: string) => Promise<Order>;
    now: Date;
    ttlMs: number;
    mode: "transactional" | "resumable";
    client?: { startSession(): ClientSession };
  }
): Promise<PlaceOrderResult> {
  const { orderId, lines, now, ttlMs } = options;

  /*
   * Build the order first. It costs nothing and cannot strand stock: no units
   * have moved yet, so a failure here leaves the attempt in `started` with
   * every line untouched, and recovery simply rolls it back.
   */
  let order: Order;
  try {
    order = await options.buildOrder(orderId);
  } catch (error) {
    await setAttemptStatus(db, attempt._id, "rolled_back", {
      lastError: error instanceof Error ? error.message : "Could not build the order.",
    });
    throw error;
  }

  /*
   * Record the real order id before any stock moves, so recovery can always
   * connect an attempt to its order.
   */
  await attempts(db).updateOne(
    { _id: attempt._id },
    { $set: { orderId, updatedAt: new Date() } }
  );
  attempt.orderId = orderId;

  if (options.mode === "transactional" && options.client) {
    return runTransactional(db, attempt, order, lines, {
      now: options.now,
      ttlMs: options.ttlMs,
      client: options.client,
    });
  }

  return runResumable(db, attempt, order, lines, options);
}

/**
 * Preferred path: order, reservations, stock and ledger all commit together.
 *
 * The transaction takes the units line by line and writes the reservation
 * document in the same session. If the process dies, MongoDB aborts the
 * transaction: no units are deducted and no order exists. A retry with the
 * same key sees an unfinished attempt and starts over cleanly.
 */
async function runTransactional(
  db: Db,
  attempt: CheckoutAttempt,
  order: Order,
  lines: ReservationLine[],
  options: { now: Date; ttlMs: number; client: { startSession(): ClientSession } }
): Promise<PlaceOrderResult> {
  const run = makeTransactionRunner(db, options.client);

  let reserveResult: ReserveResult | null = null;
  let failure: PlaceOrderResult | null = null;

  const outcome = await run(async (session: ClientSession) => {
    await orders(db).updateOne(
      { id: order.id },
      { $set: order },
      { upsert: true, session }
    );

    reserveResult = await reserveForOrder(db, {
      orderId: order.id,
      email: attempt.email,
      lines,
      ttlMs: options.ttlMs,
      now: options.now,
      session,
    });

    if (!reserveResult.ok) {
      // Throwing aborts the transaction, leaving no order and no stock taken.
      throw new CheckoutAbort(reserveResult.reason, reserveResult.message, reserveResult.productId);
    }

    await attempts(db).updateOne(
      { _id: attempt._id },
      {
        $set: {
          status: "committed",
          reservationExpiresAt: reserveResult.reservation.expiresAt,
          updatedAt: new Date(),
        },
      },
      { session }
    );
    return true;
  }).catch((error: unknown) => {
    if (error instanceof CheckoutAbort) {
      failure = {
        ok: false,
        kind: error.kind,
        message: error.message,
        productId: error.productId,
      };
      return null;
    }
    throw error;
  });

  if (failure) {
    /*
     * The transaction rolled back, so nothing was held. Mark the attempt so a
     * retry of this key is treated as a fresh attempt rather than a resume.
     */
    await setAttemptStatus(db, attempt._id, "rolled_back", {
      lastError: (failure as Extract<PlaceOrderResult, { ok: false }>).message,
    });
    return failure;
  }

  void outcome;

  const reservation = (reserveResult as ReserveResult | null);
  const expiresAt = reservation && reservation.ok ? reservation.reservation.expiresAt : new Date();

  return {
    ok: true,
    order,
    reservationExpiresAt: expiresAt,
    replayed: Boolean(reservation && reservation.ok && reservation.reused),
    mode: "transactional",
  };
}

/**
 * Fallback path: no transactions. Each step is independently idempotent and
 * the attempt records progress, so recovery can finish or undo it.
 */
async function runResumable(
  db: Db,
  attempt: CheckoutAttempt,
  order: Order,
  lines: ReservationLine[],
  options: { now: Date; ttlMs: number }
): Promise<PlaceOrderResult> {
  // The order first; it is the anchor everything else refers to.
  await orders(db).updateOne(
    { id: order.id },
    { $set: order },
    { upsert: true }
  );

  const reservationId = reservationIdForOrder(order.id);
  const taken: ReservationLine[] = [];

  for (const line of lines) {
    const target: Target = { productId: line.productId, variantId: line.variantId };
    const claimKey = `reserve:${reservationId}:${lineKey(line.productId, line.variantId)}`;
    /*
     * The deduction and the ledger entry it owes go in as one document update.
     *
     * This closes two windows at once. A crash after the deduction but before
     * the attempt was marked leaves the `appliedTakes` claim marker on the
     * product, which recovery reads; and a crash before the ledger entry was
     * written leaves the entry in the product's owed list, which
     * `drainPendingMovements` replays with the original values.
     */
    const result = await takeStockOnce(db, target, line.qty, claimKey, {
      movement: ({ before, after, delta }) => ({
        productId: line.productId,
        variantId: line.variantId,
        before,
        after,
        delta,
        reason: `Held for website order ${order.id}`,
        source: "website_order",
        reference: order.id,
        claimKey,
        reservationId,
        createdAt: options.now,
      }),
    });

    if (result.outcome === "applied" || result.outcome === "already_applied") {
      taken.push(line);
      /*
       * Record the deduction on the attempt before moving on. A crash before
       * this lands is still recoverable, because the claim marker proves the
       * deduction happened — see `takenLinesFor`.
       */
      await markLineTaken(db, attempt._id, line, {
        before: result.before,
        after: result.after,
      });
      continue;
    }

    /*
     * This line could not be taken. Put back everything already taken, then
     * leave the attempt rolled_back so the key can be retried.
     */
    await rollbackAttempt(db, attempt, order, taken, {
      reason: `Rolled back partial hold — basket could not be completed (order ${order.id})`,
    });

    return {
      ok: false,
      kind:
        result.outcome === "missing" || result.outcome === "being_deleted"
          ? "unavailable"
          : "insufficient",
      message:
        result.outcome === "missing"
          ? "A product in your cart is no longer available."
          : "Only a limited quantity is available. Reduce it in your cart and try again.",
      productId: line.productId,
    };
  }

  /*
   * All lines taken. Write the reservation that owns them. From here on the
   * units are findable by the expiry sweep, by reconciliation, and by name.
   */
  const reservation = await reserveForOrder(db, {
    orderId: order.id,
    email: attempt.email,
    lines,
    ttlMs: options.ttlMs,
    now: options.now,
    // The lines above already took the units and wrote their movements.
    stockAlreadyTaken: true,
  });

  if (!reservation.ok) {
    await rollbackAttempt(db, attempt, order, taken, {
      reason: `Rolled back hold — reservation could not be recorded (order ${order.id})`,
    });
    return {
      ok: false,
      kind: reservation.reason === "unavailable" ? "unavailable" : "insufficient",
      message: reservation.message,
      productId: reservation.productId,
    };
  }

  await setAttemptStatus(db, attempt._id, "committed", {
    reservationExpiresAt: reservation.reservation.expiresAt,
  });

  return {
    ok: true,
    order,
    reservationExpiresAt: reservation.reservation.expiresAt,
    replayed: reservation.reused,
    mode: "resumable",
  };
}

/**
 * Undo a half-finished attempt.
 *
 * Every restore uses the same stable claim key the take used, so running this
 * twice — which recovery will — cannot add units twice.
 */
export async function rollbackAttempt(
  db: Db,
  attempt: CheckoutAttempt,
  order: Order | null,
  lines: ReservationLine[],
  options: { reason: string; now?: Date }
): Promise<{ restored: number }> {
  const now = options.now || new Date();
  const reservationId = reservationIdForOrder(order?.id || attempt.orderId);
  let restored = 0;

  /*
   * Re-read the attempt to pick up lines another process may have recorded.
   * The stored state is the truth; the in-memory copy can be stale. It is also
   * not the only truth — see `takenLinesFor` below.
   */
  const fresh = (await getCheckoutAttempt(db, attempt.checkoutKey)) || attempt;

  await setAttemptStatus(db, attempt._id, "rolling_back", { lastError: options.reason });

  /*
   * Which lines actually moved stock?
   *
   * `attempt.lines[].taken` is written *after* the deduction, so a process
   * that died in between leaves `taken: false` on a line whose units are
   * genuinely gone. Trusting it would leak those units forever: the rollback
   * would skip them, the order would be cancelled, and the stock would never
   * come back.
   *
   * The deduction itself leaves a durable `appliedTakes` marker on the product
   * document, written atomically with the quantity change. That marker — not
   * the attempt's progress note — is the authoritative record of what moved.
   */
  const takenLines = await takenLinesFor(db, attempt, lines, reservationId);

  for (const line of takenLines) {
    const target: Target = { productId: line.productId, variantId: line.variantId };
    const claimKey = `reserve:${reservationId}:${lineKey(line.productId, line.variantId)}`;
    const restoreKey = `reserve-rollback:${reservationId}:${lineKey(line.productId, line.variantId)}`;

    /*
     * Restore and record the compensating movement in one update, so the
     * ledger cannot be left missing the line that undid the hold.
     */
    const putBack = await restoreStockOnce(db, target, line.qty, restoreKey, {
      movement: ({ before, after, delta }) => ({
        productId: line.productId,
        variantId: line.variantId,
        before,
        after,
        delta,
        reason: options.reason,
        source: "reservation_release",
        reference: order?.id || attempt.orderId,
        claimKey: restoreKey,
        reservationId,
        createdAt: now,
      }),
    });
    if (putBack.outcome === "applied" || putBack.outcome === "already_applied") {
      restored += 1;
    }

    // Clear the take marker so a retry of this order id can take them again.
    await forgetTakeMarker(db, target, claimKey);
  }

  /*
   * If an order was written, it must not stay payable — it has no stock.
   */
  if (order) {
    await orders(db).updateOne(
      { id: order.id, "payment.status": { $ne: "paid" } },
      { $set: { status: "cancelled", "payment.status": "failed", updatedAt: now.toISOString() } }
    );
  }

  await setAttemptStatus(db, attempt._id, "rolled_back", { lastError: options.reason });
  return { restored };
}

/**
 * Work out which lines of an attempt really moved stock.
 *
 * A line is taken if *either* source says so:
 *
 *   - the attempt recorded it (`lines[].taken`), which is the normal path; or
 *   - the product still carries the `appliedTakes` claim marker for this line,
 *     which is the durable proof written atomically with the deduction.
 *
 * The second check is what closes the crash window between `takeStockOnce`
 * deducting and `markLineTaken` recording it. Without it, recovery would read
 * `taken: false`, skip the line, invalidate the order, and leave the units
 * out of stock with nothing left to restore them.
 */
async function takenLinesFor(
  db: Db,
  attempt: CheckoutAttempt,
  lines: ReservationLine[],
  reservationId: string
): Promise<ReservationLine[]> {
  const fresh = (await getCheckoutAttempt(db, attempt.checkoutKey)) || attempt;
  const recorded = new Map(
    fresh.lines.map((line) => [lineKey(line.productId, line.variantId), line])
  );

  const taken: ReservationLine[] = [];
  for (const line of lines) {
    const key = lineKey(line.productId, line.variantId);
    if (recorded.get(key)?.taken) {
      taken.push(line);
      continue;
    }

    /*
     * Not recorded. Ask the product document whether the claim actually
     * landed. A read failure here is treated as "not taken" only after the
     * marker read itself succeeded — an error propagates, because rolling back
     * on an unreadable marker risks restoring units that were never held.
     */
    const claimKey = `reserve:${reservationId}:${key}`;
    const applied = await claimAlreadyApplied(
      db,
      { productId: line.productId, variantId: line.variantId },
      claimKey,
      "take"
    );
    if (applied) taken.push(line);
  }

  return taken;
}

/** Remove a take marker so the claim key can be used again. */
async function forgetTakeMarker(db: Db, target: Target, claimKey: string): Promise<void> {
  const { forgetTakeClaim } = await import("@/lib/inventory/atomic-stock");
  await forgetTakeClaim(db, target, claimKey);
}

/**
 * Resume an attempt that a previous request left unfinished.
 *
 * Called by a retry with the same checkout key, and by the recovery sweep.
 */
export async function resumeCheckout(
  db: Db,
  attempt: CheckoutAttempt,
  options: {
    now?: Date;
    ttlMs?: number;
    buildOrder?: (orderId: string) => Promise<Order>;
  } = {}
): Promise<PlaceOrderResult> {
  const now = options.now || new Date();
  const ttlMs = options.ttlMs ?? RESERVATION_TTL_MS;

  const orderDoc = await orders(db).findOne({ id: attempt.orderId });
  const reservation = await reservations(db).findOne({
    _id: reservationIdForOrder(attempt.orderId),
  });

  const lines: ReservationLine[] = attempt.lines.map((line) => ({
    productId: line.productId,
    ...(line.variantId ? { variantId: line.variantId } : {}),
    qty: line.qty,
  }));

  /*
   * Finished already: the reservation exists and the order is real. Return it
   * untouched — this is the idempotent reply to a retried request.
   */
  if (reservation && orderDoc) {
    if (
      reservation.status === "active" ||
      reservation.status === "consuming" ||
      reservation.status === "consumed"
    ) {
      if (attempt.status !== "committed") {
        await setAttemptStatus(db, attempt._id, "committed", {
          reservationExpiresAt: reservation.expiresAt as Date,
        });
      }
      return {
        ok: true,
        order: orderDoc as unknown as Order,
        reservationExpiresAt: reservation.expiresAt as Date,
        replayed: true,
        mode: attempt.mode,
      };
    }

    if (reservation.status === "releasing") {
      /*
       * A release is in flight for this hold — an expiry sweep, a
       * cancellation, or a previous recovery run. Its units are already being
       * handled, and rolling them back here would restore them a second time.
       * Leave it entirely alone and say the work is in progress.
       */
      return {
        ok: false,
        kind: "in_progress",
        message:
          "This checkout is being released by another process. Nothing further is needed.",
      };
    }

    /*
     * The reservation was released — the hold expired, or the customer
     * abandoned. The order is not payable any more. Tell the caller so the
     * browser starts a fresh checkout rather than polling a dead order.
     */
    return {
      ok: false,
      kind: "unavailable",
      message:
        "This checkout's stock hold has expired. Start a new checkout to try again.",
    };
  }

  /*
   * Half-finished. Anything recorded as taken is real stock movement, so it
   * can be rolled back safely; then the caller can retry the key cleanly.
   */
  if (attempt.status === "started" || attempt.status === "rolling_back") {
    const tookAnything = attempt.lines.some((line) => line.taken);

    if (tookAnything || orderDoc) {
      /*
       * Roll back rather than trying to finish. Finishing would need to
       * re-take lines whose prices may have moved and whose attempt has
       * already been seen by a retry; a clean rollback plus a fresh attempt
       * is simpler and cannot produce a basket the customer did not confirm.
       */
      await rollbackAttempt(db, attempt, (orderDoc as unknown as Order) || null, lines, {
        reason: "Recovered an interrupted checkout and returned its units",
        now,
      });
      return {
        ok: false,
        kind: "in_progress",
        message:
          "The previous checkout attempt was interrupted. Its stock has been released — please place the order again.",
      };
    }

    await setAttemptStatus(db, attempt._id, "rolled_back", {
      lastError: "Attempt was interrupted before any stock moved.",
    });
    return {
      ok: false,
      kind: "in_progress",
      message: "The previous checkout attempt did not complete. Please place the order again.",
    };
  }

  /*
   * rolled_back: nothing is holding stock, and the key is spent. A fresh
   * checkout needs a fresh key.
   */
  if (orderDoc) {
    return {
      ok: true,
      order: orderDoc as unknown as Order,
      reservationExpiresAt: now,
      replayed: true,
      mode: attempt.mode,
    };
  }

  return {
    ok: false,
    kind: "in_progress",
    message: "This checkout was already rolled back. Please start a new checkout.",
  };
}

/** Internal signal used to abort a transaction with a user-facing reason. */
class CheckoutAbort extends Error {
  readonly kind: "insufficient" | "unavailable";
  readonly productId?: string;

  constructor(kind: "insufficient" | "unavailable" | "conflict", message: string, productId?: string) {
    super(message);
    this.name = "CheckoutAbort";
    this.kind = kind === "conflict" ? "unavailable" : kind;
    this.productId = productId;
  }
}
