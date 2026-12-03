import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeCustomerPhone,
  normalizeOptionalPhone,
  validateCustomerPhone,
} from "../lib/customer-phone.ts";

/*
 * Customer phone, round 9.
 *
 * The phone number is now required on a POS sale, so it is worth testing the
 * rule itself and the three places that must agree on it:
 *
 *   1. the shared validator (this file, first block);
 *   2. the POS API — the server, which is what actually protects the data;
 *   3. the POS form — which may only be a convenience on top of (2).
 *
 * The route and form are checked by reading their source. Neither can be
 * imported here: a route handler needs a Next.js request context, and the form
 * is a React client component. A source assertion is a weaker claim than
 * running them, and is labelled as such — but it is the check that catches a
 * later edit quietly making the field optional again.
 */

/* ---------------------------------------------------------------- *
 * The validator
 * ---------------------------------------------------------------- */

test("a local Nigerian number is accepted and stored in one shape", () => {
  for (const input of [
    "08012345678",
    "8012345678",
    "+2348012345678",
    "2348012345678",
    "0801 234 5678",
    "0801-234-5678",
    "(0801) 234 5678",
    " 08012345678 ",
  ]) {
    const result = validateCustomerPhone(input);
    assert.equal(result.ok, true, `${input} should be accepted`);
    assert.equal(result.phone, "08012345678", `${input} should normalise`);
  }
});

test("the same customer typed three ways is one stored string", () => {
  const forms = ["08012345678", "8012345678", "+2348012345678"];
  const stored = forms.map((value) => {
    const result = validateCustomerPhone(value);
    assert.equal(result.ok, true);
    return result.phone;
  });
  assert.equal(new Set(stored).size, 1, "all three forms must collide on one value");
});

test("a missing phone is refused", () => {
  for (const input of [undefined, null, "", "   ", {}, 12345678901]) {
    const result = validateCustomerPhone(input);
    assert.equal(result.ok, false, `${String(input)} should be refused`);
    assert.match(result.error, /required/i);
  }
});

test("letters and junk are refused", () => {
  for (const input of ["call me", "0801234abcd", "0801+2345678", "<script>"]) {
    const result = validateCustomerPhone(input);
    assert.equal(result.ok, false, `${input} should be refused`);
  }
});

test("numbers that are too short or too long are refused", () => {
  assert.equal(validateCustomerPhone("0801234").ok, false);
  assert.equal(validateCustomerPhone("080123456789012").ok, false);
});

test("placeholder numbers are refused", () => {
  /*
   * Only numbers made of one repeated digit. 0800 is a real Nigerian toll-free
   * range, so a well-formed 0800… number is accepted rather than guessed at.
   */
  for (const input of ["0000000000", "1111111111", "9999999999"]) {
    assert.equal(validateCustomerPhone(input).ok, false, `${input} should be refused`);
  }
});

test("an international number keeps its plus form", () => {
  const result = validateCustomerPhone("+447911123456");
  assert.equal(result.ok, true);
  assert.equal(result.phone, "+447911123456");
});

test("normaliseOptionalPhone never throws and never invents a value", () => {
  assert.equal(normalizeOptionalPhone(""), "");
  assert.equal(normalizeOptionalPhone(undefined), "");
  assert.equal(normalizeOptionalPhone("08012345678"), "08012345678");
  /* An unusable value is passed through rather than dropped silently. */
  assert.equal(normalizeOptionalPhone("0801 234"), "0801234");
  assert.equal(normalizeCustomerPhone("0801 234 5678"), "08012345678");
});

/* ---------------------------------------------------------------- *
 * The server must enforce it, not just the form
 * ---------------------------------------------------------------- */

const POS_ROUTE = readFileSync(
  new URL("../app/api/admin/pos/route.ts", import.meta.url),
  "utf8"
);

test("the POS API validates the phone on the server and refuses a bad one", () => {
  assert.match(POS_ROUTE, /validateCustomerPhone\(/, "uses the shared rule");
  assert.match(
    POS_ROUTE,
    /if \(!phoneCheck\.ok\)[\s\S]{0,200}status:\s*400/,
    "returns 400 before any sale is written"
  );
});

test("the POS API validates before stock is touched", () => {
  /*
   * The order of these two matters: a refused phone must not leave a stock
   * deduction behind. Validation appears above the transaction that moves stock.
   */
  const checkAt = POS_ROUTE.indexOf("validateCustomerPhone(");
  const txAt = POS_ROUTE.indexOf("withTransaction");
  assert.ok(checkAt > 0, "the phone is validated");
  assert.ok(txAt > checkAt, "and before the sale transaction starts");
});

test("the POS API stores the normalised phone on the order", () => {
  assert.match(
    POS_ROUTE,
    /const customerPhone = phoneCheck\.phone;/,
    "stores the validated, normalised value rather than the raw input"
  );
  assert.match(POS_ROUTE, /phone:\s*customerPhone/, "and writes it onto the order");
});

test("the POS API reuses the name already on file for a phone", () => {
  assert.match(
    POS_ROUTE,
    /"customer\.phone":\s*customerPhone/,
    "looks up previous orders by the normalised number"
  );
  assert.match(
    POS_ROUTE,
    /name:\s*customerName \|\| previousName \|\| "Walk-in customer"/,
    "a typed name wins, then the previous one, then the placeholder"
  );
});

/* ---------------------------------------------------------------- *
 * The form must agree, and must not silently send nothing
 * ---------------------------------------------------------------- */

const POS_FORM = readFileSync(
  new URL("../app/admin/pos/PosWorkspace.tsx", import.meta.url),
  "utf8"
);

test("the POS form marks the phone as required", () => {
  /*
   * Scoped to the phone field. Other fields on the same panel are legitimately
   * optional (the customer name, the bank transfer reference), so a blanket
   * search for "(optional)" would either fail wrongly or pass for the wrong
   * reason.
   */
  const phoneField = POS_FORM.slice(
    POS_FORM.indexOf("Customer phone"),
    POS_FORM.indexOf("Customer phone") + 900
  );
  assert.ok(phoneField.length > 0, "the phone field is present");
  assert.doesNotMatch(phoneField, /\(optional\)/, "the phone is no longer labelled optional");
  assert.match(phoneField, /text-red-600">\*/, "shows the required mark");
  assert.match(phoneField, /required\s+aria-required="true"/, "is a required field for assistive tech");
});

test("the POS form blocks the sale when the phone is invalid", () => {
  assert.match(POS_FORM, /const phone = validateCustomerPhone\(customerPhone\)/, "validates in the form too");
  assert.match(POS_FORM, /if \(!phone\.ok\)[\s\S]{0,160}return;/, "and stops before sending");
});

test("the POS form sends the normalised number", () => {
  assert.match(POS_FORM, /customerPhone:\s*phone\.phone/, "sends the checked value, not the raw input");
});

test("the POS form cannot be submitted with an empty phone", () => {
  assert.match(POS_FORM, /!customerPhone\.trim\(\)/, "the button stays disabled until a number is typed");
});
