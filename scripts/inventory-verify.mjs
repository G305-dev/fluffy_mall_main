#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────
//  scripts/inventory-verify.mjs
//
//  Read-only health check for the reservation system.
//
//      npm run inventory:verify
//
//  Prints counts and flags anything that looks wrong, such as a hold left
//  beyond its expiry or an order whose payment succeeded but whose stock was
//  never settled. Changes nothing.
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
const { checkInventoryHealth } = await import("../lib/inventory/health.ts");
const { COLLECTIONS } = await import("../lib/mongo.ts");

const db = await getDb();
const health = await checkInventoryHealth(db);

console.log("Inventory health");
console.log("----------------");
console.log(`  Live holds ................ ${health.liveHolds}`);
console.log(
  `  Overdue holds ............. ${health.overdueHolds}${health.overdueHolds ? "  <-- the sweep may not be running" : ""}`
);
console.log(`  Payment events processing . ${health.stuckEvents}`);
console.log(`  Orders needing review ..... ${health.needsReview}`);
console.log(`  Refunds awaiting staff .... ${health.awaitingRefund}`);
console.log(`  Movement records .......... ${health.movements}`);
console.log(
  `  Stalled checkouts ......... ${health.stalledCheckouts}${health.stalledCheckouts ? "  <-- run: npm run inventory:recover" : ""}`
);
console.log(
  `  Unfinished imports ........ ${health.unfinishedImports}${health.unfinishedImports ? "  <-- run: npm run inventory:recover" : ""}`
);
console.log(
  `  Orphaned holds ............ ${health.orphanedHolds}${health.orphanedHolds ? "  <-- FAIL: units held by no order" : ""}`
);
console.log(
  `  Ledger entries owed ....... ${health.owedMovements}${health.owedMovements ? "  <-- run: npm run inventory:recover" : ""}`
);
console.log(
  `  Products mid-import ....... ${health.productsMidImport}${health.productsMidImport ? "  <-- run: npm run inventory:recover" : ""}`
);

if (!process.env.CRON_SECRET) {
  console.log("");
  console.log("  NOTE: CRON_SECRET is not set, so automatic expiry is disabled.");
}

for (const warning of health.warnings) {
  console.log(`  warning: ${warning}`);
}

/* Detail lines for the worst offenders, so the operator can act on them. */
const overdue = await db
  .collection(COLLECTIONS.RESERVATIONS)
  .find({ status: "active" })
  .toArray();
for (const entry of overdue.slice(0, 10)) {
  if (new Date(entry.expiresAt).getTime() < Date.now()) {
    console.log(`  overdue: ${entry._id} (order ${entry.orderId}) expired ${entry.expiresAt}`);
  }
}

console.log("");
if (health.needsRecovery) {
  console.log("  Recovery is required. Run `npm run inventory:recover`, then run this again.");
  process.exit(1);
}

console.log("  No recovery outstanding.");
process.exit(0);
