import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkManualPaymentAmount,
  compareManualPaymentMinor,
  formatLinePrice,
  formatMinor,
  minorToDecimal,
  minorToNaira,
  nairaToMinor,
  orderTotalToMinor,
  priceToMinor,
  sumLinesMinor,
} from "../lib/payment-methods.ts";
import { naira } from "../lib/format.ts";

const source = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("the previously rejected large valid decimal payment passes", () => {
  const total = sumLinesMinor([{ unitPrice: 1999999.99, qty: 3 }]);
  assert.equal(total.ok, true);
  assert.equal(total.subtotalMinor, 599999997);
  assert.equal(nairaToMinor(5999999.97), 599999997);
  assert.equal(minorToDecimal(total.subtotalMinor), "5999999.97");
  assert.equal(checkManualPaymentAmount("5999999.97", minorToNaira(total.subtotalMinor)).ok, true);
});

test("a floating point basket becomes an exact decimal request and matches the server", () => {
  const lines = [{unitPrice: 10.68, qty: 7}, {unitPrice: 0.08, qty: 3}];
  const oldTotal = lines.reduce((sum, item) => sum + item.unitPrice * item.qty, 0);
  assert.notEqual(oldTotal, 75);
  const priced = sumLinesMinor(lines);
  assert.equal(priced.subtotalMinor, 7500);
  const requestAmount = JSON.parse(JSON.stringify({amountReceived: minorToDecimal(priced.subtotalMinor)})).amountReceived;
  assert.equal(requestAmount, "75.00");
  assert.equal(compareManualPaymentMinor(nairaToMinor(requestAmount), priced.subtotalMinor).ok, true);
});

test("one kobo differences are refused even on large orders", () => {
  assert.equal(checkManualPaymentAmount("5999999.96", 5999999.97).code, "underpaid");
  assert.equal(checkManualPaymentAmount("5999999.98", 5999999.97).code, "overpaid");
});

test("numeric amounts do not expose toFixed binary noise or round sub-kobo input", () => {
  for (const [value, expected] of [[0.01,1],[19.99,1999],[5999999.97,599999997],[99999999.99,9999999999]]) {
    assert.equal(nairaToMinor(value), expected);
  }
  for (const value of [1e-11, 12.345, 0.30000000000000004]) assert.equal(nairaToMinor(value), null);
});

test("malformed received amounts are rejected rather than coerced", () => {
  for (const value of ["12.345", "1e3", "0x10", "1,000.00", "", " ", "-1", "+5", true, [], {}, null, undefined, NaN, Infinity]) {
    assert.equal(nairaToMinor(value), null, String(value));
    assert.equal(checkManualPaymentAmount(value, 75).code, "malformed");
  }
});

test("direct settlement requires nonnegative safe integer kobo", () => {
  for (const bad of [NaN, Infinity, -1, 10.5, Number.MAX_SAFE_INTEGER+1]) {
    assert.equal(compareManualPaymentMinor(bad, 10).code, "malformed");
  }
});

test("legacy authoritative totals are rounded without relaxing input validation", () => {
  assert.equal(orderTotalToMinor(0.1+0.2), 30);
  assert.equal(checkManualPaymentAmount("0.30", 0.1+0.2).ok, true);
  assert.equal(checkManualPaymentAmount("0.301", 0.1+0.2).code, "malformed");
});

test("catalogue prices round per unit consistently, including recorded order snapshots", () => {
  const priced = sumLinesMinor([{unitPrice: 8.165, qty: 3}]);
  assert.equal(priced.ok, true);
  assert.deepEqual(priced.unitPricesMinor, [817]);
  assert.equal(priced.subtotalMinor, 2451);
  assert.equal(formatLinePrice(8.165, 3), formatMinor(2451));
  assert.equal(checkManualPaymentAmount(minorToDecimal(2451), minorToNaira(2451)).ok, true);
});

test("mixed standard and variable product pricing uses the same line calculation", () => {
  const cart = [{item:{price:1999.99},qty:2},{item:{price:0.05},qty:3}];
  const result = sumLinesMinor(cart.map(({item,qty})=>({unitPrice:item.price,qty})));
  assert.equal(result.subtotalMinor, 400013);
  assert.equal(minorToDecimal(result.subtotalMinor), "4000.13");
});

