/*
 * Crash-safe single-document stock operations.
 *
 * The problem this solves
 * -----------------------
 * A conditional `$inc` alone is not enough. If the process dies after the
 * increment but before the audit record is written, a retry has no way to
 * know whether the units already moved and will move them a second time.
 *
 * The fix is to make the marker part of the same document update as the
 * quantity change. MongoDB applies one update to one document atomically, so
 * "stock -= 2" and "record that claim K was applied" either both happen or
 * neither does. A retry then sees the marker and does nothing.
 *
 * Markers are kept in a capped array on the product document. The permanent
 * record lives in the `stock_movements` ledger; these arrays only need to
 * cover retries, which happen within minutes of the original attempt.
 */

import { COLLECTIONS } from "@/lib/mongo";
import {
  MAX_STOCK,
  parseStockQuantity,
  StockValidationError,
} from "@/lib/stock-validation";
import {
  deletingClaim,
  isClaimLive,
  revisionOf,
  touchInc,
  touchOn,
  notClaimedFilter,
} from "@/lib/inventory/product-touch";
import {
  drainPendingMovements,
  movementFrom,
  recordMovement,
  type MovementInput,
  type StockMovement,
} from "@/lib/stock-movements";
import type { ClientSession, Db } from "mongodb";

/*
 * Where a stock change records the ledger entry it owes.
 *
 * A stock change and its audit entry are two separate documents, so one can
 * land without the other. To make that recoverable rather than merely
 * possible, the caller describes the movement up front and it is written into
 * the *same* update as the quantity change. The durable copy therefore exists
 * iff the stock moved, and it holds the real before/after/delta from that
 * instant. `reconcilePendingMovements` replays anything left behind.
 *
 * The name starts with the sortable prefix `~` so it can never collide with a
 * real product field.
 */
export const PENDING_MOVEMENTS_FIELD = "~pendingMovements";

/**
 * Write the ledger entry this operation just accrued.
 *
 * The entry was stored atomically with the quantity change, so it is already
 * durable. Writing it to the ledger now means a *successful* operation ends
 * with a complete history rather than a debt outstanding.
 *
 * Deliberately best-effort: if this fails or the process dies here, the entry
 * is still on the product document and `drainPendingMovements` replays it with
 * the original values. The stock change is never rolled back because the
 * ledger write failed.
 */
async function flushOwedMovement(
  db: Db,
  productId: string,
  movement: StockMovement | null,
  session?: ClientSession,
  surfaceErrors = false
): Promise<void> {
  if (!movement) return;
  try {
    if (session) {
      /*
       * Inside a transaction the entry is written as part of the same commit,
       * so there is no window at all.
       */
      await recordMovement(
        db,
        {
          productId: movement.productId,
          variantId: movement.variantId,
          before: movement.before,
          after: movement.after,
          delta: movement.delta,
          reason: movement.reason,
          source: movement.source,
          reference: movement.reference,
          actor: movement.actor,
          claimKey: movement.claimKey,
          createdAt: movement.createdAt,
          reservationId: movement.reservationId,
        },
        session
      );
      await db
        .collection(COLLECTIONS.PRODUCTS)
        .updateOne(
          { id: productId },
          { $pull: { [PENDING_MOVEMENTS_FIELD]: { _id: movement._id } } } as Record<string, unknown>,
          { session }
        );
      return;
    }
    const result = await drainPendingMovements(db, { productId });
    if (surfaceErrors && result.failed > 0) {
      throw new Error("The stock ledger could not be written.");
    }
  } catch (error) {
    if (surfaceErrors) throw error;
    /*
     * Swallowed on purpose. The stock has moved and the owed entry is durable;
     * pushing the caller into rolling back a committed change would be worse.
     * Recovery completes the ledger instead.
     */
  }
}

/** How many claim markers to keep per product document. */
const MARKER_HISTORY = 500;

const TAKEN_FIELD = "appliedTakes";
const RESTORED_FIELD = "appliedRestores";

export type ApplyOutcome =
  | "applied"
  | "already_applied"
  | "insufficient"
  | "missing"
  /*
   * The product is claimed by an import rollback and is being removed. Treated
   * like "unavailable" by callers, but kept distinct so the reason reported to
   * the customer is accurate.
   */
  | "being_deleted";

export type ApplyResult = {
  outcome: ApplyOutcome;
  before: number | null;
  after: number | null;
  delta: number;
};

export type Target = { productId: string; variantId?: string };

