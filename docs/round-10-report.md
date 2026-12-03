# Round 10 — Admin-entered order source and payment workflow

**Repository:** `G305-dev/fluffy_mall_main`  
**Base:** `a7cd1c6fd5fd7a8b4787ca62e5f0260b98477e3e` (the Round 9 report's base)  
**Scope:** Follow-up to the Round 9 Add New Order flow. The corrected combined package includes the Round 9 files this update depends on, overlaid with the Round 10 fixes and reports, so it can be applied when those Round 9 files are not already present.

## Changes

- Admin-created orders are saved with source `admin`, separate from `pos` and `website`. The orders page can filter Admin-entered orders, labels them clearly, and includes the source in CSV exports. Existing orders without a source continue to display and filter as website orders.
- The Admin-created order response now gives an immediate next step: open the order to see its status, or open the customer Paystack payment page. For bank transfers, the order page explains where an Admin records payment after checking receipt. Existing 30-minute stock reservation and expiration behavior is unchanged.
- Added an Admin-only bank-transfer confirmation endpoint and order-page form. The Admin must attest that the exact amount has arrived in the business bank account and enter its reference. The server checks the exact order total, order source and payment method, rejects reused references and records the confirming Admin in the payment event ledger.
- Confirmation uses the existing shared payment reconciler. It consumes an existing stock hold once, is idempotent on retry, rejects a reference crossing between manual bank and Paystack flows, and follows the existing late-payment stock review path if the hold expired and the items cannot be reserved again. It does not bypass the Paystack verification flow or mark an order paid at creation.

## Checks run

| Command | Result |
|---|---|
| `node --import tsx --test tests/*.test.mjs` | **360 passed, 0 failed** |
| `./node_modules/.bin/next lint` | **Passed; no ESLint warnings or errors.** Next.js prints a notice that `next lint` is deprecated in Next.js 16. |
| `./node_modules/.bin/tsc --noEmit` | **Passed; no TypeScript errors.** |
| `NODE_OPTIONS='--max-old-space-size=900' ./node_modules/.bin/next build` | **Passed; optimized build compiled and generated all 66 static pages.** |

The new focused tests cover Admin role and explicit confirmation guards, exact payment amount, audit actor/reference, duplicate and cross-order references, Paystack/manual reference separation, stock reservation settlement, and idempotent retry. The suite also reruns the existing inventory, POS, checkout and payment tests. All 360 tests passed.

## Limits and operating notes

- Bank transfer receipt is confirmed by an authorized Admin after checking the business bank account. This change does **not** integrate with a bank API or verify transfers automatically.
- The tests use the repository's in-memory MongoDB test double. They do not replace a live MongoDB replica-set concurrency test or a Paystack sandbox test; neither was run for this package.
- Keep the existing external scheduler that calls `/api/cron/release-expired` every five minutes. It is still needed to release expired 30-minute stock holds.
- No new environment variables or database migration are introduced.

**GitHub status:** No commit, push, merge or deployment was performed.
