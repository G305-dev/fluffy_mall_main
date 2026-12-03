import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const storage = read("../lib/offline-pos.ts");
const dashboard = read("../app/admin/orders/OrdersDashboard.tsx");
const table = read("../app/admin/orders/OrdersTable.tsx");
const serviceWorker = read("../public/service-worker.js");
const offlinePage = read("../public/offline-orders.html");
const offlineScript = read("../public/offline-orders.js");
const nav = read("../components/AdminNav.tsx");

test("the Orders screen saves a bounded snapshot with only fields needed to view it", () => {
  assert.match(storage, /DB_VERSION = 2/);
  assert.match(storage, /createObjectStore\("orders-snapshot"/);
  assert.match(storage, /OFFLINE_ORDER_LIMIT = 500/);
  assert.match(storage, /customer:\s*\{\s*name: order\.customer\.name/);
  assert.doesNotMatch(storage.slice(storage.indexOf("orders: sorted.slice"), storage.indexOf("truncated:")), /address|notes|phone|email/);
  assert.match(dashboard, /cacheAdminOrders\(orders\)/);
  assert.match(dashboard, /if \(!isOnline \|\| !navigator\.onLine\) return/);
});

test("logout clears cached order data while preserving the pending POS sale store", () => {
  const logoutClear = storage.slice(storage.indexOf("export async function clearPosPrivateCache"));
  assert.match(logoutClear, /clearCachedAdminOrders\(\)/);
  assert.match(storage, /clearCachedAdminOrders[\s\S]*?orders-snapshot[\s\S]*?\.clear\(\)/);
  assert.match(storage, /removeOfflineSale[\s\S]*?pending-sales/);
});

test("the service worker serves the read-only Orders shell after an offline navigation", () => {
  assert.match(serviceWorker, /cache\.addAll\(\[[\s\S]*ORDERS_OFFLINE_PAGE[\s\S]*offline-orders\.js/);
  assert.match(serviceWorker, /request\.mode === "navigate" && url\.pathname === ORDERS_PATH/);
  assert.match(serviceWorker, /caches\.match\(ORDERS_OFFLINE_PAGE/);
  assert.match(offlinePage, /read-only snapshot/);
  assert.match(offlineScript, /orders-snapshot/);
});

test("offline Orders is read-only and includes pending POS sales separately", () => {
  assert.match(dashboard, /canCreate=\{isAdmin && isOnline\}/);
  assert.match(table, /isOnline && <OrderActionMenu/);
  assert.match(table, /isOnline && <Link/);
  assert.match(offlineScript, /read\(db, "pending-sales"\)/);
  assert.match(offlineScript, /not yet confirmed as server orders|Pending sync/);
  assert.match(offlinePage, /payment, and fulfilment actions need internet/);
});

test("Orders navigation uses full page loads so the service worker can provide its offline shell", () => {
  assert.match(nav, /<Link\s+href="\/admin\/orders"[\s\S]*window\.location\.assign/);
  assert.match(nav, /<Link\s+key=\{label\}[\s\S]*href=\{href\}[\s\S]*window\.location\.assign/);
});
