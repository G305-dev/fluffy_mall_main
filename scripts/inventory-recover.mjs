#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────
//  scripts/inventory-recover.mjs
//
//  Finish or undo work that was interrupted.
//
//      npm run inventory:recover
//
//  This is the operator's tool for the states a crash can leave behind:
//
//    stalled checkouts  units taken but the checkout never finished
//                       -> rolled back, units returned
//    unfinished imports a product import stopped part-way
//                       -> rolled back to the pre-import catalogue
//
//  Both are safe to run twice: every step is idempotent. Nothing here touches
//  a reservation that is actively held by a live worker, or an import that is
//  still being applied.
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
const { runRecovery } = await import("../lib/inventory/recovery.ts");

const db = await getDb();

console.log("Inventory recovery");
console.log("------------------");

/*
 * One pass. Every step inside is idempotent, so this command may be
 * interrupted and re-run at any point.
 */
const report = await runRecovery(db);

console.log(`Interrupted checkouts: ${report.checkouts.found}`);
console.log(`  recovered ............ ${report.checkouts.recovered}`);
for (const error of report.checkouts.errors) {
  console.log(`  FAILED TO RECOVER .... ${error}`);
}
for (const entry of report.checkouts.unresolved) {
  console.log(
    `  STILL STALLED ........ ${entry.checkoutKey} (order ${entry.orderId}, status ${entry.status})`
  );
}

console.log(`Ledger entries owed: ${report.ledger.owedBefore}`);
console.log(`  written .............. ${report.ledger.drained}`);
console.log(`  still owing .......... ${report.ledger.owedAfter}`);

console.log(`Interrupted imports: ${report.imports.found}`);
for (const entry of report.imports.batches) {
  console.log(
    `  ${entry.id}: ${entry.rolledBack} row(s) rolled back${entry.complete ? "" : " — INCOMPLETE"}`
  );
}

console.log("");

if (report.incomplete) {
  console.log("RECOVERY INCOMPLETE — work remains. See the items below.");
  if (report.checkouts.errors.length) {
    console.log(`  ${report.checkouts.errors.length} checkout recovery attempt(s) FAILED:`);
    for (const error of report.checkouts.errors) console.log(`    ${error}`);
  }
  if (report.checkouts.unresolved.length) {
    console.log(
      `  ${report.checkouts.unresolved.length} stalled checkout(s) are STILL stalled after recovery.`
    );
    for (const entry of report.checkouts.unresolved) {
      console.log(`    ${entry.checkoutKey} (order ${entry.orderId})`);
    }
  }
  if (report.outstanding.owedMovements > 0) {
    console.log(`  ${report.outstanding.owedMovements} ledger entry/entries are still owed.`);
  }
  for (const batch of report.outstanding.openBatches) {
    console.log(`  import ${batch._id} is still '${batch.status}'.`);
  }
  for (const id of report.outstanding.incompleteBatches) {
    console.log(`  import ${id} could not be fully rolled back.`);
  }
  if (report.outstanding.manualReview?.length) {
    console.log("");
    console.log(
      `  ${report.outstanding.manualReview.length} product(s) need a person to review them:`
    );
    for (const item of report.outstanding.manualReview) {
      console.log(`    ${item.productId}  (import ${item.batchId})`);
      console.log(`      ${item.reason}`);
    }
    console.log("");
    console.log(
      "  These were kept on purpose: removing them would break an order or erase"
    );
    console.log(
      "  somebody's work. Decide by hand, then clear manualReview on the batch."
    );
  }
  console.log("");
  console.log("  Fix the cause, then run this command again.");
  process.exit(1);
}

/*
 * Nothing actionable is left. A checkout that is merely too recent may still
 * be in flight in another process; it is not a failure and needs no action
 * beyond running this command again after the stall window.
 */
const recent = report.outstanding.stalledCheckouts.length;
if (recent) {
  console.log(
    `${recent} checkout(s) are younger than the 2-minute stall window and may still be in flight.`
  );
  console.log("  No action needed now; run this command again shortly to confirm.");
} else {
  console.log("Recovery complete; nothing outstanding.");
}

process.exit(0);
