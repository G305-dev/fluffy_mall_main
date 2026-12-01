import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb } from "./support/fake-mongo.mjs";
import { claimPaymentEvent, getPaymentEvent, EVENT_LEASE_MS } from "@/lib/payments/reconcile";

/*
 * Only one worker may take over an expired payment-event lease.
 *
 * The hazard: two workers both read the same expired lease, both decide they
 * may take it, and both run the settlement. The claim must therefore be a
 * single conditional update that names the previous lease, so exactly one
 * of them can match.
 */

const REF = "PSK-LEASE-1";
const ORDER = "FNY-20260101-LEASE";

function event(db) {
  return db.collection("payment_events").findOne({ _id: `evt:${REF}` });
}

/** Seed an event that was claimed long ago and abandoned. */
async function seedAbandonedLease(db, overrides = {}) {
  const longAgo = new Date(Date.now() - 60 * 60 * 1000);
  db.collection("payment_events").docs.push({
    _id: `evt:${REF}`,
    reference: REF,
    orderId: ORDER,
    kind: "charge.success",
    status: "processing",
    claimToken: "dead-worker-token",
    claimExpiresAt: longAgo,
    attempts: 1,
    result: null,
    lastError: null,
    amountMinor: 4000000,
    createdAt: longAgo,
    updatedAt: longAgo,
    ...overrides,
  });
}

test("one worker takes over an expired lease", async () => {
  const db = new FakeDb();
  await seedAbandonedLease(db);

  const claim = await claimPaymentEvent(db, {
    reference: REF,
    orderId: ORDER,
    kind: "charge.success",
    amountMinor: 4000000,
  });

  assert.equal(claim.claimed, true);
  assert.notEqual(claim.event.claimToken, "dead-worker-token", "the token was replaced");
  assert.ok(claim.event.claimExpiresAt > new Date(), "a fresh lease is set");
  assert.equal(claim.event.attempts, 2, "the takeover is counted");
});

test("two workers racing for one expired lease: exactly one wins", async () => {
  const db = new FakeDb();
  await seedAbandonedLease(db);

  const [a, b] = await Promise.all([
    claimPaymentEvent(db, { reference: REF, orderId: ORDER, kind: "charge.success", amountMinor: 4000000 }),
    claimPaymentEvent(db, { reference: REF, orderId: ORDER, kind: "charge.success", amountMinor: 4000000 }),
  ]);

  const winners = [a, b].filter((claim) => claim.claimed);
  assert.equal(winners.length, 1, "exactly one worker claimed the event");

  const stored = await event(db);
  assert.equal(
    stored.claimToken,
    winners[0].event.claimToken,
    "the stored token belongs to the winner"
  );
});

test("a live lease cannot be stolen", async () => {
  const db = new FakeDb();

  const first = await claimPaymentEvent(db, {
    reference: REF,
    orderId: ORDER,
    kind: "charge.success",
    amountMinor: 4000000,
  });
  assert.equal(first.claimed, true);

  const second = await claimPaymentEvent(db, {
    reference: REF,
    orderId: ORDER,
    kind: "charge.success",
    amountMinor: 4000000,
  });

  assert.equal(second.claimed, false, "a live lease blocks a second worker");
  assert.equal(
    second.event.claimToken,
    first.event.claimToken,
    "the original holder keeps the lease"
  );
});

test("a finished event is never claimed again", async () => {
  const db = new FakeDb();
  await seedAbandonedLease(db, { status: "done", claimToken: null, claimExpiresAt: null });

  const claim = await claimPaymentEvent(db, {
    reference: REF,
    orderId: ORDER,
    kind: "charge.success",
    amountMinor: 4000000,
  });

  assert.equal(claim.claimed, false);
  assert.equal(claim.event.status, "done");
});

test("many workers racing a lapsed lease still produce one winner", async () => {
  const db = new FakeDb();
  await seedAbandonedLease(db);

  const attempts = await Promise.all(
    Array.from({ length: 8 }, () =>
      claimPaymentEvent(db, {
        reference: REF,
        orderId: ORDER,
        kind: "verify",
        amountMinor: 4000000,
      })
    )
  );

  const winners = attempts.filter((claim) => claim.claimed);
  assert.equal(winners.length, 1, "eight workers, one settlement");
});

test("a worker that died mid-settlement is recoverable once its lease lapses", async () => {
  const db = new FakeDb();

  const first = await claimPaymentEvent(db, {
    reference: REF,
    orderId: ORDER,
    kind: "charge.success",
    amountMinor: 4000000,
  });
  assert.equal(first.claimed, true);

  /*
   * The worker dies. Its lease is now in the past. The next callback — a
   * Paystack retry — must be able to finish the job.
   */
  await db.collection("payment_events").updateOne(
    { _id: `evt:${REF}` },
    { $set: { claimExpiresAt: new Date(Date.now() - 1000) } }
  );

  const retry = await claimPaymentEvent(db, {
    reference: REF,
    orderId: ORDER,
    kind: "charge.success",
    amountMinor: 4000000,
  });

  assert.equal(retry.claimed, true, "the abandoned lease is taken over");
  assert.equal(retry.event.status, "processing");
});

test("the lease is long enough to cover a settlement", async () => {
  // A lease shorter than a settlement would let two workers in at once.
  assert.ok(EVENT_LEASE_MS >= 60 * 1000, "the lease is at least a minute");
});

test("a takeover cannot resurrect an event that finished in the meantime", async () => {
  const db = new FakeDb();
  await seedAbandonedLease(db);

  /*
   * Read it as a worker would, then let another worker finish it, then
   * attempt the takeover. The filter must notice the status changed.
   */
  const read = await getPaymentEvent(db, REF);
  assert.equal(read.status, "processing");

  await db.collection("payment_events").updateOne(
    { _id: `evt:${REF}` },
    { $set: { status: "done", claimToken: null, claimExpiresAt: null, result: "settled" } }
  );

  const claim = await claimPaymentEvent(db, {
    reference: REF,
    orderId: ORDER,
    kind: "charge.success",
    amountMinor: 4000000,
  });

  assert.equal(claim.claimed, false, "a done event cannot be taken over");
  assert.equal(claim.event.status, "done");
  assert.equal(claim.event.result, "settled", "the finished result is intact");
});

test("a brand-new event is created and claimed in one step", async () => {
  const db = new FakeDb();

  const claim = await claimPaymentEvent(db, {
    reference: "PSK-FRESH",
    orderId: ORDER,
    kind: "verify",
    amountMinor: 4000000,
  });

  assert.equal(claim.claimed, true);
  assert.equal(claim.event.status, "processing");
  assert.equal(claim.event.attempts, 1);

  const duplicate = await claimPaymentEvent(db, {
    reference: "PSK-FRESH",
    orderId: ORDER,
    kind: "verify",
    amountMinor: 4000000,
  });
  assert.equal(duplicate.claimed, false, "the second caller does not double-process");
});
