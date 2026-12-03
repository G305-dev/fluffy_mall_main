import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import { reserveForOrder } from "@/lib/reservations/store";
import { confirmManualBankTransfer } from "@/lib/payments/manual-bank";
import { reconcileSuccessfulPayment } from "@/lib/payments/reconcile";

const ORDER = "FNY-20261203-ADMIN";
const ACTOR = "owner@fluffymall.com";
const REFERENCE = "BANK-TRANSFER-2026-001";

function seed(options = {}) {
  const db = new FakeDb({ replicaSet: true });
  db.collection("products").docs.push(makeProduct({ id: "p-1", name: "Kettle", stock: 5, price: 20000 }));
  db.collection("orders").docs.push(makeOrder({
    id: ORDER,
    channel: "admin",
    status: "pending_payment",
    payment: { method: "bank", status: "pending" },
    items: [{ productId: "p-1", name: "Kettle", unitPrice: 20000, qty: 2 }],
    subtotal: 40000,
    total: 40000,
    ...options,
  }));
  return db;
}

async function placeHold(db) {
  const result = await reserveForOrder(db, {
    orderId: ORDER,
    email: "customer@example.com",
    lines: [{ productId: "p-1", qty: 2 }],
  });
  assert.equal(result.ok, true);
}

test("Admin bank confirmation records the actor and reference and settles the hold once", async () => {
  const db = seed();
  await placeHold(db);
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 3);

  const first = await confirmManualBankTransfer(db, {
    orderId: ORDER, reference: REFERENCE, amountMinor: 4000000, actor: ACTOR,
  });
  assert.equal(first.ok, true);
  assert.equal(first.result.outcome, "paid");

  const saved = await db.collection("orders").findOne({ id: ORDER });
  assert.equal(saved.payment.status, "paid");
  assert.equal(saved.payment.reference, REFERENCE);
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 3);

  const event = await db.collection("payment_events").findOne({ _id: `evt:${REFERENCE}` });
  assert.equal(event.kind, "manual_bank");
  assert.equal(event.actor, ACTOR);
  assert.equal(event.status, "done");

  const retry = await confirmManualBankTransfer(db, {
    orderId: ORDER, reference: REFERENCE, amountMinor: 4000000, actor: ACTOR,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.result.alreadyProcessed, true);
  assert.equal((await db.collection("products").findOne({ id: "p-1" })).stock, 3);
});

test("manual confirmation rejects a wrong amount and leaves the order pending", async () => {
  const db = seed();
  await placeHold(db);
  const result = await confirmManualBankTransfer(db, {
    orderId: ORDER, reference: REFERENCE, amountMinor: 3999900, actor: ACTOR,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /exactly match/i);
  assert.equal((await db.collection("orders").findOne({ id: ORDER })).payment.status, "pending");
  assert.equal(await db.collection("payment_events").countDocuments({}), 0);
});

test("a transfer reference cannot settle two orders", async () => {
  const db = seed();
  await placeHold(db);
  const first = await confirmManualBankTransfer(db, {
    orderId: ORDER, reference: REFERENCE, amountMinor: 4000000, actor: ACTOR,
  });
  assert.equal(first.ok, true);

  db.collection("orders").docs.push(makeOrder({
    id: "FNY-20261203-OTHER",
    channel: "admin",
    payment: { method: "bank", status: "pending" },
    total: 40000,
  }));
  const second = await confirmManualBankTransfer(db, {
    orderId: "FNY-20261203-OTHER", reference: REFERENCE, amountMinor: 4000000, actor: ACTOR,
  });
  assert.equal(second.ok, false);
  assert.match(second.error, /already recorded/i);
});

test("a manual bank reference cannot be replayed through a Paystack callback", async () => {
  const db = seed();
  await placeHold(db);
  const manual = await confirmManualBankTransfer(db, {
    orderId: ORDER, reference: REFERENCE, amountMinor: 4000000, actor: ACTOR,
  });
  assert.equal(manual.ok, true);

  const providerReplay = await reconcileSuccessfulPayment(db, {
    orderId: ORDER, reference: REFERENCE, amountMinor: 4000000, kind: "verify",
  });
  assert.equal(providerReplay.outcome, "reference_conflict");
  assert.equal((await db.collection("payment_events").findOne({ _id: `evt:${REFERENCE}` })).kind, "manual_bank");
});

test("manual bank confirmation cannot be used for POS, website, or Paystack orders", async () => {
  for (const orderOverrides of [
    { channel: "pos", payment: { method: "bank", status: "pending" } },
    { channel: "website", payment: { method: "bank", status: "pending" } },
    { channel: "admin", payment: { method: "paystack", status: "pending" } },
  ]) {
    const db = seed(orderOverrides);
    const result = await confirmManualBankTransfer(db, {
      orderId: ORDER, reference: REFERENCE, amountMinor: 4000000, actor: ACTOR,
    });
    assert.equal(result.ok, false);
    assert.equal((await db.collection("orders").findOne({ id: ORDER })).payment.status, "pending");
  }
});

test("the confirmation endpoint requires Admin role and explicit bank receipt attestation", () => {
  const route = readFileSync(new URL("../app/api/admin/orders/[id]/payment/route.ts", import.meta.url), "utf8");
  assert.match(route, /isAdminRole\(session\.role\)/);
  assert.match(route, /confirmedReceived !== true/);
  assert.match(route, /confirmManualBankTransfer/);
});
