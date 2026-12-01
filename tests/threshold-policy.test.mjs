import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  effectiveThreshold,
  parseLowStockThreshold,
} from "@/lib/stock-validation";

/*
 * The alert level a row uses: its own setting, then the product's, then five.
 * A cleared value (null) must behave like "not set" rather than like zero.
 */

test("the default is five units", () => {
  assert.equal(DEFAULT_LOW_STOCK_THRESHOLD, 5);
});

test("an unset option inherits the product level", () => {
  assert.equal(effectiveThreshold({ productThreshold: 12 }), 12);
});

test("the option level wins over the product", () => {
  assert.equal(
    effectiveThreshold({ variantThreshold: 2, productThreshold: 12 }),
    2
  );
});

test("zero is a real level, not an absent one", () => {
  assert.equal(effectiveThreshold({ variantThreshold: 0, productThreshold: 12 }), 0);
  assert.equal(effectiveThreshold({ productThreshold: 0 }), 0);
});

test("a cleared option falls back to the product level", () => {
  assert.equal(
    effectiveThreshold({ variantThreshold: null, productThreshold: 9 }),
    9
  );
});

test("a cleared product falls back to the default", () => {
  assert.equal(effectiveThreshold({ productThreshold: null }), 5);
  assert.equal(effectiveThreshold({}), 5);
});

test("both cleared falls back to the default", () => {
  assert.equal(effectiveThreshold({ variantThreshold: null, productThreshold: null }), 5);
});

test("nonsense stored values fall back rather than crash", () => {
  assert.equal(effectiveThreshold({ productThreshold: Number.NaN }), 5);
  assert.equal(effectiveThreshold({ productThreshold: -3 }), 5);
  assert.equal(effectiveThreshold({ variantThreshold: 2.5, productThreshold: 8 }), 8);
});

test("a typed level must be a whole number of zero or more", () => {
  assert.equal(parseLowStockThreshold("7", "Level"), 7);
  assert.equal(parseLowStockThreshold(7, "Level"), 7);
  assert.equal(parseLowStockThreshold(0, "Level"), 0);
  assert.equal(parseLowStockThreshold(" 4 ", "Level"), 4);
});

test("fractions, negatives and words are refused with a readable message", () => {
  for (const bad of [2.5, -1, "abc", "3.5", true, {}]) {
    assert.throws(
      () => parseLowStockThreshold(bad, "Low-stock alert level"),
      (error) => {
        assert.match(error.message, /Low-stock alert level/);
        return true;
      },
      `should reject ${JSON.stringify(bad)}`
    );
  }
});

test("a huge level is refused rather than stored", () => {
  assert.throws(
    () => parseLowStockThreshold(Number.MAX_SAFE_INTEGER + 2, "Level"),
    /Level/
  );
});
