import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAdminRole } from "../lib/admin-staff.ts";

/*
 * Order action menu, round 9.
 *
 * The screenshot lists View, Edit, View Payments, POS Invoice, Download Invoice,
 * Print Invoice and Print Waybill. This round keeps every action available to
 * whoever could already open the order, and makes Edit Admin-only — enforced on
 * the server, not just hidden in the menu.
 *
 * The role rule itself is tested directly. The route guards are read from
 * source, because a route handler cannot be imported without a Next.js request
 * context. Those checks are labelled as source assertions.
 */

/* ---------------------------------------------------------------- *
 * The role rule (executed)
 * ---------------------------------------------------------------- */

test("Edit is allowed for the existing Admin role", () => {
  assert.equal(isAdminRole("admin"), true);
});

test("Edit is refused for every other existing role", () => {
  /*
   * The project's built-in roles plus a custom one. No new role is introduced
   * here and none of these is granted anything.
   */
  for (const role of [
    "manager",
    "sales_representative",
    "cashier",
    "accountant",
    "cfo",
    "store_keeper",
    "custom_role_with_admin_in_the_name",
    "administrator",
    "",
    " ",
  ]) {
    assert.equal(isAdminRole(role), false, `${role || "(empty)"} must not be Admin`);
  }
});

test("the rule is an exact match, not a substring or an access level", () => {
  assert.equal(isAdminRole("admin "), false, "trailing space is not Admin");
  assert.equal(isAdminRole("Admin"), false, "case is normalised elsewhere, not guessed here");
  assert.equal(isAdminRole(null), false);
  assert.equal(isAdminRole(undefined), false);
  assert.equal(isAdminRole(123), false);
});

/* ---------------------------------------------------------------- *
 * The Edit action is enforced on the server
 * ---------------------------------------------------------------- */

const ORDER_ROUTE = readFileSync(
  new URL("../app/api/admin/orders/[id]/route.ts", import.meta.url),
  "utf8"
);

test("the edit action requires a signed-in session", () => {
  assert.match(ORDER_ROUTE, /getAdminSession\(\)/);
  assert.match(ORDER_ROUTE, /status:\s*401/);
});

test("the edit action refuses a signed-in non-Admin with 403", () => {
  const editBlock = ORDER_ROUTE.slice(
    ORDER_ROUTE.indexOf('action === "edit"'),
    ORDER_ROUTE.indexOf('action === "cancel"')
  );
  assert.ok(editBlock.length > 0, "the edit action exists");
  assert.match(editBlock, /if \(!isAdminRole\(session\.role\)\)/, "checks the role inside the action");
  assert.match(editBlock, /Only an Admin can edit an order/);
  assert.match(editBlock, /status:\s*403/, "403, not a silent success");
});

test("the edit action refuses before it writes anything", () => {
  const editBlock = ORDER_ROUTE.slice(
    ORDER_ROUTE.indexOf('action === "edit"'),
    ORDER_ROUTE.indexOf('action === "cancel"')
  );
  const roleAt = editBlock.indexOf("isAdminRole(");
  const writeAt = editBlock.indexOf("updateOne(");
  assert.ok(roleAt > 0);
  assert.ok(writeAt > roleAt, "the role is checked before the order is touched");
});

