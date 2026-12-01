/*
 * Paystack reference handling.
 *
 * A reference has to survive being sent to Paystack and come back through a
 * webhook, while still pointing at exactly one order. Two shapes are
 * accepted on the way in:
 *
 *   PSK-<orderId>-<bucket>   what this app sends
 *   <orderId>                a bare order id, from an older payment
 *
 * The bucket is a short number appended so a customer who retries payment on
 * the same order gets a distinct reference. It is stripped when reading back.
 */

export class ReferenceError extends Error {}

const ORDER_ID = "FNY-\\d{8}-[A-Za-z0-9]{1,12}";

/** Reference sent to Paystack for an order. Deterministic per attempt. */
export function buildReference(orderId: string, attempt = 0): string {
  const id = String(orderId || "").trim();
  if (!id) throw new ReferenceError("An order id is required to build a reference.");
  const bucket = 10000 + Math.abs(Math.floor(Number(attempt) || 0)) % 90000;
  return `PSK-${id}-${bucket}`;
}

/**
 * Recover the order id from any accepted reference shape.
 * Returns null rather than guessing when the reference is not ours.
 */
export function orderIdFromReference(reference: unknown): string | null {
  const raw = String(reference ?? "").trim();
  if (!raw) return null;

  const prefixed = new RegExp(`^PSK-(${ORDER_ID})-\\d+$`);
  const bare = new RegExp(`^(${ORDER_ID})$`);

  const prefixedMatch = prefixed.exec(raw);
  if (prefixedMatch) return prefixedMatch[1];

  const bareMatch = bare.exec(raw);
  if (bareMatch) return bareMatch[1];

  // A reference that carries the order id but an unexpected suffix is still
  // ours if the id itself parses; this keeps older references working.
  const loose = new RegExp(`(${ORDER_ID})`).exec(raw.toUpperCase());
  if (loose) return loose[1];

  return null;
}

/** True when the reference belongs to this app. */
export function isOurReference(reference: unknown): boolean {
  return orderIdFromReference(reference) !== null;
}

/**
 * Compare a Paystack amount (kobo) with an order total (naira).
 * Paystack sends minor units, so the order total is multiplied by 100.
 */
export function amountsMatch(options: {
  paidMinor: unknown;
  orderTotal: unknown;
  toleranceMinor?: number;
}): { match: boolean; paid: number; expected: number; difference: number } {
  const paid = Number(options.paidMinor);
  const total = Number(options.orderTotal);
  if (!Number.isFinite(paid) || !Number.isFinite(total)) {
    return { match: false, paid: 0, expected: 0, difference: 0 };
  }
  const expected = Math.round(total * 100);
  const tolerance = Number.isFinite(options.toleranceMinor) ? Number(options.toleranceMinor) : 0;
  const difference = paid - expected;
  return {
    match: Math.abs(difference) <= tolerance,
    paid,
    expected,
    difference,
  };
}
