# Fluffy’n’Yummy Mall — inventory safety handoff (Round 7)

**Date:** 1 December 2026  
**Working copy:** local branch `codex/final-inventory-gaps`, based on `eec0cd5`  
**GitHub:** read-only. No commit, push, merge, or deployment was made.

## Completed in this working copy

- Finished the stock reservation and payment-reconciliation work from the prior rounds, including idempotent Paystack callbacks, retry/release handling, stock movements, adjustments, low-stock thresholds, and recovery commands.
- Made import rollback atomic across the imported row’s changed fields. A newer product write now preserves the whole row and requires manual review. Failure to save the review entry leaves the batch recoverable instead of silently completing it.
- Added one guarded deletion lifecycle for single-product deletion and Settings bulk clear. It claims the product, blocks stock writers, waits for in-flight checkout work, and checks orders, active reservations, existing movements, and pending movement history. Products with operational or audit references are kept.
- Made product edits compare the product revision before writing. Product-editor saves cannot restore stale stock; quantity changes use the inventory adjustment action. Removing options with order or active-reservation references is blocked.
- Made late-payment review resolution conditional on the unresolved state, so only one of two competing staff decisions can close it.
- Aligned reservation checks to the actual MongoDB schema (`lines[]`, status `active`/`consuming`) and allowed expired deletion leases to stop blocking stock writes.
- Updated the bulk-clear message to explain that referenced products will be retained.

## Checks run

| Command | Result |
| --- | --- |
| `npm ci` | Passed; installed dependencies. npm printed deprecation/security notices. |
| `npx tsc --noEmit` | Passed. |
| `npx next lint` | Passed; no ESLint warnings or errors. |
| `node --import tsx --test tests/*.test.mjs` | Passed: 250 tests, 0 failures. |
| `npm run build` | Passed; compiled and generated all 93 static pages. |

The package script `npm test` could not start in this execution environment because `tsx` attempted to create an IPC pipe under `/tmp` and received `EPERM`. Running Node’s test runner with `--import tsx` executed the same test files successfully.

## Deployment and verification still required

- Set `CRON_SECRET` in the deployment environment. `vercel.json` schedules `/api/cron/release-expired` every five minutes, but the route refuses to run without the secret. Confirm the Vercel plan supports that schedule.
- Run `npm run inventory:indexes` once against the intended database, and use `npm run inventory:verify` as a deployment gate.
- Run staging tests against the real MongoDB topology, including competing checkout, POS, adjustment, import, and deletion operations. The automated suite uses an in-memory MongoDB stand-in; it does not establish real replica-set transaction or write-conflict behavior.
- Exercise Paystack verification and webhooks with test credentials, then verify the actual deployment scheduler and admin flows in a browser.
- Delivery fees remain unchanged because the current saved settings and delivery calculation do not establish one unambiguous policy. Confirm which source of delivery rules should govern before changing them.
- `npm ci` reported that this repository’s Next.js 14.2.5 dependency has a security advisory. Dependency upgrades were not included in this inventory task.

## ZIP contents

The accompanying ZIP contains the cumulative modified and new files from the original repository baseline, including the previous inventory work, this round’s fixes, and the reports/documentation. It excludes dependency and build-output directories.