test("the edit action validates the phone with the shared rule", () => {
  const editBlock = ORDER_ROUTE.slice(
    ORDER_ROUTE.indexOf('action === "edit"'),
    ORDER_ROUTE.indexOf('action === "cancel"')
  );
  assert.match(editBlock, /validateCustomerPhone\(/);
});

test("the existing order actions are untouched", () => {
  /*
   * Cancelling, refunding, receiving a return and resolving a review already
   * had their own rules. This round adds Edit; it must not quietly widen the
   * others.
   */
  for (const action of ["cancel", "confirm_refund", "mark_return_received", "resolve_review"]) {
    assert.match(ORDER_ROUTE, new RegExp(`action === "${action}"`), `${action} still exists`);
  }
  assert.doesNotMatch(
    ORDER_ROUTE,
    /action === "edit"[\s\S]*?status:\s*"paid"/,
    "editing an order never marks it paid"
  );
});

/* ---------------------------------------------------------------- *
 * The menu
 * ---------------------------------------------------------------- */

const MENU = readFileSync(
  new URL("../app/admin/orders/OrderActionMenu.tsx", import.meta.url),
  "utf8"
);
const TABLE = readFileSync(
  new URL("../app/admin/orders/OrdersTable.tsx", import.meta.url),
  "utf8"
);
const DETAIL_PAGE = readFileSync(
  new URL("../app/admin/orders/[id]/page.tsx", import.meta.url),
  "utf8"
);
const EDIT_PAGE = readFileSync(
  new URL("../app/admin/orders/[id]/edit/page.tsx", import.meta.url),
  "utf8"
);

test("every action from the screenshot is in the menu", () => {
  for (const label of [
    "View",
    "Edit",
    "View Payments",
    "POS Invoice",
    "Download Invoice",
    "Print Invoice",
    "Print Waybill",
  ]) {
    assert.ok(MENU.includes(`label: "${label}"`), `${label} is offered`);
  }
});

test("Edit is the only Admin-only entry", () => {
  const adminOnly = MENU.match(/adminOnly: true/g) || [];
  assert.equal(adminOnly.length, 1, "exactly one action is restricted");
  const editLine = MENU.slice(MENU.indexOf('label: "Edit"'), MENU.indexOf('label: "View Payments"'));
  assert.match(editLine, /adminOnly: true/, "and it is Edit");
});

test("the menu drops Edit when the caller is not an Admin", () => {
  assert.match(MENU, /"adminOnly" in item && item\.adminOnly/, "checks the flag");
  assert.match(MENU, /\|\| flags\.canEdit/, "and uses the role passed in");
});

test("the table passes the role through, and keeps View for everyone", () => {
  assert.match(TABLE, /canEdit: Boolean\(isAdmin\)/, "the role decides Edit");
  assert.match(TABLE, /href=\{`\/admin\/orders\/\$\{encodeURIComponent\(order\.id\)\}`\}/, "View stays a plain link");
});

test("every menu destination is a real page", () => {
  /*
   * The screenshot names actions the codebase did not have. Rather than point
   * them at nothing, this round adds the pages; these assertions check that the
   * links in the menu and the pages on disk agree.
   */
  for (const path of ["payments", "invoice", "waybill", "edit"]) {
    assert.ok(
      new RegExp(`/admin/orders/\\$\\{[^}]+\\}/${path}`).test(MENU),
      `the menu links to the ${path} page`
    );
  }
  for (const query of ["?format=pos", "?download=1", "?print=1"]) {
    assert.ok(MENU.includes(query), `and uses ${query}`);
  }
  const pages = [
    "../app/admin/orders/[id]/payments/page.tsx",
    "../app/admin/orders/[id]/invoice/page.tsx",
    "../app/admin/orders/[id]/waybill/page.tsx",
    "../app/admin/orders/[id]/edit/page.tsx",
  ];
  for (const page of pages) {
    const source = readFileSync(new URL(page, import.meta.url), "utf8");
    assert.ok(source.length > 0, `${page} exists`);
  }
});

test("the detail page still shows the customer phone", () => {
  /*
   * The requirement is that a phone captured at POS appears wherever an order's
   * customer details are shown. The detail page already did; this pins it.
   */
  assert.match(DETAIL_PAGE, /order\.customer\.phone/);
});

test("the edit page refuses a non-Admin before rendering the form", () => {
  assert.match(EDIT_PAGE, /isAdminRole\(session\.role\)/);
  assert.match(EDIT_PAGE, /Editing an order is limited to the Admin role/);
});

test("the invoice prints the phone on the document", () => {
  const invoice = readFileSync(
    new URL("../app/admin/orders/[id]/invoice/page.tsx", import.meta.url),
    "utf8"
  );
  assert.match(invoice, /order\.customer\.phone/, "the invoice shows the phone");
  assert.match(invoice, /Thank you for shopping with Fluffy Mall/, "and is a customer-facing document");
});
