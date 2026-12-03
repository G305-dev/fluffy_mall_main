# Round 9 — POS phone, stock adjustments, Admin-only order creation, order action menu

**Base commit:** `a7cd1c6fd5fd7a8b4787ca62e5f0260b98477e3e`
(`Merge pull request #10 from G305-dev/feat/admin-business-dashboard` — the Round 8 dashboard, already merged upstream)

**Built on:** a fresh worktree at that commit, with `origin/main` re-fetched first and confirmed to still be `a7cd1c6` before any code was written.

**Nothing was pushed, committed, merged or deployed.** Zero commits were created; every change is an uncommitted working-tree edit.

---

## 0. What was delivered

| # | Requirement | Status |
|---|---|---|
| 1 | POS phone required, validated on form **and** server, saved, shown, customer reused | Done |
| 2 | Stock adjustment screen (`Add New Adjustment`, `Stock Reconciliation`, search, history table) | Done, Admin-only |
| 3 | Admin-only **Add New Order** on the orders page, enforced in the API | Done |
| 4 | Order action menu (View, Edit, View Payments, POS Invoice, Download Invoice, Print Invoice, Print Waybill) | Done, Edit Admin-only |

**8 files modified, 17 added, 4 new test files.** No dependency was added and no new role was created.

---

## 1. POS — phone number required

**Problem found:** `customerPhone` was already plumbed end-to-end, but the form labelled it *(optional)* and the API accepted any string (or none).

**Shared rule — `lib/customer-phone.ts` (new).** One validator, used by the POS form, the POS API, the add-order form and its API, and the edit action, so the form and the server cannot drift apart.

Accepted and normalised to one stored shape:

| Input | Stored |
|---|---|
| `08012345678` | `08012345678` |
| `8012345678` | `08012345678` |
| `+2348012345678` | `08012345678` |
| `0801 234 5678`, `0801-234-5678`, `(0801) 234 5678` | `08012345678` |
| `+447911123456` | `+447911123456` |

Refused: empty, letters/junk, fewer than 10 or more than 13 digits, and single-digit padding (`0000000000`). `0800…` is accepted on purpose — it is a real Nigerian toll-free range.

**Server (`app/api/admin/pos/route.ts`).** The phone is validated **before** the transaction opens, so a refused sale never moves stock. Returns `400` with the specific reason.

**Form (`app/admin/pos/PosWorkspace.tsx`).** Labelled `Customer phone *` with `required aria-required`, a `role="alert"` inline error, and the submit button disabled until a number is typed. It validates before sending and posts the **normalised** value.

**Customer reuse.** The `customers` collection is keyed by **email** (login accounts), so a phone cannot live there. Instead the POS looks up the most recent previous order with the same **normalised** phone and reuses that name when staff leave the name blank. A typed name always wins. Verified live: a sale entered as `+2348012345678` with no name came back named from the earlier `08012345678` sale, stored as `08012345678`.

**Where it shows:** order detail (already), **invoice**, **POS receipt**, and **waybill**.

---

## 2. Stock adjustment screen

**New page:** `/admin/inventory/adjustments` — the nav item *Stock adjustment* was a dead "Soon" placeholder and now points here.

**Search** by product, reason or staff. **History table** with exactly the requested columns: **Product, Quantity, Account, Notes, Created At, Created By**.

- Only `source: "adjustment"` movements appear; POS sales and website holds are not adjustments and would make the history unreadable.
- Product and variant names resolve from the catalogue already loaded for the page (one query per page, not one per row).
- **Product** also shows `before → after` under the name, so the direction of a `set` is unambiguous.
- **Quantity** is signed and colour-coded (`+10`, `−2`).

**`Add New Adjustment`** — pick product or variant, choose *Remove units / Add units / Set counted quantity*, enter a whole-number quantity and a mandatory reason.

**`Stock Reconciliation`** — add several products, type the counted quantity for each, see the live difference per line, one shared reason. Only differing lines are recorded.

**No second stock ledger.** Both flows post to the existing `/api/admin/inventory/adjust`, which calls `adjustStock`. The ledger entry is handed to `adjustStock` via its `movement` hook and stored **in the same document update** as the quantity change — a crash between the two cannot leave an unexplained stock change. A test asserts the route contains no separate `recordMovement(` call.

