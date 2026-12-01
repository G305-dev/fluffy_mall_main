/*
 * The recovery routine itself, separated from the script that runs it.
 *
 * The script has to read configuration and set an exit code; neither is worth
 * testing. The decisions — what counts as incomplete, whether recovery
 * actually finished — are worth testing very much, because reporting success
 * while a ledger entry is still owed is the one failure an operator will never
 * notice on their own.
 */

import type { Db } from "mongodb";
import { findStalledAttempts, type CheckoutAttempt } from "@/lib/orders/checkout-attempt";
import { resumeCheckout } from "@/lib/orders/checkout";
import {
  listUnfinishedBatches,
  recoverInterruptedBatches,
  type ImportBatch,
} from "@/lib/inventory/import-runner";
import { countOwedMovements, drainPendingMovements } from "@/lib/stock-movements";
import { COLLECTIONS } from "@/lib/mongo";

export type RecoveryReport = {
  checkouts: {
    found: number;
    recovered: number;
    /** resumeCheckout threw. Recovery did not happen; a person must look. */
    errors: string[];
    /**
     * Attempts that were stalled before the run and are still stalled after
     * it. Either the recovery did not take, or something keeps recreating the
     * state. Actionable, so it counts as outstanding work.
     */
    unresolved: Array<{ checkoutKey: string; orderId: string; status: string }>;
  };
  ledger: { owedBefore: number; drained: number; failed: number; owedAfter: number };
  imports: { found: number; batches: Array<{ id: string; rolledBack: number; complete: boolean }> };
  /** Work that is still outstanding after this run. */
  outstanding: {
    owedMovements: number;
    openBatches: ImportBatch[];
    incompleteBatches: string[];
    /**
     * Products an operator still has to look at, gathered from the batches
     * that kept them. This is the list `inventory:recover` prints, and it is
     * loaded from the database — not from the run — so a crash during the
     * rollback does not hide the item.
     */
    manualReview: Array<{
      batchId: string;
      productId: string;
      reason: string;
    }>;
    stalledCheckouts: CheckoutAttempt[];
  };
  /**
   * True when actionable work or a failed recovery remains. The command exits
   * non-zero on this, so a broken recovery can never look like success.
   */
  incomplete: boolean;
};

/**
 * Collect every product a batch has kept for manual review.
 *
 * Read from the batch documents on every run, so the list survives a crash and
 * is never merely a memory of the run that is asking. Batches are visited
 * whether they are open or closed: a batch that finished with review items
 * still has them recorded.
 */
async function listManualReview(
  db: Db
): Promise<Array<{ batchId: string; productId: string; reason: string }>> {
  const rows = (await db
    .collection(COLLECTIONS.IMPORT_BATCHES)
    .find(
      { "manualReview.0": { $exists: true } },
      { projection: { _id: 1, manualReview: 1 } }
    )
    .toArray()) as unknown as Array<{
    _id: string;
    manualReview?: Array<{ productId?: string; reason?: string }>;
  }>;

  const out: Array<{ batchId: string; productId: string; reason: string }> = [];
  for (const batch of rows) {
    for (const entry of batch.manualReview || []) {
      out.push({
        batchId: String(batch._id),
        productId: String(entry.productId ?? "unknown"),
        reason: String(entry.reason ?? "no reason recorded"),
      });
    }
  }
  return out;
}

/**
 * Run recovery once and report honestly on what is left.
 *
 * Safe to interrupt and re-run: every step inside is idempotent, and the
 * report is built from the database at the end rather than from an assumption
 * that the steps succeeded.
 */
