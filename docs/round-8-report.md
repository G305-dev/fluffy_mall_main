# Round 8 (revised) — Business Dashboard on the confirmed latest `main`

Prepared 2 December 2026. **Base commit: `7ada3ee2d98e6cf14745f78e06291386e1e715e3`.**
Nothing was committed, pushed, merged or deployed.

---

## 0. Read this first — what changed from the previous delivery

The previous Round 8 package was built on `eec0cd5` because this environment had
no git remote and no newer `main` was reachable. With the repository URL
supplied, `main` was fetched and it **had moved five commits ahead**:

```
$ git remote add origin https://github.com/G305-dev/fluffy_mall_main.git
$ git fetch origin main
   eec0cd5..7ada3ee  main -> origin/main

7ada3ee  Merge pull request #9 from G305-dev/fix/checkout-session-delivery-emails
a2a8a36  fix: secure checkout and payment flows
6a37c76  Merge pull request #8 from G305-dev/feat/inventory-stock-safety-review
41bbc4c  fix: move stock expiry scheduler off Vercel
e349540  feat: add inventory stock safety
```

**The previous package must not be applied to this branch.** Had it been, it
would have done real damage, and two specific examples are documented in
section 5. This revision is built on `7ada3ee` and on nothing else.

## 1. What merging upstream changed about this work

Three of the four things the old package shipped are **already on `main`**, done
better or identically, so they have been dropped from this package:

| Previously shipped | Status on `7ada3ee` |
| --- | --- |
| `.github/workflows/release-expired-stock.yml` | **Already merged**, by commit `41bbc4c` |
| `app/api/cron/release-expired/route.ts` | **Already merged** |
| `lib/admin-inventory.ts`, `lib/product-costs.ts`, `lib/types.ts`, `lib/mongo.ts` | **Already merged** — byte-identical to the copies the old ZIP carried; they shipped only because `eec0cd5` predated the inventory merge |
| `lib/orders/lifecycle.ts`, `lib/stock-movements.ts`, `lib/inventory/*`, `lib/reservations/*` | **Already merged** |
| `vercel.json` | Correctly absent; the merged workflow replaced the Vercel cron |

The merged workflow is slightly different from mine and **is kept as-is**: it
posts to `$STOCK_RELEASE_ENDPOINT` from a repository *variable* rather than
building the URL from `APP_BASE_URL`. That is the merged choice and this round
does not touch it. Requirement met either way: the scheduler is GitHub Actions,
and there is no `vercel.json` and no Vercel cron on `7ada3ee`.

So this package is now genuinely small: **8 files**, listed in section 4.

## 2. Authorisation — the existing Admin role, nothing new

- **No Super Admin role exists.** `SUPER_ADMIN_ROLE`, `isSuperAdmin` and
  `staffSessionFrom` are absent from `7ada3ee` and absent from this package.
  `BUILT_IN_STAFF_ROLES` on `main` is the original five.
- Protection is one new exported predicate, **`isAdminRole(role)`** in
  `lib/admin-staff.ts`: an exact match on `canonicalStaffRole(role) === "admin"`.
  No substring, no prefix, no fallback to the broader access level.

Enforced in three places, two of them real:

| Layer | Behaviour |
| --- | --- |
| API `app/api/admin/business-dashboard/route.ts` | **401** with no session, **403** for any non-Admin. Both checks run **before** `getDb()`. Failures return **500**, never a partly-filled 200. `Cache-Control: no-store`. |
| Page `app/admin/business/page.tsx` | Signed out → `redirect("/admin/login?next=%2Fadmin%2Fbusiness")`. Non-Admin → `redirect("/admin")`. Both happen **before** `loadBusinessDashboard`. |
| `components/AdminNav.tsx` | Link shown only to Admins. Courtesy only — the server refuses regardless. |

`lib/auth.ts` is **not touched**. The merged version is already correct: it
resolves `role` from the staff document, so the token cannot carry admin rights.
The old package's copy of that file is deliberately excluded — see section 5.

## 3. The design requirement that nearly broke: Next.js 15

