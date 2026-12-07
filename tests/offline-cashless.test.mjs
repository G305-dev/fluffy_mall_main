import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateOfflineSalePayment, paymentMethodLabel } from "../lib/payment-methods.ts";

const valid = {
  paymentMethod: "bank",
  confirmedReceived: true,
  paymentReference: "TXN-716489",
  amountReceived: "75.00",
  items: [{expectedUnitPrice: 10.68, qty: 7}, {expectedUnitPrice: 0.08, qty: 3}],
};
for (const method of ["bank", "card"]) {
  test(`offline ${method}: exact amount and confirmed reference accepted`, () => {
    assert.deepEqual(validateOfflineSalePayment({...valid, paymentMethod: method}), {ok:true,amountMinor:7500});
  });
}
test("offline new sales reject cash, credit, Paystack and missing methods", () => {
  for(const paymentMethod of ["cash","credit","paystack",undefined,""]) assert.equal(validateOfflineSalePayment({...valid,paymentMethod}).ok,false);
});
test("offline validates amount, reference and confirmation before reserving stock", () => {
  for(const bad of [
    {amountReceived:"74.99"},{amountReceived:"75.01"},{amountReceived:"75.000"},{amountReceived:""},
    {paymentReference:"placeholder!"},{paymentReference:"123456"},{confirmedReceived:false},
    {items:[]},{items:[{expectedUnitPrice:75,qty:0}]}
  ]) assert.equal(validateOfflineSalePayment({...valid,...bad}).ok,false);
});
const source = path => readFileSync(new URL("../"+path,import.meta.url),"utf8");
test("both payment methods are available offline; no new cash option", () => {
  const ui=source("app/admin/pos/PosWorkspace.tsx");
  assert.match(ui,/\[\s*"bank", "card"\]/);
  assert.doesNotMatch(ui,/setPaymentMethod\("cash"\)|disabled=\{!isOnline\}|Only cash sales/);
  assert.match(ui,/amountReceived: minorToDecimal\(amountCheck.paidMinor\)/);
  assert.match(ui,/if \(!navigator.onLine\)[\s\S]*queueOfflineSale/);
});
test("queue validates before storage and never silently converts a legacy sale", () => {
  const storage=source("lib/offline-pos.ts");
  const queue=storage.slice(storage.indexOf("export async function queueOfflineSale"));
  assert.ok(queue.indexOf("validateOfflineSalePayment")<queue.indexOf("openDb()"));
  assert.match(queue,/current.subtotalMinor !== expected.subtotalMinor/);
  const ui=source("app/admin/pos/PosWorkspace.tsx");
  assert.match(ui,/!isInstorePaymentMethod\(sale.body.paymentMethod\)[\s\S]*?status: "needs_review"/);
  assert.match(ui,/Idempotency-Key": sale.key/);
  assert.equal(paymentMethodLabel("cash"),"Cash (historical)");
});
test("server checks exact amount and saved unit prices before transaction commit", () => {
  const api=source("app/api/admin/pos/route.ts");
  assert.match(api,/isInstorePaymentMethod\(methodRaw\)/);
  assert.match(api,/body.confirmedReceived !== true/);
  assert.match(api,/requested.expectedUnitPrice !== priceToMinor\(items\[index\].unitPrice\)/);
  assert.ok(api.indexOf("compareManualPaymentMinor(nairaToMinor(confirmedAmount)")<api.indexOf("insertOne(order"));
  assert.match(api,/amountReceivedMinor: expectedMinor/);
});
test("offline order view retains pending queue and useful payment labels", () => {
  const ui=source("public/offline-orders.js");
  assert.match(ui,/paymentLabel\(sale.body\?\.paymentMethod\)/);
  assert.match(ui,/Pending sync/);
  assert.match(ui,/Cash \(historical\)/);
  assert.match(source("app/admin/orders/OrdersDashboard.tsx"),/canCreate=\{isAdmin && isOnline\}/);
});
