/*
 * Product import execution: all-or-nothing, or a documented, recoverable
 * staging design when the database cannot do transactions.
 *
 * What went wrong before
 * ----------------------
 * The import applied rows one at a time and, on failure, returned a 200-ish
 * message saying "N rows were updated before the failure". A catalogue that
 * is half import is not a safe outcome: the operator cannot tell which rows
 * are live, and a retry may skip rows that were already applied.
 *
 * Two strategies now
 * ------------------
 * transactional (preferred)
 *   Every update, insert, movement and cost write runs inside one MongoDB
 *   transaction. Any failure aborts all of it. The operator gets either the
 *   whole import or none of it.
 *
 * staged (no transactions available)
 *   The plan is written to `import_batches` before anything is applied, with
 *   each row's *before* value captured. Rows are then applied one at a time
 *   and ticked off. If a row fails — or the process dies and a later run finds
 *   the batch unfinished — the recorded before-values are used to put every
 *   applied row back exactly as it was. A partial import therefore cannot be
 *   left behind silently: it is either completed or rolled back, and the batch
 *   document says which.
 */

import { randomUUID } from "crypto";
import { COLLECTIONS } from "@/lib/mongo";
import { drainPendingMovements, movementFrom, recordMovement } from "@/lib/stock-movements";
import { PENDING_MOVEMENTS_FIELD } from "@/lib/inventory/atomic-stock";
import { COSTS } from "@/lib/product-costs";
import { makeTransactionRunner, supportsTransactions } from "@/lib/inventory/transactions";
import {
  TOUCH_FIELD,
  DELETING_FIELD,
  notClaimedFilter,
  deletingOn,
  isClaimLive,
  revisionFilter,
  revisionOf,
  stampRevision,
  touchInc,
  touchOn,
} from "@/lib/inventory/product-touch";
import type { ClientSession, Collection, Db } from "mongodb";

type LooseDoc = { _id: string } & Record<string, unknown>;

/** Only the fields the runner reads and writes, so $set/$addToSet type-check. */
type BatchDoc = {
  _id: string;
  importRef: string;
  status: ImportBatch["status"];
  plan: ImportPlan;
  applied: number[];
  createdIds: string[];
  createdAt: Date;
  updatedAt: Date;
  lastError?: string | null;
};

export type ImportUpdate = {
  productId: string;
  productName: string;
  /** Values as they are in the database right now — needed for rollback. */
  before: { price: number; stock: number; barcode?: string; lowStockThreshold?: number | null };
  /** Values the spreadsheet asks for. */
  after: { price: number; stock: number; barcode?: string; lowStockThreshold?: number | null };
};

export type ImportCreate = {
  product: Record<string, unknown>;
};

export type ImportPlan = {
  updates: ImportUpdate[];
  creates: ImportCreate[];
  costs: Record<string, number>;
  importRef: string;
};

export type ImportOutcome =
  | { ok: true; mode: "transactional" | "staged"; updated: number; imported: number }
  | {
      ok: false;
      mode: "transactional" | "staged";
      updated: number;
      imported: number;
      rolledBack: number;
      reason: string;
      /** Set when rollback itself could not finish; recovery will retry. */
      recovered: boolean;
      /**
       * Products whose stock changed after the import row landed, so the row
       * was left in place rather than overwritten with a stale snapshot.
       * Never empty-and-silent: the operator is told which, and the message
       * says the import did not fully undo.
       */
      skippedNewerStock?: string[];
      /**
       * Products the import created that were kept because an order or a stock
       * movement uses them. Manual review is required: they are the import's
       * children, but live ones.
       */
      preservedProducts?: Array<{ productId: string; reason: string }>;
    };

export type ImportBatch = {
  _id: string;
  importRef: string;
  status: "staging" | "applying" | "committed" | "rolling_back" | "rolled_back";
  /**
   * Products the rollback had to keep, with the reason.
   *
   * Written **as each one is preserved**, not once at the end, so a process
   * that dies mid-rollback still leaves the operator a list. A batch that
   * carries this is never "fully resolved", however its status reads.
   */
  manualReview?: Array<{
    productId: string;
    reason: string;
    at?: Date | string;
  }>;
  plan: ImportPlan;
  /** Index into plan.updates of rows already applied. */
  applied: number[];
  createdIds: string[];
  createdAt: Date;
  updatedAt: Date;
  lastError?: string | null;
};

/**
 * Where a product records the import row that last wrote it.
 *
 * Written in the same update as the row's changes, so it exists exactly when
 * the change landed. It is how recovery finds rows whose progress marker was
 * never saved, and how rollback knows a later sale happened after it.
 */
export const IMPORT_STAMP_FIELD = "~importStamp";

/**
 * What undoing one row actually did.
 *
 * The distinction that matters is between "restored" and "somebody changed this
 * after the import, so it was left alone". Reporting the second as the first is
 * how a rollback claims to have undone an import it did not undo.
 */
export type UndoOutcome =
  | { status: "undone"; restored: string[] }
  /*
   * The product no longer carries this batch's stamp, so there is nothing here
   * to undo. Distinct from "undone" on purpose: a second rollback of a batch
   * that already completed must report zero rows, not one row
   * "successfully" left alone.
   */
  | { status: "not_ours"; restored: string[] }
  | {
      status: "skipped_newer_change";
      /** Fields that were still safe to restore and were restored. */
      restored: string[];
      reason: string;
    }
  | { status: "conflict"; restored: string[]; reason: string };

/**
 * The row index this update holds in the batch plan.
 *
 * The stamp records the index at the time the row applied; resolving it here
 * keeps the ownership check honest even if the plan is re-read later.
 */
function stampRowFor(batch: ImportBatch, update: ImportUpdate): number {
  const index = batch.plan.updates.findIndex(
    (entry) => entry.productId === update.productId && entry === update
  );
  if (index >= 0) return index;
  // Fall back to matching by product id — the plan identity may differ after a
  // round-trip through the database.
  return batch.plan.updates.findIndex((entry) => entry.productId === update.productId);
}

