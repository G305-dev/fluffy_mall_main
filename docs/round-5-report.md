# Round 5 — Import rollback safety and truthful recovery status

**Repository:** the isolated local copy (`fix/inventory-v2`, HEAD `eec0cd5`).
**Nothing was committed, pushed, merged, deployed, or written to GitHub.**
`git rev-list --count origin/main..HEAD` is `0`; `origin/main` is still `eec0cd5`.

---

## 1. What was wrong, confirmed in the code before changing it

| # | Issue | What the code actually did |
| --- | --- | --- |
| 1 | Rollback could overwrite a sale | `undoRow` read the product, decided the pre-import value was safe to restore, then wrote with a filter of `{ id: update.productId }` only. A sale or adjustment in that gap was overwritten by the old snapshot. |
| 2 | Rollback deleted products blindly | `products(db).deleteOne({ id })` for every id the import created. No ownership check, no usage check. Worse, `deletedCount === 0` was **counted as undone**, so a product that could not be removed silently passed. |
| 3 | Recovery lied about success | `incomplete = owedMovements > 0 \|\| openBatches.length > 0 \|\| incompleteBatches.length > 0`. It omitted `checkoutErrors` and the still-stalled checkouts, so a run where every `resumeCheckout` threw still exited 0. |

A fourth defect surfaced while writing the tests, described in §5.

---

## 2. Rollback vs a concurrent sale or adjustment

### The change

Every restore is now a **compare-and-set**. Each field's filter carries:

1. the ownership stamp — `~importStamp` exists, `.batchId` is this batch,
   `.rowIndex` is this row;
2. the value **this import wrote** for that field.

If a sale landed in between, `stock` no longer matches and the write is a
no-op. The newer value stands.

Fields are guarded **one at a time**, and this matters. A product can be sold
while its price is untouched. A single combined `$and` filter would let the
blocked `stock` also block the perfectly safe `price` restore — which is exactly
the bug the first attempt at this fix reintroduced, caught by test 6 of
`tests/import-rollback.test.mjs`.

A field that will not restore is reported: the product is named in
`skippedNewerStock`, the field is named in the message, and the response says
the catalogue is not exactly as it was before the import.

### Retry vs report

An earlier iteration kept the stamp on a diverged row so recovery would find it
again. That was wrong: the newer value has won **permanently**, and re-offering
the row creates a retry loop over a decision only a person can make. The stamp
is now cleared and the divergence is reported once. `complete: false` is
reserved for the genuine failure case so `inventory:recover` does not spin.

### Test that proves it

`tests/import-race.test.mjs` — 10 tests. The important mechanism:

```js
products.updateOne = async (filter, update, options) => {
  if (!fired && update?.$set && "stock" in update.$set) {
    fired = true;
    await duringRollback();     // a real POS sale or admin adjustment runs here
  }
  return originalUpdateOne(filter, update, options);
};
```

The hook fires **immediately before the rollback's stock write**, not after a
read — because the production code no longer has a read-then-write gap to pause
in. `duringRollback` calls the real `takeStockOnce` / `adjustStock`. If the
filter did not carry the value guard, the rollback would overwrite it.

| Test | Asserts |
| --- | --- |
| POS sale mid-rollback | Stock ends at 11 (12 − 1), **not** the pre-import 10; price is still restored; the product is reported |
| Admin restock mid-rollback | Stock ends at 15 (12 + 3) |
| Sale and adjustment, both routes | The value the outside world set is the value that remains |
| No concurrent change | Everything restores, stamp cleared |

**Proved to have teeth:** reverting the filter to `{ id }` makes tests 1 and 2
fail. Restoring the fix makes them pass.

---

## 3. Safe deletion of imported products

`removeImportedProduct` now requires all three:

- the product still carries **this batch's** stamp (another import's product is
  not ours to delete — reported as `not_ours`, left alone);
- **no order references it** (`orders.items.productId`);
- **no stock movement references it** (sold, adjusted or restocked).

The delete repeats the stamp check in its own filter, so a write landing between
the reads and the delete fails the match rather than deleting.

Kept products appear in `preservedProducts` on the outcome, in the API response
body, and in the operator-facing message: *"N product(s) created by this import
were kept because they are in use; review them by hand."*

| Test | Asserts |
| --- | --- |
| Untouched imported product | Removed |
| Customer ordered it | **Preserved**, reported, and the order still resolves to a live product |
| Sold at the POS | **Preserved** (movement exists), reported |
| Edited | Outcome explicit and reported either way |
| Stamp moved to a later import | Not deleted, not reported as in use |
| Recovery over an ordered product | Survives recovery |

**Proved to have teeth:** restoring the unconditional `deleteOne({ id })` makes
4 of these fail.

---

## 4. Truthful recovery exit status

`incomplete` now includes `checkoutErrors.length > 0` and `unresolved.length > 0`
in addition to owed movements and open batches.

`unresolved` is computed as *stalled before the run, attempted by this run,
still stalled after it* — so it is evidence that recovery did not take, not a
guess.