`main` upgraded **Next.js 14.2.5 → 15.5.29**. On 15, a page's `searchParams` is a
**Promise**. The Round 8 page was written for 14 and declared it as a plain
object.

This is worth spelling out because `tsc --noEmit` **passed** and `next build`
**failed** — the build runs its own route-type check that the standalone
typecheck does not:

```
Type error: Type '{ searchParams: Record<string, string | string[] | undefined>; }'
does not satisfy the constraint 'PageProps'.
  Types of property 'searchParams' are incompatible.
    Type '...' is missing the following properties from type 'Promise<any>':
    then, catch, finally, [Symbol.toStringTag]
```

Fixed by matching the merged pages (`app/admin/inventory/page.tsx`,
`app/admin/reports/page.tsx`, `app/shop/page.tsx` all do the same):

```ts
searchParams: Promise<Record<string, string | string[] | undefined>>;
...
const query = await searchParams;
```

The filter tabs read `query.period` too, not just the initial window. **This is
the one code change this revision makes beyond the original Round 8 files**, and
it exists solely because of the Next 15 upgrade.

## 4. Exactly what is in the package

Eight files. Nothing else.

| Path | State on `7ada3ee` | Why it ships |
| --- | --- | --- |
| `lib/admin-business-dashboard.ts` | new | All figures: date window, sale definition, sales, cost of goods sold, cash flow, inventory, attention counts, notes. |
| `app/admin/business/page.tsx` | new | The page. Server-rendered, gated before any data is read, Next 15 `searchParams`. |
| `app/api/admin/business-dashboard/route.ts` | new | JSON version, gated on the server. |
| `lib/admin-staff.ts` | modified (+14 lines, additive) | Adds `isAdminRole`. |
| `components/AdminNav.tsx` | modified (+18 lines, additive) | Adds the Admin-only link. |
| `app/admin/staff/StaffMembers.tsx` | modified (copy only) | Access-level sentence mentions the dashboard. Purely text. |
| `tests/business-dashboard.test.mjs` | new | 28 tests. |
| `tests/business-dashboard-access.test.mjs` | new | 12 tests. |

**Not included, deliberately:** `package.json`, `package-lock.json`, `tsconfig.json`,
`lib/auth.ts`, `lib/admin-inventory.ts`, `lib/product-costs.ts`, `lib/types.ts`,
`lib/mongo.ts`, `lib/orders/*`, `lib/inventory/*`, `lib/reservations/*`,
`lib/stock-*.ts`, `app/api/cron/*`, `.github/workflows/*`, and every checkout,
payment and email file. All of that is already on `7ada3ee` and this package has
no business overwriting it.

## 5. Files that could conflict with newer merged work

Three of the eight deserve flagging. All three were checked by diffing against
`origin/main` rather than assumed safe.

**`components/AdminNav.tsx` — the only file with real conflict risk.**
Merged `main` changed this file substantially (it now carries the extra
Inventory and Reports entries and the sidebar rework). My change is **additive
and small**: one import, one `Wallet` icon, and an `isAdminRole(role)` block
inserted after `PRIMARY_LINKS[0]`:

```diff
+import { isAdminRole } from "@/lib/admin-staff";
+  Wallet,
...
+      {isAdminRole(role)
+        ? renderLink({ href: "/admin/business", label: "Business dashboard", icon: Wallet }
+            as (typeof ALL_LINKS)[number])
+        : null}
```

If someone hand-applies this to a newer `main` again, this is the file most
likely to need a manual merge — the anchor line `{renderLink(PRIMARY_LINKS[0])}`
must still exist.

**`lib/admin-staff.ts` — low risk.** Additive: one exported function appended
after `adminAccessForRole`. `main` has not changed this file since `eec0cd5`.

**`app/admin/staff/StaffMembers.tsx` — negligible risk.** One sentence of copy.
Nothing depends on it; dropping the file would cost only the wording.