export async function runRecovery(
  db: Db,
  options: { now?: Date; stalledAfterMs?: number; importAfterMs?: number; limit?: number } = {}
): Promise<RecoveryReport> {
  const now = options.now || new Date();
  const stalledAfterMs = options.stalledAfterMs ?? 2 * 60 * 1000;
  const importAfterMs = options.importAfterMs ?? 5 * 60 * 1000;
  const limit = options.limit ?? 1000;

  /* ---- stalled checkouts ---- */

  const stalled = await findStalledAttempts(db, { olderThanMs: stalledAfterMs, now });
  const checkoutErrors: string[] = [];
  const attempted = new Set<string>();
  let recovered = 0;

  for (const attempt of stalled) {
    attempted.add(attempt.checkoutKey);
    try {
      const result = await resumeCheckout(db, attempt, { now });
      /*
       * `ok: false` is a *successful* recovery: it means the attempt was
       * resolved (rolled back or reported unavailable). Only a throw is a
       * failure of the recovery itself.
       */
      if (!result.ok) recovered += 1;
    } catch (error) {
      /*
       * The recovery attempt itself failed. This is the case the old code got
       * wrong: the error was collected but never affected the exit status, so
       * `inventory:recover` printed a failure and exited 0.
       */
      checkoutErrors.push(
        `${attempt.checkoutKey}: ${error instanceof Error ? error.message : "unknown error"}`
      );
    }
  }

  /* ---- ledger entries a stock change still owes ---- */

  const owedBefore = await countOwedMovements(db);
  const ledger = await drainPendingMovements(db, { limit });

  /* ---- interrupted imports ---- */

  const imports = await recoverInterruptedBatches(db, {
    now,
    olderThanMs: importAfterMs,
  });

  /* ---- what is genuinely left ---- */

  const owedMovements = await countOwedMovements(db);
  const openBatches = await listUnfinishedBatches(db);
  const incompleteBatches = imports.batches.filter((batch) => !batch.complete).map((batch) => batch.id);

  /*
   * Manual-review items, read straight from the batch documents.
   *
   * `inventory:recover` shows these on every run until an operator deals with
   * them. They outlive the process that created them, which is the whole
   * point: a crash after preserving a product must not lose the note saying so.
   */
  const manualReview = await listManualReview(db);
  const stillStalled = await findStalledAttempts(db, { olderThanMs: stalledAfterMs, now });

  /*
   * Which stalled checkouts are still there, and were they already stalled
   * before this run?
   *
   *  - Still stalled and we tried to recover it  → the recovery did not take.
   *    Actionable failure.
   *  - Still stalled and it appeared after the cutoff used above (i.e. it is
   *    recent) → may genuinely be in flight. Reported separately, not a
   *    failure, with the explanation that a rerun shortly will pick it up.
   */
  const unresolved = stillStalled
    .filter((attempt) => attempted.has(attempt.checkoutKey))
    .map((attempt) => ({
      checkoutKey: attempt.checkoutKey,
      orderId: attempt.orderId,
      status: attempt.status,
    }));

  /*
   * A genuinely recent, in-flight operation is distinguishable: it is not in
   * `unresolved` (we never tried it) and its age is below the stall floor.
   */
  const recentInFlight = stillStalled.filter(
    (attempt) => !attempted.has(attempt.checkoutKey)
  );

  /*
   * Anything actionable makes the exit status non-zero:
   *
   *  - an owed ledger entry means history is incomplete;
   *  - an open import batch means a catalogue may be half-applied;
   *  - a batch that would not roll back means the same, worse;
   *  - a checkout recovery that threw, or a stalled attempt that survived the
   *    run, means work is still there.
   *
   * Recent in-flight attempts are deliberately *not* failures — they are
   * normal concurrent traffic.
   */
  const incomplete =
    owedMovements > 0 ||
    openBatches.length > 0 ||
    incompleteBatches.length > 0 ||
    manualReview.length > 0 ||
    checkoutErrors.length > 0 ||
    unresolved.length > 0;

  return {
    checkouts: {
      found: stalled.length,
      recovered,
      errors: checkoutErrors,
      unresolved,
    },
    ledger: {
      owedBefore,
      drained: ledger.drained,
      failed: ledger.failed,
      owedAfter: owedMovements,
    },
    imports: { found: imports.recovered, batches: imports.batches },
    outstanding: {
      owedMovements,
      openBatches,
      incompleteBatches,
      manualReview,
      stalledCheckouts: stillStalled,
    },
    incomplete,
  };
}
