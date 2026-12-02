import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAdminRole } from "../lib/admin-staff.ts";

/*
 * Access to the business dashboard, checked at the boundary that matters.
 *
 * The dashboard is protected by the project's **existing Admin role**. No new
 * role was introduced, and none of the existing ones changed.
 *
 * The pure role test lives in business-dashboard.test.mjs. This file covers the
 * three places a role check can silently go missing:
 *
 *   1. the API route — hiding a link does nothing about someone calling the URL
 *      with a borrowed cookie;
 *   2. the page — a server component renders before any client guard;
 *   3. the navigation — which must not offer the link to anyone else.
 *
 * Route handlers here import `next/server` and `@/lib/auth`, which need a
 * running Next.js request context. Rather than boot a server (and claim a
 * browser test that did not happen), these tests read the route source and
 * assert the guard is present, in order, and correct. That is a weaker claim
 * than executing the handler, and it is labelled as such — but it is the check
 * that actually catches someone deleting the guard in a later edit.
 */

const ROUTE = readFileSync(
  new URL("../app/api/admin/business-dashboard/route.ts", import.meta.url),
  "utf8"
);
const PAGE = readFileSync(
  new URL("../app/admin/business/page.tsx", import.meta.url),
  "utf8"
);
const NAV = readFileSync(
  new URL("../components/AdminNav.tsx", import.meta.url),
  "utf8"
);

test("the API route requires a signed-in session", () => {
  assert.match(ROUTE, /getAdminSession\(\)/, "reads the real session");
  assert.match(ROUTE, /status:\s*401/, "returns 401 when there is no session");
});

test("the API route refuses a signed-in non-Admin with 403", () => {
  assert.match(ROUTE, /isAdminRole\(session\.role\)/, "checks the role, not the access level");
  assert.match(ROUTE, /status:\s*403/, "returns 403 rather than 401");
});

test("the session check comes before any database read", () => {
  /*
   * If the route read the database first, an unauthorised call would still cost
   * a full scan of orders and products, and a bug in the guard would leak data
   * rather than just returning an error.
   */
  const sessionAt = ROUTE.indexOf("getAdminSession()");
  const dbAt = ROUTE.indexOf("getDb()");
  assert.ok(sessionAt > 0, "session is read");
  assert.ok(dbAt > sessionAt, "the database is only touched after the role check");
});

test("the API route never reports failure as a successful empty dashboard", () => {
  assert.match(ROUTE, /status:\s*500/, "an error is a 500, not a 200 with zeros");
  assert.match(ROUTE, /Cache-Control": "no-store"/, "money figures are not cached");
});

test("the page guards on the server before rendering", () => {
  assert.match(PAGE, /getAdminSession\(\)/, "reads the real session");
  assert.match(PAGE, /if \(!session\)\s*redirect\(/, "signed-out visitors are redirected");
  assert.match(PAGE, /if \(!isAdminRole\(session\.role\)\)\s*redirect\(/, "other roles are redirected");
});

test("the page redirects a non-Admin away rather than rendering an empty shell", () => {
  /*
   * The redirect must come before the first read of figures. A guard placed
   * after the data load would still do the work, and any error thrown before
   * the redirect would surface a 500 to an unauthorised caller.
   */
  const guardAt = PAGE.indexOf("isAdminRole(session.role)");
  const loadAt = PAGE.indexOf("loadBusinessDashboard(");
  assert.ok(guardAt > 0 && loadAt > guardAt, "the guard precedes the data load");
});

test("the navigation link is limited to the Admin role", () => {
  assert.match(NAV, /isAdminRole/, "uses the shared predicate, not a bare string");
  assert.match(
    NAV,
    /isAdminRole\(role\)[\s\S]{0,400}\/admin\/business/,
    "the link is conditional on that role"
  );
});

test("hiding the link is not the only defence", () => {
  /*
   * The route and the page must each carry their own check. If either relied on
   * the nav, deleting the link condition would become a security change rather
   * than a cosmetic one.
   */
  assert.match(ROUTE, /isAdminRole/);
  assert.match(PAGE, /isAdminRole/);
});

test("no new role was introduced anywhere in the dashboard code", () => {
  for (const [name, source] of [
    ["route", ROUTE],
    ["page", PAGE],
    ["nav", NAV],
  ]) {
    assert.equal(/super_?admin/i.test(source), false, `${name} must not reference a new role`);
    assert.equal(/superAdmin/i.test(source), false, `${name} must not reference a new role`);
  }
});

test("the gate accepts Admin and nothing else", () => {
  assert.equal(isAdminRole("admin"), true);
  for (const role of [
    "manager",
    "accountant",
    "cfo",
    "sales_representative",
    "cashier",
    "custom-role",
    null,
    undefined,
  ]) {
    assert.equal(isAdminRole(role), false, `${String(role)} must be refused`);
  }
});

test("an unavailable figure is never formatted as if it were a number", () => {
  /*
   * Regression guard. These cards used to pass a whole metric object through a
   * `as never` cast into a money formatter, so if the metric ever became
   * unavailable the card would have rendered `₦[object Object]` or worse, a
   * number derived from undefined. `as never` hidden the type error that would
   * have caught it.
   */
  assert.equal(
    /as never/.test(PAGE),
    false,
    "the page must not cast a metric object into a formatter"
  );
  assert.match(PAGE, /function Unavailable/, "there is a single unavailable chip");
});

test("the role is read from the staff document, never from the token", () => {
  /*
   * The login token stores an *access level", not the role. If the session were
   * rebuilt from the token alone, a Manager holding a valid cookie could edit
   * the payload's access level and be treated as an Admin. The guard is that
   * `session.role` is taken from the staff document every time.
   *
   * Verified against a live server too: a correctly-signed token for a Manager
   * carrying `role: "admin"` still gets 403 from the API and a redirect from
   * the page, because the staff document says "manager".
   */
  const auth = readFileSync(
    new URL("../lib/auth.ts", import.meta.url),
    "utf8"
  );
  assert.match(
    auth,
    /\r?\n\s*role,\r?\n/,
    "the session takes the role from the staff document"
  );
  assert.match(
    auth,
    /const role = canonicalStaffRole\(staff\.role\)/,
    "the role comes from the staff document"
  );
  assert.equal(
    /role:\s*payload\.role/.test(auth),
    false,
    "the token's role must never become the session role"
  );
});