function readQuantity(
  doc: Record<string, unknown> | null,
  variantId?: string
): { present: boolean; stock: number } {
  if (!doc) return { present: false, stock: 0 };
  if (variantId) {
    const variants = (doc.variants as Array<{ id: string; stock: number }> | undefined) || [];
    const variant = variants.find((entry) => entry.id === variantId);
    if (!variant) return { present: false, stock: 0 };
    const stock = Number(variant.stock);
    return { present: true, stock: Number.isFinite(stock) ? stock : 0 };
  }
  const stock = Number(doc.stock);
  return { present: true, stock: Number.isFinite(stock) ? stock : 0 };
}

function markerHas(doc: Record<string, unknown> | null, field: string, key: string, variantId?: string): boolean {
  if (!doc) return false;
  if (variantId) {
    const variants =
      (doc.variants as Array<{ id: string; applied?: Record<string, string[]>; appliedTakes?: string[]; appliedRestores?: string[] }> | undefined) || [];
    const variant = variants.find((entry) => entry.id === variantId);
    if (!variant) return false;
    const list = (field === TAKEN_FIELD ? variant.appliedTakes : variant.appliedRestores) || [];
    return list.includes(key);
  }
  const list = (doc[field] as string[] | undefined) || [];
  return list.includes(key);
}

async function loadDoc(db: Db, productId: string, session?: ClientSession) {
  return db
    .collection(COLLECTIONS.PRODUCTS)
    .findOne({ id: productId }, { session });
}

/**
 * Take units out exactly once for a given claim.
 *
 * Safe to call concurrently: only one caller can satisfy `stock >= qty`.
 * Safe to call again later with the same claim key: the marker turns the
 * second call into a no-op.
 */
export async function takeStockOnce(
  db: Db,
  target: Target,
  qty: number,
  claimKey: string,
  options: {
    session?: ClientSession;
    /**
     * The ledger entry this change owes. Stored atomically with the quantity
     * change so a crash between the two cannot lose it.
     *
     * Deliberately accepts a builder rather than a value: `before` and `after`
     * are only known once the conditional update has decided to apply.
     */
    movement?: (
      outcome: { before: number; after: number; delta: number }
    ) => MovementInput | null;
  } = {}
): Promise<ApplyResult> {
  const quantity = parseStockQuantity(qty, "Quantity");
  if (quantity <= 0) {
    throw new StockValidationError("Quantity must be greater than zero.");
  }
  const { session } = options;
  const collection = db.collection(COLLECTIONS.PRODUCTS);

  // Already applied under this claim?
  const current = await loadDoc(db, target.productId, session);
  if (!current) return { outcome: "missing", before: null, after: null, delta: 0 };
  /*
   * A product being removed by an import rollback is not sellable. Without
   * this, a checkout could take stock from a product the rollback is about to
   * delete, leaving an order that references nothing.
   */
  if (isClaimLive(current)) {
    return { outcome: "being_deleted", before: null, after: null, delta: 0 };
  }
  if (markerHas(current, TAKEN_FIELD, claimKey, target.variantId)) {
    const { present, stock } = readQuantity(current, target.variantId);
    return {
      outcome: present ? "already_applied" : "missing",
      before: present ? stock : null,
      after: present ? stock : null,
      delta: 0,
    };
  }

  const { present, stock: before } = readQuantity(current, target.variantId);
  if (!present) return { outcome: "missing", before: null, after: null, delta: 0 };
  if (before < quantity) {
    return { outcome: "insufficient", before, after: before, delta: 0 };
  }

  const marker = target.variantId
    ? `variants.$[v].${TAKEN_FIELD}`
    : TAKEN_FIELD;

  /*
   * The filter also refuses a claimed product and records the revision bump,
   * so the sale and the touch are one atomic act: a rollback can never see a
   * taken unit and an unchanged revision.
   */
  const filter = target.variantId
    ? {
        id: target.productId,
        variants: {
          $elemMatch: {
            id: target.variantId,
            stock: { $gte: quantity },
            [TAKEN_FIELD]: { $ne: claimKey },
          },
        },
        ...notClaimedFilter(),
      }
    : {
        id: target.productId,
        stock: { $gte: quantity },
        [TAKEN_FIELD]: { $ne: claimKey },
        ...notClaimedFilter(),
      };

  const update: Record<string, unknown> = target.variantId
    ? {
        $inc: { "variants.$[v].stock": -quantity, ...touchInc() },
        $set: touchOn("stock_take"),
        $push: { [marker]: { $each: [claimKey], $slice: -MARKER_HISTORY } },
      }
    : {
        $inc: { stock: -quantity, ...touchInc() },
        $set: touchOn("stock_take"),
        $push: { [TAKEN_FIELD]: { $each: [claimKey], $slice: -MARKER_HISTORY } },
      };

  /*
   * The owed ledger entry rides along in the same document update. It only
   * exists if the quantity change applied, and it carries the values from
   * this instant — not values re-derived later from whatever stock is there
   * then.
   */
  const owedMovement = options.movement
    ? options.movement({ before, after: before - quantity, delta: -quantity })
    : null;
  const owed = owedMovement ? movementFrom(owedMovement) : null;
  if (owed) {
    (update.$push as Record<string, unknown>)[PENDING_MOVEMENTS_FIELD] = {
      $each: [owed],
      $slice: -MARKER_HISTORY,
    };
  }

  const updateOptions: Record<string, unknown> = { session };
  if (target.variantId) {
    updateOptions.arrayFilters = [{ "v.id": target.variantId }];
  }

  const result = await collection.updateOne(
    filter,
    update,
    updateOptions as Parameters<typeof collection.updateOne>[2]
  );

  if (result.modifiedCount === 1) {
    await flushOwedMovement(db, target.productId, owed, session);
    return {
      outcome: "applied",
      before,
      after: before - quantity,
      delta: -quantity,
    };
  }

  // Lost the race — work out why so the caller can report it honestly.
  const after = await loadDoc(db, target.productId, session);
  if (!after) return { outcome: "missing", before: null, after: null, delta: 0 };
  if (markerHas(after, TAKEN_FIELD, claimKey, target.variantId)) {
    const snapshot = readQuantity(after, target.variantId);
    return {
      outcome: "already_applied",
      before: snapshot.stock,
      after: snapshot.stock,
      delta: 0,
    };
  }
  const snapshot = readQuantity(after, target.variantId);
  if (!snapshot.present) return { outcome: "missing", before: null, after: null, delta: 0 };
  return { outcome: "insufficient", before: snapshot.stock, after: snapshot.stock, delta: 0 };
}

