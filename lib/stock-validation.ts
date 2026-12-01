/*
 * Single source of truth for stock and threshold values.
 *
 * Every server-side path that writes a quantity (product create/edit,
 * variants, spreadsheet import, POS, adjustments, reservations, checkout)
 * routes through here. Invalid input is rejected with a readable message;
 * it is never coerced to zero and fractions are never accepted.
 */

export const DEFAULT_LOW_STOCK_THRESHOLD = 5;

export class StockValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StockValidationError";
  }
}

/** Largest quantity we will store. Keeps arithmetic inside the safe range. */
export const MAX_STOCK = Number.MAX_SAFE_INTEGER;

function describe(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "nothing";
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? "an empty value" : `"${trimmed.slice(0, 40)}"`;
  }
  if (typeof value === "number") return String(value);
  return `a ${typeof value}`;
}

/**
 * Parse a stock quantity.
 *
 * Accepts a whole number or a string that contains exactly a whole number
 * (surrounding whitespace is ignored, because spreadsheet cells frequently
 * arrive padded). Rejects fractions, negatives, exponents, hex, `NaN`,
 * `Infinity`, booleans, arrays and objects.
 */
export function parseStockQuantity(
  value: unknown,
  label = "Stock"
): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new StockValidationError(`${label} must be a whole number.`);
    }
    if (!Number.isInteger(value)) {
      throw new StockValidationError(
        `${label} must be a whole number — ${value} is not allowed.`
      );
    }
    if (value < 0) {
      throw new StockValidationError(`${label} cannot be negative.`);
    }
    if (value > MAX_STOCK) {
      throw new StockValidationError(`${label} is too large.`);
    }
    // Normalise -0 to 0.
    return value === 0 ? 0 : value;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      throw new StockValidationError(`${label} is required.`);
    }
    // Whole decimal integers only: no 1e3, no 0x10, no 1.5, no +5.
    if (!/^\d+$/.test(trimmed)) {
      throw new StockValidationError(
        `${label} must be a whole number — ${describe(value)} is not valid.`
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed > MAX_STOCK) {
      throw new StockValidationError(`${label} is too large.`);
    }
    return parsed;
  }

  throw new StockValidationError(
    `${label} must be a whole number, not ${describe(value)}.`
  );
}

/** Same rules as stock, but an absent value falls back to the default. */
export function parseLowStockThreshold(
  value: unknown,
  label = "Low-stock threshold"
): number {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_LOW_STOCK_THRESHOLD;
  }
  return parseStockQuantity(value, label);
}

/** True when a threshold value should be treated as "not configured". */
export function isThresholdUnset(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/**
 * Effective threshold for a sellable unit.
 *
 * A variant that saves its own threshold wins; otherwise it inherits the
 * parent product's; otherwise the five-unit default applies.
 */
export function effectiveThreshold(options: {
  variantThreshold?: unknown;
  productThreshold?: unknown;
}): number {
  const { variantThreshold, productThreshold } = options;
  if (!isThresholdUnset(variantThreshold)) {
    const parsed = Number(variantThreshold);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  if (!isThresholdUnset(productThreshold)) {
    const parsed = Number(productThreshold);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_LOW_STOCK_THRESHOLD;
}

export type StockLevel = "healthy" | "low" | "out";

/** Zero is out of stock; anything at or below the threshold is low. */
export function stockLevel(
  stock: number,
  threshold = DEFAULT_LOW_STOCK_THRESHOLD
): StockLevel {
  const limit =
    Number.isSafeInteger(threshold) && threshold >= 0
      ? threshold
      : DEFAULT_LOW_STOCK_THRESHOLD;
  if (!Number.isFinite(stock) || stock <= 0) return "out";
  if (stock <= limit) return "low";
  return "healthy";
}

/**
 * Sum variant stock. Used for the parent product's cached total so lists and
 * exports keep working without recalculating everywhere.
 */
export function sumStock(values: number[]): number {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new StockValidationError("Stock total contains an invalid value.");
    }
    total += value;
    if (!Number.isSafeInteger(total)) {
      throw new StockValidationError("Stock total is too large.");
    }
  }
  return total;
}

/** True when the browser left a stock field untouched. */
export function stocksEqual(a: unknown, b: unknown): boolean {
  const left = Number(a);
  const right = Number(b);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return left === right;
}
