#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────
//  scripts/release-expired.mjs
//
//  Releases stock holds whose checkout window has passed.
//
//  Use this when the deployment has no cron scheduler, or to clear a backlog
//  by hand:
//
//      npm run inventory:release
//
//  Safe to run as often as you like. A hold that is already released is
//  skipped, and the units are never put back twice.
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
const { releaseExpiredReservations } = await import("../lib/orders/lifecycle.ts");

const db = await getDb();
const result = await releaseExpiredReservations(db, {});

console.log(
  `Checked ${result.checked} expired hold(s): released ${result.released}, ` +
    `restored ${result.restored} line(s), skipped ${result.skipped}.`
);

process.exit(0);
