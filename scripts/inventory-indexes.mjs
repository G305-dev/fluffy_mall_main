#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────
//  scripts/inventory-indexes.mjs
//
//  Creates the indexes the reservation and audit code relies on.
//
//      npm run inventory:indexes
//
//  Safe to run more than once: createIndex is a no-op when the index already
//  exists. Run it once per environment after deploying.
// ─────────────────────────────────────────────────────────────

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

function loadDotEnv() {
  const envPath = path.join(process.cwd(), ".env.local");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadDotEnv();

if (!process.env.MONGODB_URI) {
  console.error("MONGODB_URI is not set. Add it to .env.local first.");
  process.exit(1);
}

const { getDb } = await import("../lib/mongo.ts");
const db = await getDb();

const indexes = [
  // One live reservation per order, and a fast sweep query.
  ["stock_reservations", { _id: 1 }, { unique: true }],
  ["stock_reservations", { status: 1, expiresAt: 1 }, {}],
  ["stock_reservations", { email: 1, status: 1 }, {}],

  // The ledger. _id is derived from the claim key, so uniqueness is free.
  ["stock_movements", { createdAt: -1 }, {}],
  ["stock_movements", { productId: 1, createdAt: -1 }, {}],
  ["stock_movements", { source: 1, createdAt: -1 }, {}],
  ["stock_movements", { reference: 1 }, {}],

  // Payment events are keyed by reference for idempotency.
  ["payment_events", { _id: 1 }, { unique: true }],
  ["payment_events", { orderId: 1 }, {}],
  ["payment_events", { status: 1, claimExpiresAt: 1 }, {}],

  /*
   * Checkout attempts. The key is the idempotency key, so uniqueness is what
   * makes a repeated request land on the same attempt rather than creating a
   * second order.
   */
  ["checkout_attempts", { _id: 1 }, { unique: true }],
  ["checkout_attempts", { status: 1, updatedAt: 1 }, {}],

  // Import batches, for the recovery scan.
  ["import_batches", { _id: 1 }, { unique: true }],
  ["import_batches", { status: 1, updatedAt: 1 }, {}],

  /*
   * Ledger entries a stock change still owes, and products a half-finished
   * import touched. Both are sparse: the normal case is that these fields are
   * absent, and the scan for them must stay cheap.
   */
  ["products", { "~pendingMovements": 1 }, { sparse: true }],
  ["products", { "~importStamp.batchId": 1 }, { sparse: true }],
];

let created = 0;
for (const [collection, spec, options] of indexes) {
  await db.collection(collection).createIndex(spec, options);
  created += 1;
  console.log(`  ${collection} ${JSON.stringify(spec)}`);
}

console.log(`Ensured ${created} index definitions.`);
process.exit(0);