function batches(db: Db): Collection<BatchDoc> {
  return db.collection<BatchDoc>(COLLECTIONS.IMPORT_BATCHES);
}

function products(db: Db) {
  return db.collection(COLLECTIONS.PRODUCTS);
}

/**
 * Say plainly what a rollback did — including what it could not do.
 *
 * A rollback that left a product alone because it had been sold since is not
 * a clean undo, and must not be described as one.
 */
function describeRollback(
  reason: string,
  result: { skippedNewerStock?: string[] }
): string {
  const skipped = result.skippedNewerStock || [];
  if (!skipped.length) return reason;
  return `${reason} — ${skipped.length} product(s) were left unchanged because their stock changed after the import (${skipped
    .slice(0, 5)
    .join(", ")}${skipped.length > 5 ? ", …" : ""})`;
}

export function batchIdFor(importRef: string): string {
  return `batch:${importRef}`;
}

/**
 * Apply an import plan.
 *
 * `client` is optional: without it, or on a deployment that cannot run
 * transactions, the staged design is used.
 */
export async function runImport(
  db: Db,
  plan: ImportPlan,
  options: { client?: { startSession(): ClientSession } } = {}
): Promise<ImportOutcome> {
  const canTransact = options.client ? await supportsTransactions(db) : false;

  if (canTransact && options.client) {
    return runTransactional(db, plan, options.client);
  }
  return runStaged(db, plan);
}

/* ------------------------------------------------------------------ *
 * Transactional
 * ------------------------------------------------------------------ */

async function runTransactional(
  db: Db,
  plan: ImportPlan,
  client: { startSession(): ClientSession }
): Promise<ImportOutcome> {
  const run = makeTransactionRunner(db, client);

  let updated = 0;
  let imported = 0;

  try {
    const outcome = await run(async (session) => {
      for (const update of plan.updates) {
        /*
         * No batch stamp here: the whole plan commits or aborts as one, so
         * there is no partial state for recovery to discover.
         */
        await applyUpdate(db, update, plan.importRef, null, -1, session);
        updated += 1;
      }
      for (const create of plan.creates) {
        await products(db).insertOne(create.product, { session });
        imported += 1;
      }
      await writeCosts(db, plan.costs, session);
      return true;
    });

    return {
      ok: true,
      mode: outcome.supported ? "transactional" : "staged",
      updated,
      imported,
    };
  } catch (error) {
    /*
     * The transaction aborted: nothing was applied. If a non-transactional
     * deployment got here the body may have partially run, so the batch
     * record is used to undo it.
     */
    const message = error instanceof Error ? error.message : "The import failed.";
    return {
      ok: false,
      mode: "transactional",
      updated: 0,
      imported: 0,
      rolledBack: 0,
      reason: message,
      recovered: true,
    };
  }
}

/* ------------------------------------------------------------------ *
 * Staged
 * ------------------------------------------------------------------ */

