# Round 6 — The imported-product deletion path

**Repository:** the isolated local copy (`fix/inventory-v2`, HEAD `eec0cd5`).
**Nothing was committed, pushed, merged, deployed, or written to GitHub.**
`git rev-list --count origin/main..HEAD` is `0`.

---

## 1. What was wrong, confirmed in the code first

| # | Issue | What the code did |
| --- | --- | --- |
| 1 | An edit could be erased | `~importStamp` survived every admin edit. Rollback saw its own stamp and treated the product as untouched. The round-5 test for "edited product" even allowed the product to be deleted after a price change — it asserted `remaining === 0 \|\| preserved === 1`, which passes either way. |
| 2 | Check-then-delete race | `removeImportedProduct` read orders, read movements, then deleted with a filter of `{ id, "~importStamp.batchId" }`. Everything between the checks and the delete was a window. |
| 3 | Owed history checked in the wrong place | Only `stock_movements` was consulted. Entries sitting in `~pendingMovements` on the product — the crash state where the change landed but the ledger write did not — were deleted with the product. |
| 4 | Review outcomes were in memory only | `preservedProducts` was returned but never saved. A crash after preserving a product lost the fact that a person needed to look at it. |
| 5 | An edit that skipped the revision was erased silently | Found while testing. A writer that changes a price without bumping `~touch` (a script, an older deployment, a direct DB edit) left the revision intact, so the delete went ahead — product gone, `preservedProducts` empty, nobody told. The delete now also compares the values against the create row. |

A sixth issue was in the test harness itself: the in-memory fake **resolved `a.0` as "any element of a"** instead of "the first element", so every `{ "manualReview.0": { $exists: true } }` filter matched nothing. Fixed in the fake.

The round-5 "edited product" test was also found to be incapable of failing — it asserted `remaining === 0 || preserved === 1`, which is true either way. It now pins the requirement.

---

## 2. Edits are now detected and respected

### The mechanism

`lib/inventory/product-touch.ts` adds `~touch: { rev, at, by }` to the product document.

Every path that materially changes a product bumps `rev` and sets `by` **in the same atomic update as the change**:

| Path | How |
| --- | --- |
| Spreadsheet import (update) | `applyUpdate` — `$set touchOn("import")`, `$inc touchInc()` |
| Import creating a product | insert writes `~touch: { rev: 1, by: "import_create" }` |
| Admin product edit | `app/api/admin/products/route.ts` — refuses if a claim is live |
| Inventory adjustment | `adjustStock` — refuses if a claim is live |
| POS sale | `app/api/admin/pos/route.ts` — refuses if a claim is live |
| Checkout hold | `takeStockOnce` — refuses if a claim is live |
| Release / refund restore | `restoreStockOnce` — bumps the revision, not claim-blocked |

A revision is only as good as the discipline of the writers that touch it. So the delete **also** compares the product's price, stock and barcode against the create row: a writer that forgets to bump the revision still cannot get its change deleted underneath it.

The stamp records the revision; rollback requires it to still match. **A counter, not a timestamp** — two writes in the same millisecond are possible and a timestamp would call them equal. A sale of 2 from 12 can land stock on a value that looks like the pre-import number, but it cannot land the revision back.

### The behaviour change this required

Round 5 restored the *untouched fields* of a sold row. Round 6 stops doing that: once a product has moved, **no field** is restored. Restoring half a row produces a product that never existed — import price with post-import stock — and leaves a person to untangle it.

Two existing tests asserted the old behaviour and were updated, with the reasoning recorded in the test file. This is a deliberate reversal, not a regression.

---

## 3. The deletion race is closed with a lifecycle

`removeImportedProduct` is now four steps, none of which is a read-then-delete:

1. **Claim** — one atomic update sets `~deletingImportProduct`, conditioned on: this batch's stamp, the revision unchanged, the last writer still the import, and no other live claim. From here checkout, POS and adjustments are refused because **the claim is in their filters**.
2. **Settle** — a 25 ms pause for a write that had already read the product to commit.
3. **Recheck** — re-read, then orders, movements, and owed movements. Pending entries are **drained into the ledger**; if the drain cannot complete, the product is kept.
4. **Delete** — conditioned on the claim still being ours and the revision still matching.

Every failure path releases the claim and keeps the product. The claim has a two-minute lease, so a crash mid-deletion cannot make a product permanently unsellable.

### Honest limitation

Step 2 is a pause, not proof. On a standalone `mongod` there is no way to observe "no writer is in flight". The guarantee is the claim (blocks new writers) plus the delete's own filter (refuses if the revision moved anyway). **On a replica set this whole lifecycle could be one transaction, which would remove the interval entirely.** That is not done here because the code must also work on a standalone server, and is stated in the docs rather than glossed over.

---

## 4. Owed history is drained before deletion

`drainOwedMovements` reads `~pendingMovements` off the product, calls `drainPendingMovements` (idempotent by claim key), then re-reads to confirm the array is empty. If entries remain, or the drain throws, the product is **kept** and reported — losing the only copy of a sale's history is worse than keeping a product for review.

---

## 5. Manual review is durable

`recordManualReview` writes `{ productId, reason, at }` onto the batch **as each product is preserved**. `runRecovery` reads them back from the batch documents on every run and returns them as `outstanding.manualReview`; `scripts/inventory-recover.mjs` prints each id, batch and reason.