**Claimed-and-verified absences.** The old package's `lib/auth.ts` would have
**reverted a merged fix**: `7ada3ee` changed the file to `const cookieStore =
await cookies()`, and the old copy said `cookies().get(...)`. That file is
excluded. Likewise the old package shipped `lib/admin-inventory.ts`,
`lib/product-costs.ts`, `lib/types.ts` and `lib/mongo.ts`; all four are
byte-identical to `7ada3ee`, so shipping them again would have been pointless
rather than harmful — but they are still left out, because on any *future* main
they would be stale copies.

## 6. What the dashboard shows, and what it refuses to show

Real data, or an explicit "not available" with the reason. Nothing is estimated,
extrapolated or back-filled from a current balance.

**Shown when the data exists:** total sales and number of sales; stock balance;
inventory value; low-stock and out-of-stock counts; cost of goods sold; sales
less recorded product cost.

**Shown as unavailable, with the reason on screen:** purchases (no purchase
records), expenses and net income (no expense records), expiring soon (no expiry
or batch data), cash flow (inflow, outflow, net — no supplier payments,
purchases or expenses recorded), inventory value when no product costs exist.

**Definitions borrowed, not invented:** a sale is an order marked paid that is
neither cancelled nor refunded, dated by `payment.paidAt` falling back to
`createdAt` — the same rule `app/admin/reports/page.tsx` already uses, so the two
screens cannot disagree. Stock is counted per sellable option with each item's
own low-stock threshold.

## 7. Financial labels

A recorded purchase cost is **not** a supplier payment and **not** a cash
outflow. The metrics are labelled **"Cost of goods sold"** and **"Sales less
recorded product cost"**, the latter carrying a percentage of sales and the words
*"not profit, and not cash flow"* directly on the card. The underlying field is
`costOfGoods`; `cashFlow` is a separate metric that is **permanently
unavailable**, with its own reason. Tests enforce that a recorded cost never
appears as cash outflow and that sales-minus-cost never appears as net cash flow.

The page states the honest limitation itself: the shop keeps **one current cost
per product with no history**, so historical sales are valued at **today's**
recorded cost, not the cost on the day of sale. Where sold units have no recorded
cost, the count is disclosed rather than silently treated as free.

## 8. Checks actually run — exact commands and results

Run in `/home/user/work8`, a **clean `git worktree` of `origin/main` at
`7ada3ee`** with only the eight package files applied and `npm ci` from the
merged lockfile (Next.js **15.5.29**).

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `./node_modules/.bin/tsc --noEmit` | **exit 0**, no output |
| Lint | `npx next lint` | **✔ No ESLint warnings or errors** |
| Dashboard tests | `npx tsx --test tests/business-dashboard.test.mjs` | **28 tests, 28 pass, 0 fail** |
| Access tests | `npx tsx --test tests/business-dashboard-access.test.mjs` | **12 tests, 12 pass, 0 fail** |
| Full suite | `npm test` (`tsx --test tests/*.test.mjs`) | **290 tests, 290 pass, 0 fail** |
| Production build | `next build` | **✓ Compiled successfully**, ✓ 65/65 static pages, `ƒ /admin/business` and `ƒ /api/admin/business-dashboard` emitted |

The 290 is the merged suite (the 243-test pre-round-8 baseline plus the merged
inventory/checkout/payment tests) **with** the 40 dashboard tests added.

### A first run failed, and that is the point

The first `next build` on this base **failed** with the `PageProps` error in
section 3. It was fixed, and the checks above are from the run after the fix.
Reporting the passing run without that failure would have hidden the single most
relevant fact about this revision: that Round 8's code was written against Next
14 and `main` is now on Next 15.

## 9. Live end-to-end verification against real MongoDB

The built app from the worktree was run against a real local `mongod` (8.2.6),
seeded with real staff documents and genuine signed session tokens. This is real
HTTP against a production build, not a simulation.

**API — `GET /api/admin/business-dashboard`**

| Caller | Result |
| --- | --- |
| No cookie | **401** `{"error":"Unauthorized"}` |
| Admin | **200**, full dashboard JSON |
| Manager | **403** `Only an Admin can view the business dashboard.` |
| CFO | **403** |
| Sales representative | **403** |

**Page — `GET /admin/business`**