/**
 * Put units back exactly once for a given claim.
 *
 * This is the operation a retried release or a retried refund confirmation
 * relies on, so a crash halfway through a multi-line restore can simply be
 * re-run and the already-restored lines are skipped.
 */
export async function restoreStockOnce(
  db: Db,
  target: Target,
  qty: number,
  claimKey: string,
  options: {
    session?: ClientSession;
    /**
     * The ledger entry this restore owes. Stored atomically with the quantity
     * change, so a crash between the two cannot lose it.
     */
    movement?: (
      outcome: { before: number; after: number; delta: number }
    ) => MovementInput | null;
  } = {}
): Promise<ApplyResult> {
  const quantity = parseStockQuantity(qty, "Quantity");
  if (quantity <= 0) {
    throw new StockValidationError("Quantity must be greater than zero.");
  }
  const { session } = options;
  const collection = db.collection(COLLECTIONS.PRODUCTS);

  const current = await loadDoc(db, target.productId, session);
  if (!current) return { outcome: "missing", before: null, after: null, delta: 0 };

  const { present, stock: before } = readQuantity(current, target.variantId);
  if (!present) return { outcome: "missing", before: null, after: null, delta: 0 };

  if (markerHas(current, RESTORED_FIELD, claimKey, target.variantId)) {
    return { outcome: "already_applied", before, after: before, delta: 0 };
  }

  const after = before + quantity;
  if (!Number.isSafeInteger(after) || after > MAX_STOCK) {
    throw new StockValidationError("Restoring this quantity would overflow stock.");
  }

  const marker = target.variantId
    ? `variants.$[v].${RESTORED_FIELD}`
    : RESTORED_FIELD;

  const filter = target.variantId
    ? {
        id: target.productId,
        variants: {
          $elemMatch: {
            id: target.variantId,
            [RESTORED_FIELD]: { $ne: claimKey },
          },
        },
      }
    : {
        id: target.productId,
        [RESTORED_FIELD]: { $ne: claimKey },
      };

  /*
   * A restore *does* bump the revision, so a rollback refuses to treat the
   * product as untouched. It is deliberately **not** blocked by a deletion
   * claim: restoring units is how a released hold puts stock back, and a
   * rollback that refused every write would strand them.
   */
  const update: Record<string, unknown> = target.variantId
    ? {
        $inc: { "variants.$[v].stock": quantity, ...touchInc() },
        $set: touchOn("stock_restore"),
        $push: { [marker]: { $each: [claimKey], $slice: -MARKER_HISTORY } },
      }
    : {
        $inc: { stock: quantity, ...touchInc() },
        $set: touchOn("stock_restore"),
        $push: { [RESTORED_FIELD]: { $each: [claimKey], $slice: -MARKER_HISTORY } },
      };

  /* The owed ledger entry rides along with the quantity change. */
  const owedMovement = options.movement
    ? options.movement({ before, after, delta: quantity })
    : null;
  const owedRestore = owedMovement ? movementFrom(owedMovement) : null;
  if (owedRestore) {
    (update.$push as Record<string, unknown>)[PENDING_MOVEMENTS_FIELD] = {
      $each: [owedRestore],
      $slice: -MARKER_HISTORY,
    };
  }

  const updateOptions: Record<string, unknown> = { session };
  if (target.variantId) {
    updateOptions.arrayFilters = [{ "v.id": target.variantId }];
  }

  const result = await collection.updateOne(
    filter,
    update,
    updateOptions as Parameters<typeof collection.updateOne>[2]
  );

  if (result.modifiedCount === 1) {
    /*
     * A restore is the operation an operator's "refund confirmed, put the
     * stock back" click depends on, so a ledger failure is surfaced here
     * rather than swallowed — see `restoreStockOnce`'s contract below. The
     * owed entry stays durable either way, so the retry completes the ledger
     * instead of dying on it.
     */
    await flushOwedMovement(db, target.productId, owedRestore, session, true);
    return { outcome: "applied", before, after, delta: quantity };
  }

  const snapshot = readQuantity(
    await loadDoc(db, target.productId, session),
    target.variantId
  );
  if (!snapshot.present) return { outcome: "missing", before: null, after: null, delta: 0 };
  return {
    outcome: "already_applied",
    before: snapshot.stock,
    after: snapshot.stock,
    delta: 0,
  };
}

