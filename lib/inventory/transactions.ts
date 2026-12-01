/*
 * Transaction support, and what happens when there isn't any.
 *
 * Some operations in this codebase must be all-or-nothing: settling a basket,
 * writing a product import, moving stock alongside its ledger entry. MongoDB
 * gives us that with multi-document transactions, but only on a replica set
 * (or a sharded cluster / Atlas). A single `mongod` refuses to start a
 * transaction at all.
 *
 * So every call site asks this module rather than assuming. `runInTransaction`
 * runs the work inside a transaction when the deployment can, and reports
 * plainly when it could not, so callers can fall back to a resumable design
 * instead of pretending the work was atomic.
 */

import type { ClientSession, Db } from "mongodb";

/** MongoDB server error codes for "transactions are not available here". */
const TRANSACTION_UNSUPPORTED_CODES = new Set([
  20, // IllegalOperation — "Transaction numbers are only allowed on a replica set member or mongos"
  251, // NoSuchTransaction
  263, // OperationNotSupportedInTransaction
]);

export type TransactionOutcome<T> =
  | { supported: true; committed: true; value: T }
  | { supported: true; committed: false; value: T }
  | { supported: false; committed: false; value: T };

/**
 * Is this error "the server cannot do transactions", as opposed to a real
 * failure inside the transaction body?
 */
export function isTransactionUnsupported(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown; codeName?: unknown };

  if (typeof candidate.code === "number" && TRANSACTION_UNSUPPORTED_CODES.has(candidate.code)) {
    return true;
  }
  if (candidate.codeName === "IllegalOperation") return true;

  const message = typeof candidate.message === "string" ? candidate.message : "";
  return (
    message.includes("Transaction numbers are only allowed") ||
    message.includes("does not support transactions") ||
    message.includes("replica set") ||
    message.includes("mongos")
  );
}

export type TransactionRunner = <T>(
  work: (session: ClientSession) => Promise<T>
) => Promise<TransactionOutcome<T>>;

/**
 * Run `work` in a transaction if the deployment supports one.
 *
 * `work` must be safe to run more than once: the driver retries the whole body
 * on a transient error, so it should only read and then write, never print or
 * mutate anything outside the session.
 *
 * When the server rejects transactions outright the body is NOT run inside one;
 * it is re-run without a session so the caller still gets a result, and the
 * `supported: false` flag tells the caller that it must verify/recover rather
 * than assume atomicity.
 */
export function makeTransactionRunner(db: Db, client: { startSession(): ClientSession }): TransactionRunner {
  return async function runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>
  ): Promise<TransactionOutcome<T>> {
    // Cheap probe first: `hello` reports whether this deployment is a replica
    // set. Standalone servers reject transactions without a useful message, so
    // checking up front keeps the fallback path predictable.
    const capable = await supportsTransactions(db);

    if (!capable) {
      const session = client.startSession();
      try {
        // No transaction: run the body as-is. Callers that need recovery check
        // `supported: false` and run their own reconciliation.
        const value = await work(session);
        return { supported: false, committed: false, value };
      } finally {
        await session.endSession();
      }
    }

    const session = client.startSession();
    try {
      let value!: T;
      await session.withTransaction(async () => {
        value = await work(session);
      });
      return { supported: true, committed: true, value };
    } catch (error) {
      if (isTransactionUnsupported(error)) {
        // The probe said yes but the server disagreed (config change, proxy in
        // front, or a very old server). Fall back rather than failing the
        // request outright.
        const fallback = client.startSession();
        try {
          const value = await work(fallback);
          return { supported: false, committed: false, value };
        } finally {
          await fallback.endSession();
        }
      }
      throw error;
    } finally {
      await session.endSession();
    }
  };
}

/**
 * Memoised capability probe.
 *
 * `hello().setName` is present on replica sets and sharded clusters and absent
 * on a standalone server, which is exactly the distinction that decides whether
 * `startTransaction` works.
 */
const capabilityCache = new WeakMap<Db, Promise<boolean>>();

export function supportsTransactions(db: Db): Promise<boolean> {
  const cached = capabilityCache.get(db);
  if (cached) return cached;

  const probe = (async () => {
    try {
      const info = (await db.command({ hello: 1 })) as {
        setName?: string;
        msg?: string;
        logicalSessionTimeoutMinutes?: number;
      };
      // A mongos reports `msg: "isdbgrid"`; a replica-set member reports setName.
      if (info?.msg === "isdbgrid") return true;
      if (typeof info?.setName === "string" && info.setName.length > 0) return true;
      return false;
    } catch {
      // If the probe itself fails, assume no support and let the caller use the
      // recoverable path. Guessing "yes" here would risk a partial write.
      return false;
    }
  })();

  capabilityCache.set(db, probe);
  return probe;
}