| Caller | Result |
| --- | --- |
| No cookie | **307** → `/admin/login?next=%2Fadmin%2Fbusiness` |
| Admin | **200**, renders |
| Manager / CFO / Sales rep | **307** → `/admin` |

**Escalation attempts, all refused**

| Attempt | Result |
| --- | --- |
| Manager's token forged to claim access level `admin`, correctly signed | **403** — the role comes from the staff document, not the token |
| Admin token, wrong signing secret | **401** |
| Expired Admin token | **401** |

**Figures, hand-checked.** Seeded two paid orders of ₦20,000, a cancelled paid
order, an unpaid order, and a 60-day-old paid order; costs of ₦4,000 and ₦1,000
on two products and none on a third.

| Period | Sales | Cost of goods sold |
| --- | --- | --- |
| Last 7 days | ₦40,000, 2 sales | ₦8,000 |
| Last 30 days | ₦40,000, 2 sales | ₦8,000 |
| Last 90 days | ₦50,000, 3 sales | ₦12,000 |
| All time | ₦50,000, 3 sales | ₦12,000 |

The cancelled and unpaid orders were correctly excluded; the 60-day-old order
appears only in the 90-day and all-time windows. Inventory reported 3 sellable
options, 5 units, ₦12,000 value, 1 option without a cost, 1 out of stock and 2
low — each matching the seed. Cash flow stayed unavailable. A screenshot of the
rendered page in the shop's own colours is included.

**Regression sweep on merged areas**, all as Admin on the same build:
`/admin` **200**, `/admin/orders` **200**, `/admin/inventory` **200**,
`/admin/reports` **200**, `/admin/business` **200**, `/admin/staff` **200**,
`/admin/settings` **200**. The stock overview still says "Stock overview" for an
Admin and a Manager, and the Business dashboard link is visible to the Admin and
absent for the Manager. `/api/cron/release-expired` still returns **503** when
`CRON_SECRET` is unset. A headless browser pass over the dashboard, stock
overview, inventory and reports recorded **0 console errors or warnings**.

### One false alarm, reported because it happened

On the first pass `/admin/orders` returned **500**. It was not the code: my seed
had written orders without the `customer` object that `OrdersTable.tsx` reads at
`order.customer.name`. Adding the field to the seed data — no code change — made
the page return 200. `app/admin/orders/*` is untouched by this package.

## 10. What was and was not exercised

- **Run for real:** typecheck, lint, the full suite, the production build, and
  the end-to-end HTTP checks above.
- **Run as pure functions:** all metric arithmetic, the date window and the role
  predicate.
- **Run against the in-memory fake:** the merged database-touching tests, as in
  previous rounds.
- **Source-inspection only:** `tests/business-dashboard-access.test.mjs` asserts
  on source text. It guards against regressions; it is not a substitute for the
  live checks, which is why the live checks were run and reported separately.
- **Not tested:** real Paystack, a real customer checkout, and the GitHub Actions
  workflow actually firing — GitHub runs it and this sandbox has no way to
  trigger it. Cross-browser rendering was not checked; one headless Chromium
  screenshot only.
- **Caveat:** the seeding database was a fresh local `mongod`, not a copy of
  production data, and it was not a replica set, so multi-document transactions
  were not exercised. The dashboard only reads.

## 11. Git

```
base commit               7ada3ee2d98e6cf14745f78e06291386e1e715e3  (origin/main)
commits created           none
commits pushed            0
working tree changes      8 files, all reflected in this package
```

A remote was added **only to fetch**. No commit, push, merge or deploy was
performed and nothing was written to GitHub.

## 12. Still open

1. **Delivery-pricing conflict** between `lib/delivery.ts` and
   `data/settings.json` remains unresolved and untouched. No prices were invented
   and no delivery policy was changed.
2. **The inventory review report** was never supplied, so it has not been
   inspected and nothing is claimed about it.
3. **Cash flow and net income need books that do not exist yet.** A simple
   purchase and expense log — date, amount, supplier or category — would make
   them, and true sale-date cost of goods, computable. Until then the dashboard is
   right to say it cannot tell you.