**Permissions — existing Admin only.** `getAdminSession()` + `isAdminRole(session.role)`, checked **before the request body is parsed**. No new permission and no other role gained anything. A non-Admin gets `403`, and the page tells them plainly: *"You can view adjustments but not create them."*

**Validation, all server-side:** non-negative whole numbers (rejects `-5`, `2.5`, `"1e3"`, `""`), a mandatory reason, and `expectedBefore` so a sale landing while the form is open is refused with `409` and the real current number instead of overwriting it.

> **Limitation — the Account column.** This system has **no chart of accounts**, no GL, and no account field on a stock movement. Rather than invent values such as "Inventory shrinkage", the column shows an explicit **Not tracked** placeholder, the header hint says so, and a footnote on the page explains it. **Created By** carries the actor (`session.email || name`). Adding real accounts would need a chart of accounts and a mapping from movement source — a separate change, not a guess.

---

## 3. Add New Order — Admin only

**Button** sits under the orders page heading, rendered only when `isAdminRole(session.role)`.

**Enforced in the API**, not just hidden: `/api/admin/orders/create` returns `401` with no session and `403` for a signed-in non-Admin.

**Stock safety — it reuses the checkout primitive.** The route is a thin wrapper over `placeOrder` (`lib/orders/checkout.ts`), the same function a website checkout uses:

- items are priced by `resolveAvailableOrderItems` from the catalogue, so a tampered payload cannot set its own price or total;
- stock is held by `placeOrder`, which writes the hold, the order and the ledger together;
- **it never writes `products`** — a test asserts the route contains no `updateOne(` and no `$set`/`$inc`;
- an order for more than is in stock returns `409` naming the product and quantity available, and leaves nothing behind that could be paid.

**Idempotency.** One `Idempotency-Key` per opened form, reused on every submit. A retry returns the original order with `replayed: true`. Verified live: replaying the same key left the order count and the stock figure unchanged.

**Payment.** Every order is created `status: "pending_payment"` with `payment.status: "pending"`. It **cannot** mark an order paid — a test asserts `status: "paid"` never appears in the route.

**Validation:** customer name and phone required (shared rule), optional email checked for shape, fulfilment `delivery|pickup`, delivery state/city/address required for delivery, payment method `bank|paystack`, 1–50 line items, whole quantities ≥ 1, and duplicate lines merged so one product cannot be reserved twice.

---

## 4. Order action menu

The single *View* link in each row became the menu from the screenshot. **View** stays a plain link; the menu holds the rest.

| Action | Who |
|---|---|
| View, View Payments, POS Invoice, Download Invoice, Print Invoice, Print Waybill | Everyone who can already open the order — **unchanged** |
| **Edit** | **Admin only** |

**Enforced server-side.** `PATCH /api/admin/orders/[id]` with `action: "edit"` checks `isAdminRole` **before any write** and returns `403`. Verified live: anon `401`, sales `403`, manager `403`, admin `200`.

**None of these existed before.** There was no invoice, payments, waybill or edit endpoint anywhere in `app/api`. They were built rather than pointed at nothing:

- **`/invoice`** — one document, three views: default, `?format=pos` (narrow receipt), `?print=1` (prints on load), `?download=1`. Shows the customer phone, line items, subtotal, discount, delivery, pickup discount and total.
- **`/payments`** — read-only. The order's payment block plus any `payment_events` rows. It **cannot** change a payment; confirming, refunding and reviewing stay on the existing order actions.
- **`/waybill`** — consignee, phone, address and items with signature lines, and no money. A pickup order says there is no waybill instead of printing an empty one.
- **`/edit`** — Admin-only; the page refuses a non-Admin before rendering the form.

**Edit scope was deliberately narrowed.** It changes the customer's name, phone, email, delivery address/state/city and notes — and nothing else. Quantities, prices and payment are not editable: a wrong quantity is a cancel or a return, both of which already put stock back exactly once. Verified live: sending `total: 1` and `payment.status: "refunded"` left the order at `20000` and `paid`. Sending `status: "refunded"` is refused by the pre-existing guard.

**Existing behaviour preserved.** `cancel`, `confirm_refund`, `mark_return_received` and `resolve_review` are untouched; a test asserts all four still exist. Verified live that a **sales representative** can still cancel an order (`200`, status → `cancelled`).

**No staff access was widened.** The existing middleware already confines a `sales_representative` to `/admin`, `/admin/orders*` and `/admin/pos`. Every new page sits inside that set, so a sales rep reaching a new page inherits the same access they had to the old one; Edit is refused in the API regardless.