/** Has this claim already moved stock in the given direction? */
export async function claimAlreadyApplied(
  db: Db,
  target: Target,
  claimKey: string,
  direction: "take" | "restore",
  session?: ClientSession
): Promise<boolean> {
  const doc = await loadDoc(db, target.productId, session);
  return markerHas(
    doc,
    direction === "take" ? TAKEN_FIELD : RESTORED_FIELD,
    claimKey,
    target.variantId
  );
}

export const CLAIM_MARKER_HISTORY = MARKER_HISTORY;

/* ------------------------------------------------------------------ *
 * Admin adjustment (compare-and-set)
 * ------------------------------------------------------------------ */

export class StockConflictError extends Error {
  readonly productId: string;
  readonly variantId?: string;
  readonly currentStock: number | null;

  constructor(message: string, target: Target, currentStock: number | null) {
    super(message);
    this.name = "StockConflictError";
    this.productId = target.productId;
    this.variantId = target.variantId;
    this.currentStock = currentStock;
  }
}

export type AdjustMode = "add" | "remove" | "set";

/**
 * Operator adjustment: add units, remove units, or set an exact quantity.
 *
 * The write is a compare-and-set against the value the operator was shown, so
 * a stock change that lands between opening the form and saving cannot be
 * silently overwritten. `expectedBefore` may be omitted for a deliberate
 * blind adjustment.
 */
