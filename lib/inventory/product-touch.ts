/*
 * Proving a product has not been touched since an import wrote it.
 *
 * The problem
 * -----------
 * An import stamps the products it changes. Rollback relies on that stamp to
 * know which rows it owns. But the stamp alone says *who wrote last through the
 * import*, not *whether anything else has touched the product since*.
 *
 * That gap has a real cost. Product P was imported (stamp present). An admin
 * then edits its price by hand. The stamp is still there, unchanged. Rollback
 * reads the row, sees its own stamp, and restores the pre-import price — the
 * admin's edit is gone, with no trace and no warning. The same is true of a
 * stock adjustment or a POS sale: the stamp survives them all.
 *
 * The fix
 * -------
 * A **revision marker** on the product document:
 *
 *     ~touch: { rev: N, at: <date>, by: <what wrote it> }
 *
 * Every path that materially changes a product bumps `rev` **in the same
 * document update** as the change itself. MongoDB applies one update to one
 * document atomically, so the revision and the change cannot be separated by a
 * crash, and there is no window in which the data has moved but the revision
 * has not.
 *
 * The import records the revision it wrote into its own stamp:
 *
 *     ~importStamp: { batchId, rowIndex, at, rev }
 *
 * Rollback then requires `~touch.rev` to **still equal** the revision the
 * import recorded. If an edit or a sale bumped it, the numbers disagree and the
 * row is refused. That is a compare-and-set on a monotonic counter, which is
 * stronger than comparing values: a sale of 2 from 12 can land stock back on a
 * value that *looks* like the pre-import number, but it can never land the
 * revision back.
 *
 * Deliberately a counter, not a timestamp. Two writes in the same millisecond
 * are perfectly possible, and a timestamp comparison would call them equal.
 */

/** Monotonic revision, bumped by every write that changes a product. */
export const TOUCH_FIELD = "~touch";

export type TouchMarker = {
  /** Monotonic revision. Absent on documents written before this existed. */
  rev?: number;
  /** When the last touch happened. */
  at?: Date | string;
  /** What touched it, for the report: "admin_edit", "pos_sale", ... */
  by?: string;
};

/** A `$set` fragment that bumps the revision and records what did it. */
export function touchOn(by: string, at: Date = new Date()): Record<string, unknown> {
  return {
    [`${TOUCH_FIELD}.at`]: at,
    [`${TOUCH_FIELD}.by`]: by,
  };
}

/** A `$inc` fragment that bumps the revision counter. */
export function touchInc(): Record<string, number> {
  return { [`${TOUCH_FIELD}.rev`]: 1 };
}

/**
 * Merge revision bookkeeping into an update document.
 *
 * Callers build their `$set`/`$inc`/`$push` and pass it here; the marker is
 * added to the *same* update object so it is applied atomically with the
 * change. Passing a separate second update would reintroduce exactly the
 * window this exists to close.
 */
export function withTouch(
  update: Record<string, unknown>,
  by: string
): Record<string, unknown> {
  const set = {
    ...((update.$set as Record<string, unknown> | undefined) ?? {}),
    ...touchOn(by),
  };
  const inc = {
    ...((update.$inc as Record<string, number> | undefined) ?? {}),
    ...touchInc(),
  };
  return { ...update, $set: set, $inc: inc };
}

/** Read the current revision. Absent means zero — a pre-existing document. */
export function revisionOf(doc: Record<string, unknown> | null | undefined): number {
  const touch = doc?.[TOUCH_FIELD] as TouchMarker | undefined;
  const rev = Number(touch?.rev);
  return Number.isFinite(rev) ? rev : 0;
}

/**
 * The revision a rollback must find to be allowed to restore a row.
 *
 * Falls back to 0 when the stamp predates the marker, which is exactly right:
 * such a product has no revision, so any touch that follows will create
 * `~touch.rev = 1` and fail the comparison, while a completely untouched one
 * stays at 0 and matches.
 */
export function stampRevision(stamp: unknown): number {
  const rev = Number((stamp as { rev?: unknown } | undefined)?.rev);
  return Number.isFinite(rev) ? rev : 0;
}