---

## 5. Checks actually run

All commands run in `/home/user/work9` on the exact state delivered.

| Command | Result |
|---|---|
| `npx tsc --noEmit` | **0 errors** |
| `npm run lint` | **✔ No ESLint warnings or errors** |
| `npm test` | **353 / 353 pass, 0 fail** (290 before this round + 63 new) |
| `NODE_OPTIONS="--max-old-space-size=900" npm run build` | **✓ Compiled successfully**; **66/66** static pages; 96 routes |
| `git status` | 8 modified + 17 added; **0 commits created** |

**New tests — 63 assertions across 4 files:**

| File | Tests | Covers |
|---|---|---|
| `tests/pos-customer-phone.test.mjs` | 16 | Validation and normalisation; server refuses a bad phone *before* the transaction; form marks the field required and blocks submit; customer reuse by normalised phone |
| `tests/stock-adjustments.test.mjs` | 17 | Real `adjustStock` against `FakeDb`: add/remove/set, never below zero, variant isolation, stale `expectedBefore` refused, ledger written in the same update, no orphaned entry on failure, whole-number rules, history filtered to adjustments newest-first; Admin-only guard; honest Account placeholder |
| `tests/admin-order-create.test.mjs` | 14 | Real `placeOrder`: stock held (not overwritten), variant isolation, insufficient stock refused with nothing left payable, **same key twice → one order and one hold**, catalogue pricing, route never writes `products`, never marks paid |
| `tests/order-actions-access.test.mjs` | 16 | Edit allowed for Admin only across every other existing role; `403` inside the edit action and before any write; all seven menu entries; every destination is a real page |

Where a claim needed a route handler, it is tested by reading the route source — a route needs a Next.js request context and cannot be imported. Those tests say so in a comment rather than pretending to execute the handler.

**Live verification** (real MongoDB 7.0 replica set + `next start`, all three roles seeded and logged in):

```
stock adjust   anon 401 · manager 403 · sales 403 · admin 200 (before 24 → after 21)
adjust reject  negative 400 · 2.5 400 · no reason 400 · stale expectedBefore 409 + currentStock
POS sale       no phone 400 · "+2348012345678" 201, stored 08012345678, name reused
create order   anon 401 · sales 403 · manager 403 · admin 201 pending_payment
replay key     200 replayed:true — order count and stock unchanged
create reject  bad phone 400 · no name 400 · qty 0 400 · too many 409 (names the product)
edit order     anon 401 · sales 403 · manager 403 · admin 200, phone normalised on save
edit ignores   total:1 + payment refunded → total stays 20000, payment stays paid
pages          order/edit/payments/invoice/waybill all 200 for staff, 307 anon
               sales sees "Editing an order is limited to the Admin role"
```

**Environment note:** the POS route uses MongoDB transactions, which a standalone server rejects (`Transaction numbers are only allowed on a replica set member or mongos`). That is an environment requirement, not a code change — the live run above used a single-node replica set, which is how production should be deployed.

---

## 6. Remaining limitations, stated plainly

1. **Account column** — no chart of accounts exists, so it shows **Not tracked**. Reported here rather than invented.
2. **Customer reuse is by phone across orders** — not a customer database. The `customers` collection is keyed by email login, so a walk-in customer's history lives on their orders. Normalising the phone makes different spellings collide correctly; it does not create a customer record.
3. **Download Invoice produces an HTML file**, not a PDF. Adding a PDF library for something the browser can already print or save was not worth a new dependency. Filename: `invoice-<order id>.html`.
4. **Phone validation checks shape, not ownership.** It cannot prove the number belongs to the customer; that needs an SMS verification step the shop does not have.
5. **Reconciliation writes one request per line.** A line that clashes is reported while the others stand; it does not roll back the whole batch. The result names exactly which lines were refused.
6. **Edit cannot change products or money** — by design, as explained in §4.
7. **`data/orders.json` and `data/customers.json` are empty (1 byte) in the repo**, so `npm run seed` fails on them. That is pre-existing and unrelated; it was worked around locally for the live run and the files were restored to their committed state. It is worth fixing separately.
8. **No screenshots of the new pages were captured** — the in-app preview cannot reach a local server. The pages were verified by asserting the rendered HTML of each route, listed above.