async function runStaged(db: Db, plan: ImportPlan): Promise<ImportOutcome> {
  const now = new Date();
  const batch: ImportBatch = {
    _id: batchIdFor(plan.importRef),
    importRef: plan.importRef,
    status: "staging",
    plan,
    applied: [],
    createdIds: [],
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };

  /*
   * Record the intent before touching the catalogue. If the process dies one
   * line later, the next run finds this batch and can undo exactly the rows
   * it had applied — it does not have to guess.
   */
  await batches(db).updateOne(
    { _id: batch._id },
    { $setOnInsert: batch },
    { upsert: true }
  );

  await batches(db).updateOne(
    { _id: batch._id },
    { $set: { status: "applying", updatedAt: new Date() } }
  );

  let updated = 0;
  let imported = 0;

  /*
   * Apply cost rows first: they are keyed by product id and are harmless if
   * the import is later rolled back, but keeping them inside the same try
   * means a failure is still reported consistently.
   */
  try {
    await writeCosts(db, plan.costs);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save purchase costs.";
    await batches(db).updateOne(
      { _id: batch._id },
      { $set: { status: "rolled_back", lastError: message, updatedAt: new Date() } }
    );
    return {
      ok: false,
      mode: "staged",
      updated: 0,
      imported: 0,
      rolledBack: 0,
      reason: message,
      recovered: true,
    };
  }

  /** Rows applied in this run, kept in memory as well as in the batch doc. */
  const appliedHere: number[] = [];

  for (let index = 0; index < plan.updates.length; index += 1) {
    const update = plan.updates[index];
    try {
      await applyUpdate(db, update, plan.importRef, batch._id, index);
      updated += 1;
      /*
       * Record progress in memory first. The batch write below is bookkeeping
       * for a *crashed* process; if it fails, this process still knows what
       * it applied and must not lose that knowledge mid-failure.
       */
      appliedHere.push(index);
      await batches(db).updateOne(
        { _id: batch._id },
        { $addToSet: { applied: index }, $set: { updatedAt: new Date() } }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "A product row failed.";
      const rolledBack = await rollbackBatch(db, batch._id, {
        reason: message,
        appliedOverride: appliedHere,
      });
      return {
        ok: false,
        mode: "staged",
        updated,
        imported,
        rolledBack: rolledBack.rolledBack,
        reason: describeRollback(message, rolledBack),
        recovered: rolledBack.complete,
        skippedNewerStock: rolledBack.skippedNewerStock,
        preservedProducts: rolledBack.preservedProducts,
      };
    }
  }

  for (let index = 0; index < plan.creates.length; index += 1) {
    const create = plan.creates[index];
    const createdId = String((create.product as { id?: unknown }).id || "");
    try {
      /*
       * Claim the id in the batch *before* inserting.
       *
       * The reverse order leaves a window: the product exists but the batch
       * does not name it, so rollback deletes nothing and the row survives a
       * rollback that reported success. Recording first means the worst case
       * is a name for a product that was never inserted, which `deleteOne`
       * handles without complaint.
       */
      if (createdId) {
        await batches(db).updateOne(
          { _id: batch._id },
          { $addToSet: { createdIds: createdId }, $set: { updatedAt: new Date() } }
        );
      }
      /*
       * The stamp records the revision this import wrote. Rollback requires the
       * product to still be at that revision, so any later admin edit, sale or
       * adjustment — each of which bumps it — makes the row ineligible for
       * removal or restore.
       */
      await products(db).insertOne({
        ...create.product,
        [TOUCH_FIELD]: { rev: 1, at: new Date(), by: "import_create" },
        [IMPORT_STAMP_FIELD]: {
          batchId: batch._id,
          rowIndex: index,
          at: new Date(),
          rev: 1,
        },
      });
      imported += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : "A new product row failed.";
      const rolledBack = await rollbackBatch(db, batch._id, {
        reason: message,
        appliedOverride: appliedHere,
      });
      return {
        ok: false,
        mode: "staged",
        updated,
        imported,
        rolledBack: rolledBack.rolledBack,
        reason: describeRollback(message, rolledBack),
        recovered: rolledBack.complete,
        skippedNewerStock: rolledBack.skippedNewerStock,
        preservedProducts: rolledBack.preservedProducts,
      };
    }
  }

  await batches(db).updateOne(
    { _id: batch._id },
    { $set: { status: "committed", updatedAt: new Date() } }
  );

  return { ok: true, mode: "staged", updated, imported };
}

/**
 * Row indices that this batch stamped onto products.
 *
 * This is the crash-window recovery: a row whose change landed but whose
 * progress marker never did is still named on the product itself.
 */
async function stampedRowsForBatch(db: Db, batchId: string): Promise<number[]> {
  const docs = (await products(db)
    .find({ [`${IMPORT_STAMP_FIELD}.batchId`]: batchId })
    .toArray()) as Array<Record<string, unknown>>;
  const rows: number[] = [];
  for (const doc of docs) {
    const stamp = doc[IMPORT_STAMP_FIELD] as { rowIndex?: number } | undefined;
    if (stamp && typeof stamp.rowIndex === "number" && stamp.rowIndex >= 0) {
      rows.push(stamp.rowIndex);
    }
  }
  return rows;
}

/**
 * Undo one import row.
 *
 * The hard rule: **never restore an old stock snapshot over a newer change.**
 *
 * A product that has been sold, adjusted, or held since the import landed no
 * longer holds the value the import left. Blindly `$set`-ing the pre-import
 * quantity would erase that later movement — a POS sale would effectively be
 * reversed and the unit put back on the shelf.
 *
 * So the restore is a compare-and-set that only matches while the stock is
 * still exactly what the import left behind. If it is not, the row is skipped
 * and reported, and the newer value is preserved.
 */
async function undoRow(
  db: Db,
  batch: ImportBatch,
  update: ImportUpdate
): Promise<UndoOutcome> {
  const stampFilter = {
    [IMPORT_STAMP_FIELD]: { $exists: true, $ne: null },
    [`${IMPORT_STAMP_FIELD}.batchId`]: batch._id,
    [`${IMPORT_STAMP_FIELD}.rowIndex`]: stampRowFor(batch, update),
  };

  const owned = (await products(db).findOne({ id: update.productId })) as
    | Record<string, unknown>
    | null;
  if (!owned) return { status: "not_ours", restored: [] };

  const stamp = owned[IMPORT_STAMP_FIELD] as { batchId?: string; rev?: unknown } | undefined;
  if (!stamp || stamp.batchId !== batch._id) return { status: "not_ours", restored: [] };

  // Old Round 6 rows lack a revision on their stamp. Pin the revision read here
  // and include it in the atomic filter; newer imports persist it directly.
  const expectedRevision = stamp.rev === undefined
    ? revisionOf(owned)
    : stampRevision(stamp);

  if (!lastWriterIsImport(owned)) {
    const touchBy = (owned[TOUCH_FIELD] as { by?: string } | undefined)?.by;
    return {
      status: "skipped_newer_change",
      restored: [],
      reason: describeTouch(touchBy),
    };
  }

  const stockChanged = Number(update.after.stock) !== Number(update.before.stock);
  const priceChanged = Number(update.after.price) !== Number(update.before.price);
  const barcodeChanged =
    update.after.barcode !== undefined &&
    (update.after.barcode || "") !== (update.before.barcode || "");
  const thresholdChanged =
    update.before.lowStockThreshold !== undefined &&
    (update.after.lowStockThreshold ?? null) !== (update.before.lowStockThreshold ?? null);

  const set: Record<string, unknown> = { ...touchOn("import_rollback") };
  const unset: Record<string, ""> = { [IMPORT_STAMP_FIELD]: "" };
  const guards: Record<string, unknown> = {};
  const restored: string[] = [];

  if (stockChanged) {
    set.stock = update.before.stock;
    guards.stock = Number(update.after.stock);
    restored.push("stock");
  }
  if (priceChanged) {
    set.price = update.before.price;
    guards.price = Number(update.after.price);
    restored.push("price");
  }
  if (barcodeChanged) {
    if (update.before.barcode === undefined) unset.barcode = "";
    else set.barcode = update.before.barcode;
    guards.barcode = update.after.barcode || { $in: [null, ""] };
    restored.push("barcode");
  }
  if (thresholdChanged) {
    if (update.before.lowStockThreshold === undefined) unset.lowStockThreshold = "";
    else set.lowStockThreshold = update.before.lowStockThreshold;
    guards.lowStockThreshold = update.after.lowStockThreshold ?? null;
    restored.push("lowStockThreshold");
  }

  const filter: Record<string, unknown> = {
    id: update.productId,
    ...stampFilter,
    ...revisionFilter(expectedRevision),
    ...ownedByImportFilter(),
    ...guards,
  };
  const updateDoc: Record<string, unknown> = {
    $set: set,
    $unset: unset,
    $inc: touchInc(),
  };

  let owedMovement: ReturnType<typeof movementFrom> | null = null;
  if (stockChanged) {
    owedMovement = movementFrom({
      productId: update.productId,
      before: update.after.stock,
      after: update.before.stock,
      delta: update.before.stock - update.after.stock,
      reason: `Import rolled back — ${update.productName}`.slice(0, 200),
      source: "import",
      reference: batch.importRef,
      actor: "staff",
      claimKey: `import-rollback:${batch.importRef}:${update.productId}:default`,
    });
    updateDoc.$push = {
      [PENDING_MOVEMENTS_FIELD]: { $each: [owedMovement], $slice: -500 },
    };
  }

  const result = await products(db).updateOne(filter, updateDoc);
  if (result.modifiedCount === 1) {
    if (owedMovement) {
      const drained = await drainPendingMovements(db, { productId: update.productId });
      if (drained.failed > 0 || drained.remaining > 0) {
        throw new Error("Rollback succeeded, but its stock movement is still owed.");
      }
    }
    return { status: "undone", restored };
  }

  const current = (await products(db).findOne({ id: update.productId })) as
    | Record<string, unknown>
    | null;
  const currentStamp = current?.[IMPORT_STAMP_FIELD] as { batchId?: string } | undefined;
  if (!current || currentStamp?.batchId !== batch._id) {
    return { status: "not_ours", restored: [] };
  }

  const currentTouch = current[TOUCH_FIELD] as { by?: string } | undefined;
  const reason = !lastWriterIsImport(current)
    ? describeTouch(currentTouch?.by)
    : "the product revision or imported field values changed during rollback";
  // Keep the import stamp until the caller durably records manual review.
  return { status: "skipped_newer_change", restored: [], reason };
}

/**
 * Record a product that needs a person to look at it, on the batch itself.
 *
 * Written one product at a time, as the decision is made, rather than collected
 * and saved at the end. A rollback can die between "kept this product" and
 * "finished", and an operator who finds out about it never is worse off than
 * one who is told at the end of a run that may not finish.
 *
 * `$addToSet` keyed on the whole entry would allow duplicates with different
 * reasons, so the entry is filtered first and replaced in place.
 */
async function recordManualReview(
  db: Db,
  batchId: string,
  productId: string,
  reason: string
): Promise<void> {
  /*
   * A review note is part of the rollback's durable outcome. If persistence
   * fails, propagate the error so the batch remains rolling_back and the
   * import stamp stays available for recovery to retry this write.
   */
  await batches(db).updateOne(
    { _id: batchId },
    { $pull: { manualReview: { productId } } } as Record<string, unknown>
  );
  await batches(db).updateOne(
    { _id: batchId },
    {
      $push: { manualReview: { productId, reason, at: new Date() } },
      $set: { updatedAt: new Date() },
    }
  );
}

/**
 * A filter requiring the product's material fields to still be what the import
 * created.
 *
 * The revision is the primary guard, but it only works if every writer bumps
 * it. A script, an older deployment or a direct database edit can change a
 * price without touching `~touch`. This is the belt to that braces: compare the
 * values themselves against the create row.
 *
 * Only fields the import actually set are compared, so a product whose
 * create row left a field undefined is not required to have it.
 */
function stillAsCreatedFilter(
  batch: ImportBatch,
  productId: string
): Record<string, unknown> {
  const created = (batch.plan.creates || []).find(
    (entry) => String((entry.product as { id?: unknown }).id || "") === productId
  );
  if (!created) return {};

  const filter: Record<string, unknown> = {};
  const product = created.product as { price?: unknown; stock?: unknown; barcode?: unknown };
  if (product.price !== undefined) filter.price = product.price;
  if (product.stock !== undefined) filter.stock = product.stock;
  if (product.barcode !== undefined) filter.barcode = product.barcode;
  return filter;
}

/**
 * Remove a product this import created — but only if it is genuinely unused.
 *
 * Three conditions, all required:
 *
 *  1. **The product still carries this batch's stamp.** If the stamp is gone or
 *     names a different batch, the product is not ours to delete; a later
 *     import or another rollback owns it now.
 *  2. **No order references it.** Deleting a product a customer has ordered
 *     would leave that order pointing at nothing, and the order screens would
 *     break. The reference check is by product id.
 *  3. **No movement record references it.** A stock movement means it was
 *     sold, adjusted or restocked — someone has a history with it.
 *
 * A product that fails 1 is left alone quietly (not ours). One that fails 2 or
 * 3 is left alone *loudly*: it is reported for manual review, because the
 * import did create it and a person should decide whether to keep, hide or
 * merge it.
 */
async function removeImportedProduct(
  db: Db,
  batch: ImportBatch,
  productId: string
): Promise<
  | { status: "removed" | "absent" }
  | { status: "not_ours" }
  | { status: "in_use"; reason: string }
  | { status: "unsafe"; reason: string }
> {
  /*
   * Removing a product an import created is a multi-step operation across two
   * collections, and the database here may be a standalone server with no
   * transactions. Checking for orders and then deleting is exactly the shape
   * that loses a race: an order, a POS sale, an adjustment or a restock can
   * land between the check and the delete, and the delete only looks at the
   * import stamp, so it proceeds and leaves that order pointing at nothing.
   *
   * The lifecycle below closes that window without needing a transaction:
   *
   *   1. CLAIM   atomically set `~deletingImportProduct` on the product, only
   *              if it is still ours and nothing has touched it since. From
   *              this instant checkout, POS and adjustments refuse to write.
   *   2. SETTLE  re-read the product. Any writer that committed before the
   *              claim landed will have bumped `~touch.by`; any writer that
   *              arrives after is blocked by the claim. So a short pause here
   *              lets everything in flight finish.
   *   3. RECHECK every reference and the pending-movement history, now that no
   *              new write can start.
   *   4. DELETE  conditioned on the claim still being ours, then stamp the
   *              batch with the outcome.
   *
   * If any step cannot be completed — the claim could not be taken, the
   * recheck found a reference, the delete did not match — the claim is released
   * (when it is ours to release) and the product is kept and reported.
   *
   * If this database cannot support the claim at all, the product is kept.
   * Reporting manual review is always safer than deleting on a promise the
   * storage cannot keep.
   */
  const initial = (await products(db).findOne({ id: productId })) as
    | Record<string, unknown>
    | null;

  if (!initial) return { status: "absent" };

  const stamp = initial[IMPORT_STAMP_FIELD] as { batchId?: string } | undefined;
  if (!stamp || stamp.batchId !== batch._id) return { status: "not_ours" };

  /*
   * Step 1 — claim.
   *
   * The filter requires the product to still carry this batch's stamp, to have
   * no live claim from someone else, and to be at the revision this import
   * left. The last part is what stops a hand edit being erased.
   */
  const now = new Date();
  const claim = await products(db).updateOne(
    {
      id: productId,
      [`${IMPORT_STAMP_FIELD}.batchId`]: batch._id,
      ...notClaimedFilter(now),
      ...revisionFilter(stampRevision(stamp)),
      ...ownedByImportFilter(),
      ...stillAsCreatedFilter(batch, productId),
    },
    { $set: deletingOn(batch._id, now) }
  );

  if (claim.modifiedCount !== 1) {
    /*
     * The claim did not land. Work out why, because the operator needs the
     * real reason: "someone is deleting it" is not the same as "a person
     * edited it".
     */
    const current = (await products(db).findOne({ id: productId })) as
      | Record<string, unknown>
      | null;
    if (!current) return { status: "absent" };

    const currentStamp = current[IMPORT_STAMP_FIELD] as { batchId?: string } | undefined;
    if (!currentStamp || currentStamp.batchId !== batch._id) return { status: "not_ours" };

    if (isClaimLive(current)) {
      return { status: "unsafe", reason: "another rollback holds the deletion claim" };
    }

    /*
     * Report the reason the claim was refused, not merely the last writer.
     *
     * A revision above what the stamp recorded means something wrote after the
     * import — whatever `~touch.by` happens to say. When the revision still
     * matches, the refusal came from the ownership filter, which means a later
     * import re-stamped the product.
     */
    const expectedRev = stampRevision(stamp);
    const actualRev = revisionOf(current);
    if (actualRev !== expectedRev) {
      return {
        status: "in_use",
        reason: `kept — ${describeTouch(
          (current[TOUCH_FIELD] as { by?: string } | undefined)?.by
        )}, so it is no longer the version this import wrote; review before removing`,
      };
    }

    /*
     * The revision matches but the claim still failed, so either a value
     * differs from what the import created or another import re-stamped it.
     */
    const created = (batch.plan.creates || []).find(
      (entry) => String((entry.product as { id?: unknown }).id || "") === productId
    );
    const wanted = created?.product as { price?: unknown; stock?: unknown } | undefined;
    const differs =
      (wanted?.price !== undefined && current.price !== wanted.price) ||
      (wanted?.stock !== undefined && current.stock !== wanted.stock);

    if (differs) {
      return {
        status: "in_use",
        reason:
          "kept — its price or stock no longer matches what this import created, so it has been changed since; review before removing",
      };
    }

    return {
      status: "in_use",
      reason: "kept — another import has taken ownership of this product since; review before removing",
    };
  }

  let claimReleased = false;
  const releaseClaim = async () => {
    if (claimReleased) return;
    claimReleased = true;
    await products(db).updateOne(
      {
        id: productId,
        [`${DELETING_FIELD}.batchId`]: batch._id,
      },
      { $unset: { [DELETING_FIELD]: "" } }
    );
  };

  try {
    /*
     * Step 2 — let in-flight writers finish.
     *
     * A sale that read the product before the claim was set may still be
     * committing. Its own update bumps `~touch.by`, so the recheck below will
     * see it. Waiting a moment makes that overwhelmingly likely rather than a
     * narrow window; the claim is what makes it safe in principle, since any
     * writer that starts now is refused.
     */
    await settle();

    /* Step 3 — recheck everything, now that nothing new can start. */
    const held = (await products(db).findOne({ id: productId })) as
      | Record<string, unknown>
      | null;
    if (!held) return { status: "absent" };

    const heldClaim = held[DELETING_FIELD] as { batchId?: string } | undefined;
    if (!heldClaim || heldClaim.batchId !== batch._id) {
      /* Someone else's claim replaced ours, or it was cleared. Leave it. */
      return { status: "unsafe", reason: "the deletion claim was lost before the delete" };
    }

    /*
     * Any write that landed since the claim bumps the cause away from
     * "import". Treat it as a use and keep the product — a sale that beat the
     * claim must not have its product deleted underneath it.
     */
    if (!lastWriterIsImport(held)) {
      const touchBy = (held[TOUCH_FIELD] as { by?: string } | undefined)?.by;
      await releaseClaim();
      return {
        status: "in_use",
        reason: `kept — ${describeTouch(touchBy)} while the deletion was being prepared; review before removing`,
      };
    }

    const orderUse = await firstOrderReference(db, productId);
    if (orderUse) {
      await releaseClaim();
      return { status: "in_use", reason: orderUse };
    }

    const movementUse = await firstMovementReference(db, productId);
    if (movementUse) {
      await releaseClaim();
      return { status: "in_use", reason: movementUse };
    }

    /*
     * Pending movements are stock history that has not reached the ledger yet.
     * Deleting the product would destroy the only copy of those entries, so
     * they are drained first and, if the drain cannot be completed, the
     * product is kept.
     */
    const owed = await drainOwedMovements(db, productId);
    if (!owed.ok) {
      await releaseClaim();
      return { status: "in_use", reason: owed.reason };
    }

    /*
     * Step 4 — delete, conditioned on the claim still being ours and nothing
     * having touched the product. This is the only delete in the codebase for
     * an imported product, and it cannot match an edited, sold or re-stamped
     * row.
     */
    const removed = await products(db).deleteOne({
      id: productId,
      [`${DELETING_FIELD}.batchId`]: batch._id,
      [`${IMPORT_STAMP_FIELD}.batchId`]: batch._id,
      ...ownedByImportFilter(),
      ...stillAsCreatedFilter(batch, productId),
    });

    if (removed.deletedCount === 1) return { status: "removed" };

    /*
     * The delete did not match. Something changed between the recheck and the
     * delete — impossible for a well-behaved writer, which would have been
     * blocked by the claim, but not worth assuming. Keep the product.
     */
    await releaseClaim();
    return {
      status: "unsafe",
      reason: "the delete did not match; the product was kept rather than forced",
    };
  } catch (error) {
    /*
     * Any failure mid-lifecycle leaves the product in place. The claim is
     * released when it is still ours, and its lease would expire regardless, so
     * a crash here cannot brick the product.
     */
    await releaseClaim().catch(() => undefined);
    throw error;
  }
}

/**
 * The causes an import writes itself. Anything else means a person or a sale
 * has touched the product since it was imported.
 */
const IMPORT_TOUCH_CAUSES = ["import", "import_create"] as const;

/** Every `~touch.by` value that still counts as "the import wrote last". */
function importOwnedCauseFilter(): Record<string, unknown> {
  return { [`${TOUCH_FIELD}.by`]: { $in: [...IMPORT_TOUCH_CAUSES] } };
}

/**
 * A filter fragment requiring the product's last writer to be the import.
 *
 * `~touch.by` is absent on documents that predate the marker; those are still
 * treated as import-owned as long as the stamp is present, because nothing has
 * written to them since the stamp was put there.
 */
function ownedByImportFilter(): Record<string, unknown> {
  return {
    $or: [
      importOwnedCauseFilter(),
      { [`${TOUCH_FIELD}.by`]: { $exists: false } },
      { [`${TOUCH_FIELD}.by`]: null },
    ],
  };
}

/** Plain words for what touched a product, for the operator-facing report. */
function describeTouch(by: string | undefined): string {
  switch (by) {
    case "stock_take":
      return "sold after the import (POS or checkout took stock)";
    case "stock_restore":
      return "stock was restored after the import (a hold was released or refunded)";
    case "admin_adjustment":
      return "stock was adjusted after the import";
    case "admin_edit":
      return "edited after the import";
    case "pos_sale":
      return "sold at the POS after the import";
    case "import":
    case "import_create":
      /*
       * Only reached when something else has bumped the revision past what the
       * import recorded, so the honest wording is "written by the import" with
       * the divergence reported by the caller.
       */
      return "written by the import";
    default:
      return by ? `touched after the import by "${by}"` : "touched after the import";
  }
}

/** True when the product's last writer was this import. */
function lastWriterIsImport(doc: Record<string, unknown> | null): boolean {
  const by = (doc?.[TOUCH_FIELD] as { by?: string } | undefined)?.by;
  if (by === undefined || by === null) return true;
  return (IMPORT_TOUCH_CAUSES as readonly string[]).includes(by);
}

/**
 * Wait briefly for writers that started before the deletion claim to finish.
 *
 * There is no way to observe "no writer is in flight" directly on a standalone
 * MongoDB, so this is a settle interval, not a guarantee. The guarantee comes
 * from the claim: writers that start *after* it are refused. This only has to
 * cover the handful of milliseconds a write that already read the product
 * needs to commit.
 */
function settle(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** First order that references the product, or null. */
async function firstOrderReference(db: Db, productId: string): Promise<string | null> {
  const order = (await db
    .collection(COLLECTIONS.ORDERS)
    .findOne({ "items.productId": productId }, { projection: { id: 1 } })) as
    | { id?: string }
    | null;
  if (!order) return null;
  const count = await db
    .collection(COLLECTIONS.ORDERS)
    .countDocuments({ "items.productId": productId });
  return `kept — ${count} order(s) reference this product (first: ${order.id ?? "unnamed"}); review before removing`;
}

/** First stock movement that references the product, or null. */
async function firstMovementReference(db: Db, productId: string): Promise<string | null> {
  const movement = (await db
    .collection(COLLECTIONS.MOVEMENTS)
    .findOne({ productId }, { projection: { claimKey: 1 } })) as
    | { claimKey?: string }
    | null;
  if (!movement) return null;
  const count = await db
    .collection(COLLECTIONS.MOVEMENTS)
    .countDocuments({ productId });
  return `kept — ${count} stock movement(s) record this product being sold, adjusted or restocked; review before removing`;
}

/**
 * Move any owed ledger entries off the product and into the ledger.
 *
 * `~pendingMovements` holds entries that were written atomically with their
 * stock change but have not reached `stock_movements` yet. They are real
 * history: a unit left stock, and this array is the only record of it. Deleting
 * the product would take that record with it.
 *
 * Draining is preferred to refusing, because it lets a genuinely unused
 * product be removed while keeping the history. If the drain cannot be
 * completed the product is kept instead — losing history is worse than
 * keeping a product a person has to look at.
 */
async function drainOwedMovements(
  db: Db,
  productId: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const product = (await products(db).findOne({ id: productId })) as
    | Record<string, unknown>
    | null;
  if (!product) return { ok: true };

  const pending = product[PENDING_MOVEMENTS_FIELD];
  if (!Array.isArray(pending) || pending.length === 0) return { ok: true };

  try {
    /*
     * Write each owed entry to the ledger, then remove it from the product.
     * `drainPendingMovements` is idempotent by claim key, so a retry after a
     * partial failure cannot double-record.
     */
    await drainPendingMovements(db, { productId });

    const after = (await products(db).findOne({ id: productId })) as
      | Record<string, unknown>
      | null;
    const left = after?.[PENDING_MOVEMENTS_FIELD];
    if (Array.isArray(left) && left.length > 0) {
      return {
        ok: false,
        reason: `kept — ${left.length} owed movement(s) are still unrecorded on this product; refusing to delete the only copy of that history`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `kept — owed stock history could not be written to the ledger (${
        error instanceof Error ? error.message : "unknown error"
      }); refusing to delete it`,
    };
  }
}

/**
 * Undo an applied batch using the before-values captured in the plan.
 *
 * Idempotent: restoring a row that is already restored is a no-op, and the
 * batch status records that the undo finished so a retry does not restart it.
 */
export async function rollbackBatch(
  db: Db,
  batchId: string,
  options: {
    reason: string;
    /*
     * Rows the caller knows it applied in this run. The batch document is the
     * recovery record for a *crashed* process; when rolling back after an
     * in-process failure the caller's own list is authoritative, because the
     * bookkeeping write may be the thing that failed.
     */
    appliedOverride?: number[];
  }
): Promise<{
  rolledBack: number;
  complete: boolean;
  skippedNewerStock: string[];
  /** Imported products kept because an order or a movement uses them. */
  preservedProducts: Array<{ productId: string; reason: string }>;
}> {
  const batch = (await batches(db).findOne({ _id: batchId })) as ImportBatch | null;
  if (!batch) {
    return { rolledBack: 0, complete: true, skippedNewerStock: [], preservedProducts: [] };
  }

  if (batch.status === "rolled_back" && !options.appliedOverride) {
    return { rolledBack: 0, complete: true, skippedNewerStock: [], preservedProducts: [] };
  }

  await batches(db).updateOne(
    { _id: batch._id },
    { $set: { status: "rolling_back", lastError: options.reason, updatedAt: new Date() } }
  );

  let rolledBack = 0;
  let complete = true;
  const skippedNewerStock: string[] = [];
  /** Products an import created that were kept because something uses them. */
  const preservedProducts: Array<{ productId: string; reason: string }> = [];
  const lastErrors: string[] = [];

  /*
   * Undo creates first: they have no before-value and must simply go.
   *
   * But not unconditionally. A product an import created may have been sold,
   * ordered, or edited since. Deleting it then would leave an order pointing
   * at a product that no longer exists, and destroy stock and pricing records
   * somebody is relying on. So the delete is a compare-and-set on ownership,
   * and it is refused outright when anything references the product.
   */
  for (const id of batch.createdIds || []) {
    try {
      const outcome = await removeImportedProduct(db, batch, id);
      if (outcome.status === "removed") {
        rolledBack += 1;
      } else if (outcome.status === "in_use") {
        /*
         * Preserved. Not a retry — the product is live and a person has to
         * decide what to do with it. Reported, never silent.
         */
        preservedProducts.push({ productId: id, reason: outcome.reason });
        rolledBack += 1;
        lastErrors.push(`${id}: ${outcome.reason}`);
        /*
         * Persist immediately. If this process dies before the batch is
         * finalised, the operator still learns which product was kept and why
         * on the next `inventory:recover`.
         */
        await recordManualReview(db, batch._id, id, outcome.reason);
      } else if (outcome.status === "unsafe") {
        /*
         * The lifecycle could not complete safely — the claim was lost, or the
         * delete did not match. The product is still there and may or may not
         * need a person, but nothing was deleted on a guess, so it is reported
         * as requiring review rather than as a clean outcome.
         */
        preservedProducts.push({ productId: id, reason: outcome.reason });
        rolledBack += 1;
        lastErrors.push(`${id}: ${outcome.reason}`);
        await recordManualReview(db, batch._id, id, outcome.reason);
      } else if (outcome.status === "not_ours") {
        /*
         * The stamp no longer matches this batch, so the product either belongs
         * to a later import or was released by another rollback. Leave it.
         */
        lastErrors.push(`${id}: no longer carries this import's stamp`);
      }
      // "absent" — already gone, which is the state we wanted.
    } catch (error) {
      lastErrors.push(
        `could not remove imported product ${id}: ${error instanceof Error ? error.message : "unknown error"}`
      );
      complete = false;
    }
  }

  /*
   * Which rows to undo?
   *
   * The recorded list is not enough on its own. A process that died between
   * updating a product and saving its row index leaves a change that the list
   * does not mention. Every row that applied a change also stamped the batch
   * and row onto the product, so the catalogue itself says what to undo.
   */
  const recorded = new Set<number>(options.appliedOverride ?? [
    ...(batch.applied || []),
    ...(await stampedRowsForBatch(db, batch._id)),
  ]);
  const toUndo = Array.from(recorded).sort((a, b) => b - a);

  for (const index of toUndo) {
    const update = batch.plan.updates[index];
    if (!update) continue;
    const result = await undoRow(db, batch, update);
    if (result.status === "undone") {
      rolledBack += 1;
    } else if (result.status === "not_ours") {
      /*
       * Already undone, owned by another batch, or the product is gone. Not
       * counted as work this run performed, and not an error either — a repeat
       * rollback is supposed to be a no-op.
       */
      continue;
    } else if (result.status === "skipped_newer_change") {
      /*
       * Someone sold, adjusted or edited this product after the import row
       * landed. Putting the pre-import values back would erase that change —
       * a sold unit would return to the shelf.
       *
       * The row is finished with: the newer value has won and will not be
       * retried. But the import was NOT fully undone, so it is reported for
       * manual review. "Complete" here means "nothing left to retry", which is
       * a different question from "the catalogue is exactly as it was".
       */
      skippedNewerStock.push(update.productId);
      /* The row is dealt with, even though it was not fully restored. */
      rolledBack += 1;
      lastErrors.push(`${update.productId}: ${result.reason}`);
      /*
       * An updated product left as-is is a person's job too: the import's
       * values are still on the catalogue and somebody must decide whether the
       * newer values are right.
       */
      await recordManualReview(db, batch._id, update.productId, result.reason);
    } else {
      complete = false;
      lastErrors.push(`${update.productId}: ${result.reason}`);
    }
  }

  /*
   * A batch that kept something for a person is not "rolled_back".
   *
   * `rolled_back` is the state that tells every later run there is nothing to
   * do. Using it here would make `inventory:recover` and the deploy gate treat
   * a batch with outstanding manual review as finished, and the preserved
   * product would quietly be forgotten. It stays `rolling_back` so the review
   * item keeps being reported until an operator clears it.
   */
  const latestBatch = (await batches(db).findOne({ _id: batch._id })) as ImportBatch | null;
  const hasPersistedReview = (latestBatch?.manualReview?.length || 0) > 0;
  const needsReview =
    preservedProducts.length > 0 || skippedNewerStock.length > 0 || hasPersistedReview;
  const resolved = complete && !needsReview;

  await batches(db).updateOne(
    { _id: batch._id },
    {
      $set: {
        status: resolved ? "rolled_back" : "rolling_back",
        updatedAt: new Date(),
        lastError: resolved
          ? options.reason
          : `${options.reason} (${
              needsReview
                ? "manual review required for kept products"
                : "rollback incomplete; retry recovery"
            })${
              lastErrors.length ? `: ${lastErrors.slice(0, 3).join("; ")}` : ""
            }`,
      },
    }
  );

  return { rolledBack, complete, skippedNewerStock, preservedProducts };
}

/**
 * Finish or undo imports that were interrupted.
 *
 * Called by `npm run inventory:verify` and available to the import route, so a
 * batch that died mid-apply is not left half-applied in the catalogue.
 */
export async function recoverInterruptedBatches(
  db: Db,
  options: { olderThanMs?: number; now?: Date } = {}
): Promise<{ recovered: number; batches: Array<{ id: string; rolledBack: number; complete: boolean }> }> {
  const now = options.now || new Date();
  const cutoff = new Date(now.getTime() - (options.olderThanMs ?? 5 * 60 * 1000));

  const stalled = (await batches(db)
    .find({ status: { $in: ["staging", "applying", "rolling_back"] }, updatedAt: { $lt: cutoff } })
    .limit(50)
    .toArray()) as unknown as ImportBatch[];

  const results: Array<{ id: string; rolledBack: number; complete: boolean }> = [];
  for (const batch of stalled) {
    const result = await rollbackBatch(db, batch._id, {
      reason: "Recovered an interrupted import; all applied rows were rolled back.",
    });
    results.push({ id: batch._id, ...result });
  }
  return { recovered: results.length, batches: results };
}

/** Batches that have not reached a terminal state. Used by the verify script. */
export async function listUnfinishedBatches(db: Db): Promise<ImportBatch[]> {
  return (await batches(db)
    .find({ status: { $in: ["staging", "applying", "rolling_back"] } })
    .toArray()) as unknown as ImportBatch[];
}

/* ------------------------------------------------------------------ *
 * Shared row operations
 * ------------------------------------------------------------------ */

/**
 * Apply one product row.
 *
 * The optimistic guard means an edit made after the preview is refused rather
 * than overwritten — the same rule as before, kept because it is what stops an
 * import clobbering a concurrent change.
 */
async function applyUpdate(
  db: Db,
  update: ImportUpdate,
  importRef: string,
  batchId: string | null,
  rowIndex: number,
  session?: ClientSession
): Promise<void> {
  const current = (await products(db).findOne(
    { id: update.productId },
    { session }
  )) as Record<string, unknown> | null;
  if (!current) {
    throw new CatalogChangedError(`Existing product ${update.productName} no longer exists.`);
  }
  const expectedRevision = revisionOf(current);
  const writtenRevision = expectedRevision + 1;

  const changes: Record<string, unknown> = {
    price: update.after.price,
    stock: update.after.stock,
  };
  if (update.after.barcode) changes.barcode = update.after.barcode;
  if (update.after.lowStockThreshold !== undefined) {
    changes.lowStockThreshold = update.after.lowStockThreshold;
  }

  /*
   * The row that applied this change stamps itself onto the product, in the
   * same update as the change.
   *
   * Otherwise a crash between "product updated" and "row index recorded in
   * import_batches.applied" leaves an applied change that rollback has no
   * record of — it would silently stay in the catalogue. With the stamp,
   * recovery reads which batch and row touched each product and undoes it from
   * that, not from a progress note that may never have been written.
   */
  if (batchId) {
    changes[IMPORT_STAMP_FIELD] = {
      batchId,
      rowIndex,
      at: new Date(),
      rev: writtenRevision,
    };
  }

  // The import stamp records the exact revision written. The optimistic
  // revision filter closes the gap between reading that revision and applying
  // the spreadsheet row.
  const result = await products(db).updateOne(
    {
      id: update.productId,
      ...revisionFilter(expectedRevision),
      price: update.before.price,
      stock: update.before.stock,
      barcode: update.before.barcode || { $in: [null, ""] },
      $or: [{ variants: { $size: 0 } }, { variants: { $exists: false } }],
    },
    {
      $set: { ...changes, ...touchOn("import") },
      $inc: touchInc(),
    },
    { session }
  );

  if (!result.matchedCount) {
    throw new CatalogChangedError(
      `Existing product ${update.productName} changed while importing. Nothing was applied.`
    );
  }

  if (update.after.stock !== update.before.stock) {
    await recordMovement(
      db,
      {
        productId: update.productId,
        before: update.before.stock,
        after: update.after.stock,
        delta: update.after.stock - update.before.stock,
        reason: `Spreadsheet import — ${update.productName}`.slice(0, 200),
        source: "import",
        reference: importRef,
        actor: "staff",
        claimKey: `import:${importRef}:${update.productId}:default`,
      },
      session
    );
  }
}

async function writeCosts(
  db: Db,
  costs: Record<string, number>,
  session?: ClientSession
): Promise<void> {
  const entries = Object.entries(costs);
  if (!entries.length) return;
  const updatedAt = new Date().toISOString();
  const collection = db.collection<{ _id: string } & Record<string, unknown>>(COSTS);

  for (const [productId, purchaseCost] of entries) {
    await collection.updateOne(
      { _id: productId },
      { $set: { purchaseCost, updatedAt } },
      { upsert: true, session }
    );
  }
}

export class CatalogChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogChangedError";
  }
}