/**
 * A filter fragment requiring the revision to be unchanged.
 *
 * Present-and-equal when the expected revision is non-zero; for revision 0 it
 * must also match a document with no marker at all, so `$in: [0, null]` is
 * paired with `$exists` handling at the call site where needed.
 */
export function revisionFilter(expected: number): Record<string, unknown> {
  if (expected === 0) {
    return { [`${TOUCH_FIELD}.rev`]: { $in: [0, null] } };
  }
  return { [`${TOUCH_FIELD}.rev`]: expected };
}

/**
 * True when the product is marked as being removed by a rollback.
 *
 * Checkout, POS and adjustments refuse to touch such a product, which is what
 * makes the deletion window safe: while the flag is set, no new sale or edit
 * can start.
 */
export const DELETING_FIELD = "~deletingImportProduct";

export type DeletingMarker = {
  batchId?: string;
  by?: string;
  at?: Date | string;
  /** How long the claim may be held before it is considered abandoned. */
  expiresAt?: Date | string;
};

/** Read the pending-deletion claim, or null when there is none. */
export function deletingClaim(doc: Record<string, unknown> | null | undefined): DeletingMarker | null {
  const marker = doc?.[DELETING_FIELD] as DeletingMarker | undefined;
  if (!marker || typeof marker !== "object") return null;
  return marker;
}

/**
 * Is this claim still live at `now`?
 *
 * A claim that outlives its lease is treated as abandoned — the process that
 * set it died. Treating it as live forever would make a crashed rollback brick
 * the product for selling.
 */
export function isClaimLive(
  doc: Record<string, unknown> | null | undefined,
  now: Date = new Date()
): boolean {
  const marker = deletingClaim(doc);
  if (!marker) return false;
  const expires = marker.expiresAt ? new Date(marker.expiresAt).getTime() : 0;
  if (!Number.isFinite(expires) || expires === 0) {
    /*
     * No expiry recorded. Treat as live only for a short grace period from
     * `at`, so a marker written by an older version is not immortal.
     */
    const at = marker.at ? new Date(marker.at).getTime() : 0;
    if (!Number.isFinite(at) || at === 0) return false;
    return now.getTime() - at < DELETION_LEASE_MS;
  }
  return expires > now.getTime();
}

/** How long a deletion claim is honoured before it can be retaken. */
export const DELETION_LEASE_MS = 2 * 60 * 1000;

/** The `$set` that claims a product for deletion. */
export function deletingOn(
  batchId: string,
  now: Date = new Date(),
  by = "import_rollback"
): Record<string, unknown> {
  return {
    [DELETING_FIELD]: {
      batchId,
      by,
      at: now,
      expiresAt: new Date(now.getTime() + DELETION_LEASE_MS),
    },
  };
}

/** The filter that only matches a product not already claimed by someone else. */
export function notClaimedFilter(now: Date = new Date()): Record<string, unknown> {
  const legacyExpiredAt = new Date(now.getTime() - DELETION_LEASE_MS);
  return {
    $or: [
      { [DELETING_FIELD]: { $exists: false } },
      { [DELETING_FIELD]: null },
      /* An expired claim may be taken over. */
      { [`${DELETING_FIELD}.expiresAt`]: { $lte: now } },
      /* Older claims did not persist expiresAt; match isClaimLive's grace. */
      {
        $and: [
          { [DELETING_FIELD]: { $exists: true, $ne: null } },
          { [`${DELETING_FIELD}.expiresAt`]: { $exists: false } },
          { [`${DELETING_FIELD}.at`]: { $lte: legacyExpiredAt } },
        ],
      },
      /* A malformed legacy marker with no timestamp is not a live lease. */
      {
        $and: [
          { [DELETING_FIELD]: { $exists: true, $ne: null } },
          { [`${DELETING_FIELD}.expiresAt`]: { $exists: false } },
          { [`${DELETING_FIELD}.at`]: { $exists: false } },
        ],
      },
    ],
  };
}