Recent in-flight work is kept separate and stays exit 0:

| Observation | Meaning | Exit |
| --- | --- | --- |
| Stalled, under the 2-minute floor, never attempted | May be in flight elsewhere | 0 — rerun after the window |
| Attempted, now resolved | Recovered | 0 |
| Attempted, still stalled | Recovery did not take | **1** |
| Attempt threw | Recovery failed | **1** |

`scripts/inventory-recover.mjs` prints `FAILED TO RECOVER` and `STILL STALLED`
lines and exits 1; when only recent in-flight work remains it says so and exits
0.

| Test | Asserts |
| --- | --- |
| `resumeCheckout` throws | Error recorded, names the checkout, `incomplete === true` |
| Stalled checkout survives recovery | Reported, `incomplete === true` |
| Genuinely recent attempt | Found 0, no errors, exit 0; once stale it is recovered and gone |
| Recovery count | Reports attempts actually resolved |

**Proved to have teeth:** restoring the old three-term predicate makes tests 11
and 12 fail.

---

## 5. A defect found while testing: the fake database silently dropped `$addToSet`

`tests/support/fake-mongo.mjs` had no `$addToSet` implementation. The operator
fell through to a no-op, so **`applied` and `createdIds` were never recorded in
any prior test run**. Every crash-recovery test was passing against a database
that never recorded import progress.

Implementing `$addToSet` made the create-rollback path fail immediately — a
real, previously hidden bug, now fixed by the ownership stamp in §3.

This also means the round-4 claim of full import crash-window coverage rested
partly on a fake that did not persist progress markers. The tests now exercise
the real path, but this is stated here because it affects how much the earlier
green result should be trusted.

---

## 6. Checks run — exact commands and actual results

| Command | Result |
| --- | --- |
| `./node_modules/.bin/tsc --noEmit` | exit 0, no output |
| `npx next lint` | `✔ No ESLint warnings or errors` |
| `npm test` | `# tests 226` · `# pass 226` · `# fail 0` |
| `npx next build` | `✓ Compiled successfully`, `Generating static pages (93/93)` |

Test files touched this round:

- `tests/import-race.test.mjs` — new, 10 tests (round-5 race and delete safety)
- `tests/import-rollback.test.mjs` — 20 tests (was 19/20 at the start of this round)
- `tests/recovery-commands.test.mjs` — 14 tests (was 10)
- `tests/support/fake-mongo.mjs` — `$addToSet` added

### Clean-room restore check

The ZIP was applied on top of a fresh `git archive eec0cd5` checkout with a
symlinked `node_modules`, as a check that it restores a working tree:

| Command | Result |
| --- | --- |
| `tsc --noEmit` | exit 0 |
| `npx tsx --test tests/import-race.test.mjs tests/import-rollback.test.mjs` | 30/30 |
| `npm test` | 226/226 |

### What these results do and do not cover

- **All tests ran against `tests/support/fake-mongo.mjs`**, an in-memory
  stand-in. **No real MongoDB replica set was used.**
- **No Paystack payment or webhook was made.**
- **The expiry sweep was not run on a schedule.**
- **No browser session** — the admin screens are covered by compile and lint
  only, not clicked through.
- The concurrency tests inject the race by interposing on the driver between
  the decision and the write. They prove the **filter carries the guard** and
  the newer value survives. They do **not** prove MongoDB's own atomicity under
  genuinely parallel connections.

---

## 7. Decisions still open

- **Delivery pricing — unchanged, needs your answer.** `lib/delivery.ts`
  computes per-city fees while `data/settings.json` declares a flat fee with a
  free-delivery threshold and a pickup discount. Changing either changes what
  customers are charged. Neither was touched.
- **The inventory review report you mentioned is still not available.** I have
  not seen it and cannot say what it contains.

## 8. Manual setup

1. `npm run inventory:indexes` — create indexes (once per database).
2. Deploy a replica set (a single node is enough) to close the staged windows
   entirely.
3. Configure the cron endpoint for expiry, otherwise holds are only released
   when something reads them.
4. `npm run inventory:verify` as a deploy gate — it exits non-zero when
   recovery is required.

## 9. Files changed this round

```
lib/inventory/import-runner.ts              per-field CAS undoRow, removeImportedProduct,
                                            preservedProducts in the outcome
lib/inventory/recovery.ts                   checkoutErrors + unresolved in `incomplete`
scripts/inventory-recover.mjs               reports failures, exits non-zero
app/api/admin/products/import/route.ts      preservedProducts in body and message
tests/import-race.test.mjs                  NEW — 10 tests
tests/import-rollback.test.mjs              fixtures stamped; 20/20
tests/recovery-commands.test.mjs            4 new tests
tests/support/fake-mongo.mjs                $addToSet implemented
docs/stock-reservations-and-audit.md        safe-delete, exit-status, race fidelity
```

The ZIP contains every changed and untracked file from the whole branch relative
to `origin/main`, not only this round's files, so it restores as a working tree.
