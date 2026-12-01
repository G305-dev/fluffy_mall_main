/*
 * Reservation lifecycle rules.
 *
 * A reservation is a set of units taken out of `product.stock` while a
 * customer pays. Taking the units out (rather than only counting them) is
 * what makes overselling impossible: the conditional update in
 * `lib/inventory/stock-store.ts` can only succeed for one buyer.
 *
 * Vocabulary used throughout:
 *
 *   active     units are out of stock and belong to exactly one order
 *   consuming  units are being settled; retried until it lands
 *   consumed   the sale is final, units stay deducted
 *   releasing  units are going back; retried until it lands
 *   released   units are back; the reservation is finished
 *
 * Every step is written so that running it twice is harmless and running it
 * again after a crash finishes the job. See `lib/reservations/store.ts`.
 */

export const RESERVATION_TTL_MS = 30 * 60 * 1000;

/** A sweep leaves this much room after expiry before releasing a hold. */
export const RELEASE_GRACE_MS = 2 * 60 * 1000;

/**
 * How long a claim on a reservation lasts before another worker may take it.
 * Must comfortably exceed the longest database call in a settlement.
 */
export const CLAIM_LEASE_MS = 2 * 60 * 1000;

export type ReservationStatus =
  | "active"
  | "consuming"
  | "consumed"
  | "releasing"
  | "released";

export type ReservationLine = {
  productId: string;
  variantId?: string;
  qty: number;
};

export type ReservationDoc = {
  _id: string;
  orderId: string;
  email: string;
  status: ReservationStatus;
  lines: ReservationLine[];
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  /** Set while a worker owns this reservation; cleared when it finishes. */
  claimToken?: string | null;
  claimExpiresAt?: Date | null;
  consumeAttempts?: number;
  releaseAttempts?: number;
  lastError?: string | null;
  /** Why the hold ended, for the audit trail. */
  releaseCause?: "expired" | "cancelled" | "abandoned" | "payment_failed" | "manual";
};

/** Stable key for a cart line, so lines can be compared and joined. */
export function lineKey(productId: string, variantId?: string): string {
  return `${productId}::${variantId || "default"}`;
}

/** One reservation per order. The order id is already unique. */
export function reservationIdForOrder(orderId: string): string {
  return `rsv:${orderId}`;
}

/**
 * Reservation key for a customer's cart.
 *
 * A retry from the same customer for the same basket reuses the existing
 * reservation instead of taking more units. The fingerprint covers product,
 * variant and quantity so a genuinely different basket gets its own hold.
 */
export function cartFingerprint(lines: ReservationLine[]): string {
  const normalised = [...lines]
    .map((line) => ({
      productId: String(line.productId),
      variantId: line.variantId ? String(line.variantId) : "",
      qty: Number(line.qty),
    }))
    .sort((a, b) =>
      `${a.productId}::${a.variantId}`.localeCompare(`${b.productId}::${b.variantId}`)
    );
  return JSON.stringify(normalised);
}

/** Opaque key used to find a customer's live reservation for this basket. */
export function reservationKeyForCart(email: string, lines: ReservationLine[]): string {
  const normalisedEmail = String(email || "").trim().toLowerCase();
  return `web:${normalisedEmail}:${cartFingerprint(lines)}`;
}

/**
 * Merge cart lines that name the same product/variant, and reject anything
 * that is not a positive whole number.
 */
export function normaliseLines(
  lines: ReservationLine[]
): ReservationLine[] {
  const merged = new Map<string, ReservationLine>();
  for (const line of lines) {
    const productId = String(line?.productId || "").trim();
    const variantId = line?.variantId ? String(line.variantId).trim() : undefined;
    const qty = Number(line?.qty);
    if (!productId) throw new Error("A reservation line is missing a product.");
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      throw new Error("A reservation line needs a positive whole-number quantity.");
    }
    const key = lineKey(productId, variantId);
    const existing = merged.get(key);
    if (existing) {
      const total = existing.qty + qty;
      if (!Number.isSafeInteger(total)) {
        throw new Error("A reservation quantity is too large.");
      }
      existing.qty = total;
    } else {
      merged.set(key, { productId, variantId, qty });
    }
  }
  return Array.from(merged.values());
}

export function sameLines(a: ReservationLine[], b: ReservationLine[]): boolean {
  return cartFingerprint(a) === cartFingerprint(b);
}

export function expiryFor(now: Date, ttlMs = RESERVATION_TTL_MS): Date {
  return new Date(now.getTime() + ttlMs);
}

export function isExpired(reservation: Pick<ReservationDoc, "expiresAt">, now: Date): boolean {
  const expires = reservation.expiresAt instanceof Date
    ? reservation.expiresAt
    : new Date(reservation.expiresAt);
  return expires.getTime() <= now.getTime();
}

/**
 * True when the sweeper may release this hold.
 *
 * The grace window exists so a customer who is mid-payment, or a verify call
 * that is a second behind, is not raced by the cron job.
 */
export function isSweepable(
  reservation: Pick<ReservationDoc, "expiresAt" | "status">,
  now: Date,
  graceMs = RELEASE_GRACE_MS
): boolean {
  if (reservation.status !== "active") return false;
  const expires = reservation.expiresAt instanceof Date
    ? reservation.expiresAt
    : new Date(reservation.expiresAt);
  return expires.getTime() + graceMs <= now.getTime();
}

/**
 * Whether a claim is still held by somebody else.
 *
 * A claim whose lease has run out is ignored, so a process that died
 * mid-settlement never blocks the reservation forever.
 */
export function claimIsLive(
  reservation: Pick<ReservationDoc, "claimToken" | "claimExpiresAt">,
  now: Date
): boolean {
  if (!reservation.claimToken) return false;
  if (!reservation.claimExpiresAt) return true;
  const until = reservation.claimExpiresAt instanceof Date
    ? reservation.claimExpiresAt
    : new Date(reservation.claimExpiresAt);
  return until.getTime() > now.getTime();
}

export function claimUntil(now: Date, leaseMs = CLAIM_LEASE_MS): Date {
  return new Date(now.getTime() + leaseMs);
}

/** Statuses that still hold units and can be settled or released. */
export const LIVE_STATUSES: ReservationStatus[] = ["active", "consuming", "releasing"];

export function holdsUnits(status: ReservationStatus): boolean {
  return LIVE_STATUSES.includes(status);
}