test("invalid prices or quantities fail closed instead of becoming free products", () => {
  for (const bad of ["", " ", null, true, "0x10", "1e3", NaN]) assert.equal(priceToMinor(bad), null);
  for (const qty of [0,1.1,true,"", "1e2", "0x10", NaN]) assert.equal(sumLinesMinor([{unitPrice:10,qty}]).ok,false);
  assert.equal(sumLinesMinor([{unitPrice:10.09,qty:"3"}]).subtotalMinor,3027);
});

test("large numeric amounts that cannot round-trip into the existing order schema are refused", () => {
  assert.equal(sumLinesMinor([{unitPrice: 90071992547409, qty: 2}]).ok, false);
});

test("currency display retains kobo while preserving whole-naira formatting", () => {
  assert.match(naira(5999999.97), /5,999,999\.97/);
  assert.match(naira(19.99), /19\.99/);
  assert.doesNotMatch(naira(20000), /\.00/);
});

test("10,000 deterministic valid currency amounts round-trip without false rejection", () => {
  for (let i = 0; i < 10000; i++) {
    const minor = (i * 123456791 + 97) % 10000000000;
    assert.equal(nairaToMinor(minorToDecimal(minor)),minor);
    assert.equal(nairaToMinor(minorToNaira(minor)),minor);
  }
});

test("POS frontend and backend share exact integer arithmetic and reject bad totals before committing", () => {
  const ui = source("app/admin/pos/PosWorkspace.tsx");
  const api = source("app/api/admin/pos/route.ts");
  assert.match(ui,/sumLinesMinor\(cart\.map/);
  assert.match(ui,/amountReceived: minorToDecimal\(amountCheck\.paidMinor\)/);
  assert.match(ui,/naira\(subtotal\)/);
  assert.match(ui,/disabled=\{!priced\.ok/);
  assert.doesNotMatch(ui,/item\.price \* (qty|line\.qty)/);
  assert.match(api,/const expectedMinor = priced\.subtotalMinor/);
  assert.match(api,/compareManualPaymentMinor\(nairaToMinor\(confirmedAmount\), expectedMinor/);
  assert.ok(api.indexOf("compareManualPaymentMinor(nairaToMinor")<api.indexOf("insertOne(order"));
  for (const path of ["app/api/admin/pos/route.ts","app/api/admin/orders/create/route.ts","app/api/orders/route.ts"]) {
    assert.match(source(path),/unitPrice: minorToNaira\(priced\.unitPricesMinor\[index\]\)/);
  }
});

test("manual confirmation retains typed decimal precision and resets confirmation when amount changes", () => {
  const ui = source("app/admin/orders/[id]/ConfirmBankTransfer.tsx");
  const api = source("app/api/admin/orders/[id]/payment/route.ts");
  const settle = source("lib/payments/reconcile.ts");
  assert.match(ui,/checkManualPaymentAmount\(amountNaira, total\)/);
  assert.match(ui,/amountNaira: minorToDecimal\(amount\.paidMinor\)/);
  assert.match(ui,/setAmountNaira\(event\.target\.value\); setConfirmed\(false\)/);
  assert.match(api,/nairaToMinor\(input\.amountNaira\)/);
  assert.match(settle,/compareManualPaymentMinor\(amountMinor, orderTotalToMinor\(order\.total\)\)/);
  assert.match(settle,/amountsMatch\(\{ paidMinor: amountMinor, orderTotal: order\.total \}\)/);
});

test("Add New Order preview uses the same pricing helper as the save route", () => {
  const ui = source("app/admin/orders/AddOrderButton.tsx");
  assert.match(ui,/sumLinesMinor\(lines\.map/);
  assert.match(ui,/formatMinor\(priced\.subtotalMinor\)/);
  assert.match(ui,/formatLinePrice\(item\.price, line\.qty\)/);
  assert.doesNotMatch(ui,/item\.price \* qty/);
});
