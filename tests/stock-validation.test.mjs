import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseStockQuantity,
  parseLowStockThreshold,
  effectiveThreshold,
  stockLevel,
  sumStock,
  DEFAULT_LOW_STOCK_THRESHOLD,
} from "@/lib/stock-validation";

const isStockError = (error) => error.name === "StockValidationError";

/* ------------------------------------------------------------------ *
 * Quantities
 * ------------------------------------------------------------------ */

test("whole numbers are accepted, including padded spreadsheet strings", () => {
  assert.equal(parseStockQuantity(0), 0);
  assert.equal(parseStockQuantity(7), 7);
  assert.equal(parseStockQuantity("7"), 7);
  assert.equal(parseStockQuantity("  42  "), 42, "spreadsheet cells often carry spaces");
  assert.equal(parseStockQuantity("0"), 0);
});

test("fractions are rejected, never rounded", () => {
  for (const value of [1.5, "1.5", 0.0001, "2.999", -0.5]) {
    assert.throws(() => parseStockQuantity(value), isStockError, `${value} must be rejected`);
  }
});

test("negative quantities are rejected, never clamped", () => {
  for (const value of [-1, "-1", -100, "-0.0".replace("-0.0", "-0")]) {
    assert.throws(() => parseStockQuantity(value), isStockError);
  }
});

test("junk is rejected rather than becoming zero", () => {
  const junk = ["abc", "", "   ", null, undefined, NaN, Infinity, -Infinity, true, false, {}, [], "1e3", "0x10", "+5", "1,000"];
  for (const value of junk) {
    assert.throws(
      () => parseStockQuantity(value),
      isStockError,
      `${String(value)} must be rejected, not coerced`
    );
  }
});

test("error messages name the field and the problem", () => {
  try {
    parseStockQuantity("abc", "Total stock");
    assert.fail("should have thrown");
  } catch (error) {
    assert.match(error.message, /Total stock/);
    assert.match(error.message, /whole number/);
  }
});

test("values too large to be safe are refused", () => {
  assert.throws(() => parseStockQuantity(Number.MAX_SAFE_INTEGER + 10), isStockError);
  assert.throws(() => parseStockQuantity("99999999999999999999"), isStockError);
});

/* ------------------------------------------------------------------ *
 * Thresholds
 * ------------------------------------------------------------------ */

test("an unset threshold falls back to five", () => {
  assert.equal(parseLowStockThreshold(undefined), DEFAULT_LOW_STOCK_THRESHOLD);
  assert.equal(parseLowStockThreshold(null), DEFAULT_LOW_STOCK_THRESHOLD);
  assert.equal(parseLowStockThreshold(""), DEFAULT_LOW_STOCK_THRESHOLD);
  assert.equal(DEFAULT_LOW_STOCK_THRESHOLD, 5, "the existing five-unit rule is preserved");
});

test("a variant threshold wins, then the product, then the default", () => {
  assert.equal(effectiveThreshold({ variantThreshold: 2, productThreshold: 10 }), 2);
  assert.equal(effectiveThreshold({ variantThreshold: null, productThreshold: 10 }), 10);
  assert.equal(effectiveThreshold({ variantThreshold: undefined, productThreshold: undefined }), 5);
  assert.equal(effectiveThreshold({ variantThreshold: 0, productThreshold: 10 }), 0, "zero is a real choice");
});

test("a corrupt stored threshold does not crash the screen", () => {
  assert.equal(effectiveThreshold({ variantThreshold: "junk", productThreshold: "junk" }), 5);
  assert.equal(effectiveThreshold({ variantThreshold: -3, productThreshold: 8 }), 8);
});

test("stock levels use the configured threshold", () => {
  assert.equal(stockLevel(0), "out");
  assert.equal(stockLevel(-4), "out");
  assert.equal(stockLevel(1), "low");
  assert.equal(stockLevel(5), "low", "five is still low under the default rule");
  assert.equal(stockLevel(6), "healthy");
  assert.equal(stockLevel(10, 10), "low");
  assert.equal(stockLevel(11, 10), "healthy");
  assert.equal(stockLevel(3, 0), "healthy", "a zero threshold means only zero is flagged");
});

test("summing stock refuses invalid entries", () => {
  assert.equal(sumStock([1, 2, 3]), 6);
  assert.equal(sumStock([]), 0);
  assert.throws(() => sumStock([1, -1]), isStockError);
  assert.throws(() => sumStock([1.5]), isStockError);
});