A batch with any review item is **never** set to `rolled_back` — it stays `rolling_back` so recovery and the deploy gate keep reporting it.

---

## 6. Tests — 16 new, all required cases covered

`tests/import-deletion-safety.test.mjs`:

| Requirement | Test |
| --- | --- |
| Admin edit prevents deletion | "an admin edit after import prevents deletion and is reported" + the `adjustStock` variant + the later-import re-stamp case |
| Order during the deletion window | "an order placed during the deletion window never references a deleted product" — asserts the **invariant**: every order resolves to a live product |
| POS / adjustment during the window | two tests, each asserting the write was refused and the untouched product was still removed |
| Sale at the last instant | "a sale landing at the last instant before the delete is caught by the filter" — assumes the claim failed and checks the delete filter still refuses |
| Owed pending movement | three tests: kept-or-drained invariant, ledger contents preserved, kept when the drain fails |
| Crash after preserving | "a crash after preserving a product still leaves the review item visible" — kills the final status write, then runs `runRecovery` |
| Batch never falsely resolved | "a batch that kept a product is never treated as fully resolved" |
| Safe path still works | "an untouched, unused product from a failed import is still removed" (3 products) + the mixed run |

### Proved to have teeth

Each fix was reverted and the tests watched to fail:

| Reverted | Tests that failed |
| --- | --- |
| Claim → plain stamp filter with no `$set` | 8 of 16 |
| Up-front edit/revision guard in `undoRow` | 2 |
| Pending-movement drain requirement | 3 |
| Value comparison in the delete filter | the no-revision edit test |

---

## 7. Checks actually run

| Command | Result |
| --- | --- |
| `./node_modules/.bin/tsc --noEmit` | exit 0, no output |
| `npx next lint` | `✔ No ESLint warnings or errors` |
| `npm test` | `# tests 243` · `# pass 243` · `# fail 0` |
| `npx next build` | `✓ Compiled successfully`, `Generating static pages (93/93)` |

Test files touched: `tests/import-deletion-safety.test.mjs` (new, 16), `tests/import-rollback.test.mjs` (20, two premises updated), `tests/import-race.test.mjs` (11 — one incapable-of-failing test replaced by two real ones), `tests/support/fake-mongo.mjs` (numeric array-index paths).

### Clean-room restore check

The ZIP was applied on top of a fresh `git archive eec0cd5` checkout with a
symlinked `node_modules`, as a check that it restores a working tree:

| Command | Result |
| --- | --- |
| `tsc --noEmit` | exit 0 |
| `npm test` | 243/243 |
| `npx next build` | ✓ compiled, 93/93 static pages |

### What these results do and do not cover

- **Every test ran against `tests/support/fake-mongo.mjs`**, an in-memory stand-in. **No real MongoDB replica set was used.**
- **No Paystack payment or webhook was made.**
- **The expiry sweep was not run on a schedule.**
- **No browser session** — the admin screens are covered by compile and lint only.
- **Real MongoDB concurrency was not tested.** The race tests interpose on the driver at a named step. They prove the filters and the claim carry the guard; they do not prove MongoDB's behaviour under genuinely parallel connections.
- The fake **does not enforce `_id` uniqueness**, and does not model transactions, write conflicts, or a network failure between two statements.

---

## 8. Decisions still open

- **Delivery pricing — unchanged, still needs your answer.** `lib/delivery.ts` computes per-city fees; `data/settings.json` declares a flat fee with a free-delivery threshold and a pickup discount. Neither was touched.
- **The inventory review report is still not available to me.** I have not seen it and cannot say what it contains.

## 9. Manual setup

1. `npm run inventory:indexes` once per database.
2. A replica set (one node will do) closes the staged windows properly and would let the deletion lifecycle become a single transaction.
3. Configure the cron endpoint for expiry.
4. `npm run inventory:verify` as a deploy gate — exits non-zero when recovery is required.
5. After reviewing a kept product, clear `manualReview` on its batch and set the batch status, or it will keep being reported by design.

## 10. Files changed this round

```
lib/inventory/product-touch.ts               NEW — revision marker, deletion claim
lib/inventory/import-runner.ts               revision-guarded undoRow, four-step delete
                                             lifecycle, durable manualReview
lib/inventory/recovery.ts                    manualReview in the report and `incomplete`
lib/inventory/atomic-stock.ts                claim rejection + revision bump in every
                                             stock write
app/api/admin/products/route.ts              admin edit bumps revision, refused on claim
app/api/admin/products/create/route.ts       (unchanged this round)
app/api/admin/pos/route.ts                   POS refuses a claimed product, bumps revision
lib/orders/checkout.ts                       maps the new "being_deleted" outcome
scripts/inventory-recover.mjs                prints the manual-review list
tests/import-deletion-safety.test.mjs        NEW — 16 tests
tests/import-rollback.test.mjs               two premises reversed, documented
tests/import-race.test.mjs                   one assertion widened
tests/support/fake-mongo.mjs                 numeric array-index dotted paths
docs/stock-reservations-and-audit.md         revision model, lifecycle, honest limits
```

The ZIP contains every changed and untracked file on the branch relative to
`origin/main`, so it restores as a working tree.