export async function adjustStock(
  db: Db,
  target: Target,
  mode: AdjustMode,
  amount: number,
  options: {
    session?: ClientSession;
    expectedBefore?: number | null;
    /**
     * The ledger entry this adjustment owes. Stored atomically with the
     * quantity change, so a crash between the two cannot leave an unexplained
     * stock change. Receives the resolved before/after/delta.
     */
    movement?: (
      outcome: { before: number; after: number; delta: number }
    ) => MovementInput | null;
  } = {}
): Promise<{ before: number; after: number; delta: number }> {
  if (!["add", "remove", "set"].includes(mode)) {
    throw new StockValidationError("Choose add, remove, or set.");
  }
  const quantity = parseStockQuantity(amount, "Adjustment amount");
  const { session, expectedBefore } = options;
  const collection = db.collection(COLLECTIONS.PRODUCTS);

  const current = await loadDoc(db, target.productId, session);
  if (!current) {
    throw new StockConflictError("That product no longer exists.", target, null);
  }
  /*
   * An admin adjustment is refused while a rollback has claimed the product:
   * the row is about to be deleted, so the adjustment has nothing to apply to
   * and a sale or edit slipping in would make the deletion unsafe.
   */
  if (isClaimLive(current)) {
    throw new StockConflictError(
      "This product is being removed by an import rollback and cannot be adjusted right now.",
      target,
      null
    );
  }

  const { present, stock: before } = readQuantity(current, target.variantId);
  if (!present) {
    throw new StockConflictError("That product option no longer exists.", target, null);
  }

  if (expectedBefore !== undefined && expectedBefore !== null) {
    if (Number(expectedBefore) !== before) {
      throw new StockConflictError(
        "Stock changed while this form was open. Reload and check the current quantity before saving.",
        target,
        before
      );
    }
  }

  let after: number;
  if (mode === "add") {
    after = before + quantity;
  } else if (mode === "remove") {
    after = before - quantity;
    if (after < 0) {
      throw new StockValidationError(`Cannot remove ${quantity} — only ${before} in stock.`);
    }
  } else {
    after = quantity;
  }
  if (!Number.isSafeInteger(after) || after < 0 || after > MAX_STOCK) {
    throw new StockValidationError("That adjustment would produce an invalid stock value.");
  }

  if (after === before) {
    return { before, after, delta: 0 };
  }

  const filter = target.variantId
    ? {
        id: target.productId,
        variants: { $elemMatch: { id: target.variantId, stock: before } },
        ...notClaimedFilter(),
      }
    : { id: target.productId, stock: before, ...notClaimedFilter() };
  const update: Record<string, unknown> = target.variantId
    ? {
        $set: { "variants.$[v].stock": after, ...touchOn("admin_adjustment") },
        $inc: touchInc(),
      }
    : { $set: { stock: after, ...touchOn("admin_adjustment") }, $inc: touchInc() };

  /* The owed ledger entry goes in with the quantity change. */
  const owedAdjust = options.movement
    ? options.movement({ before, after, delta: after - before })
    : null;
  const owedAdjustment = owedAdjust ? movementFrom(owedAdjust) : null;
  if (owedAdjustment) {
    update.$push = {
      [PENDING_MOVEMENTS_FIELD]: {
        $each: [owedAdjustment],
        $slice: -MARKER_HISTORY,
      },
    };
  }

  const updateOptions: Record<string, unknown> = { session };
  if (target.variantId) {
    updateOptions.arrayFilters = [{ "v.id": target.variantId }];
  }

  const result = await collection.updateOne(
    filter,
    update,
    updateOptions as Parameters<typeof collection.updateOne>[2]
  );

  if (result.modifiedCount !== 1) {
    const snapshot = readQuantity(
      await loadDoc(db, target.productId, session),
      target.variantId
    );
    throw new StockConflictError(
      "Stock changed while this adjustment was being saved. Reload and try again.",
      target,
      snapshot.present ? snapshot.stock : null
    );
  }

  await flushOwedMovement(db, target.productId, owedAdjustment, session, true);

  if (target.variantId) {
    await refreshVariantTotal(db, target.productId, session);
  }

  return { before, after, delta: after - before };
}

/**
 * Recalculate a variable product's cached parent stock from its options.
 *
 * Only applied when the product actually has options, so a standard
 * product's own figure is never overwritten.
 */
export async function refreshVariantTotal(
  db: Db,
  productId: string,
  session?: ClientSession
): Promise<number | null> {
  const collection = db.collection(COLLECTIONS.PRODUCTS);
  const doc = await collection.findOne(
    { id: productId },
    { session, projection: { variants: 1 } }
  );
  if (!doc) return null;
  const variants = (doc.variants as Array<{ stock: number }> | undefined) || [];
  if (!variants.length) return null;

  let total = 0;
  for (const variant of variants) {
    const stock = Number(variant.stock);
    total += Number.isFinite(stock) && stock > 0 ? stock : 0;
  }

  await collection.updateOne({ id: productId }, { $set: { stock: total } }, { session });
  return total;
}

/**
 * Forget a take claim so the same claim may be attempted again.
 *
 * Only used when a partially secured basket is rolled back: the units went
 * back, so the record that they were taken must go too, or a later attempt
 * would believe the units were still held.
 */
export async function forgetTakeClaim(
  db: Db,
  target: Target,
  claimKey: string,
  session?: ClientSession
): Promise<void> {
  const collection = db.collection(COLLECTIONS.PRODUCTS);
  const filter = target.variantId
    ? { id: target.productId, variants: { $elemMatch: { id: target.variantId } } }
    : { id: target.productId };
  const update: Record<string, unknown> = target.variantId
    ? { $pull: { "variants.$[v].appliedTakes": claimKey } }
    : { $pull: { appliedTakes: claimKey } };

  const updateOptions: Record<string, unknown> = { session };
  if (target.variantId) {
    updateOptions.arrayFilters = [{ "v.id": target.variantId }];
  }
  await collection.updateOne(
    filter,
    update as Parameters<typeof collection.updateOne>[1],
    updateOptions as Parameters<typeof collection.updateOne>[2]
  );
}
