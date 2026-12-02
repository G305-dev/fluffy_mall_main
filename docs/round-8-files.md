# Files in this archive

Eight source files, plus the two documents. This is the complete delta needed on
top of **`7ada3ee` (`origin/main`, fetched from
`github.com/G305-dev/fluffy_mall_main`)** — nothing more, and nothing older.

Everything the previous package carried from earlier rounds — the inventory
helpers, the stock lifecycle, the expiry scheduler, the cron endpoint — is
**already merged**, so it is not here.

## New

| Path | Why |
| --- | --- |
| `lib/admin-business-dashboard.ts` | Every figure: date window, sale definition, sales, cost of goods sold, cash flow, inventory, attention counts, notes. |
| `app/admin/business/page.tsx` | The page. Server-rendered, gated before any data is read. Next.js 15 `searchParams` promise. |
| `app/api/admin/business-dashboard/route.ts` | JSON version of the same figures, gated on the server. |
| `tests/business-dashboard.test.mjs` | 28 tests: role list unchanged, only Admin passes, sale definition, cost arithmetic, zero versus unavailable, partial cost coverage, no mislabelling as cash flow. |
| `tests/business-dashboard-access.test.mjs` | 12 tests: the predicate, plus source inspection of route, page and nav. |

## Modified (all additive or copy-only)

| Path | Change | Conflict risk |
| --- | --- | --- |
| `lib/admin-staff.ts` | +14 lines: one exported `isAdminRole` predicate. | Low — additive, appended after `adminAccessForRole`. |
| `components/AdminNav.tsx` | +18 lines: one import, one icon, one Admin-only link block. | **Highest of the three** — main reworked this file. Hand-applying needs `{renderLink(PRIMARY_LINKS[0])}` to still be there. |
| `app/admin/staff/StaffMembers.tsx` | Copy only: one sentence. | Negligible; dropping it costs only wording. |

## Deliberately absent

| Not shipped | Why |
| --- | --- |
| `vercel.json` | Must not exist. The expiry sweep is a GitHub Actions workflow, already merged. |
| `.github/workflows/release-expired-stock.yml`, `app/api/cron/release-expired/route.ts` | Already merged at `41bbc4c`. The merged workflow is kept as-is. |
| `lib/admin-inventory.ts`, `lib/product-costs.ts`, `lib/types.ts`, `lib/mongo.ts` | Already merged; byte-identical to `7ada3ee`. Shipped last time only because the old base predated the inventory merge. |
| `lib/orders/*`, `lib/inventory/*`, `lib/reservations/*`, `lib/stock-*.ts` | Already merged; untouched. |
| **`lib/auth.ts`** | Already correct on `main`, and the old package's copy would have **reverted a merged fix** (`await cookies()`). Excluded on purpose. |
| `package.json`, `package-lock.json`, `tsconfig.json` | No dependency was added or changed. Shipping them could overwrite the Next.js 15 upgrade. |
| Checkout, payment, email, order files | Preserved as merged; not touched. |

## Base

`7ada3ee2d98e6cf14745f78e06291386e1e715e3` — verified with
`git rev-parse origin/main` after `git fetch origin main`.
