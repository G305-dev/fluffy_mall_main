# Stock reservations, stock movements, and recovery

This describes how stock is held, sold, released, and audited in this codebase,
and what has to be configured outside the app for it to behave correctly.

Read the "Deployment setup" section before going live. Nothing in this
documentation implies a scheduled job is already running.

---

## 1. The rule everything follows

**A quantity only changes through a compare-and-set.** Every write states the
value it expects to find and is refused if the document no longer matches.
Nothing computes "read, then write" across a gap. That single rule is what
prevents two shoppers buying the last unit.

Two consequences worth stating plainly:

- A failed write is surfaced to the caller. It is never rounded down to zero,
  never silently skipped, and never retried into a state the user did not ask for.
- Quantities must be whole numbers of zero or more. The validator lives in
  `lib/stock-validation.ts` and is applied on every server write path.

---

## 2. The order lifecycle

An order that needs stock goes through these states. Each state is recorded on
the order document so a restart or a retried webhook can pick up where it left off.

| Step | What it means | Where |
| --- | --- | --- |
| `pending` + hold | Units are held for this order until `reservationExpiresAt` | `app/api/orders/route.ts` |
| paid | Payment verified **and** the hold settled against real stock | `lib/orders/payment-resolve.ts` |
| released | Hold returned to general stock | `lib/reservations/store.ts` |
| `needs_review` | Money arrived but stock could not be settled | `lib/orders/lifecycle.ts` |

### Placing an order

Checkout is the one operation in this system that has to create three linked
facts at once: an order, a stock deduction, and the reservation that owns it.
It runs through `lib/orders/checkout.ts`, which refuses to let a crash leave
units held by nothing.

**Two execution modes, chosen by what the database can do.**

*Transactional* (a replica set is configured). The order, the deductions, the
reservation and the movement records all commit inside one MongoDB
transaction. A process that dies mid-way aborts the whole transaction: no
order exists, no units are held, and a retry starts clean.

*Resumable* (no transactions available). The steps run one at a time and each
one is idempotent on its own claim key:

1. the **attempt** document is written first, recording the checkout key,
   the basket, and every line as untaken;
2. the order is written;
3. each line is deducted, and the attempt is updated to say that line was
   taken *before* the next one starts;
4. the reservation is written last.

If the process dies at any point, the attempt says exactly where it stopped.
A retry with the same checkout key, or `npm run inventory:recover`, reads it
and either finishes or rolls it back. Because step 1 precedes any stock
movement, **units are never deducted without a record that recovery can find.**

### Retrying a checkout

The browser generates one **checkout key** per checkout and sends it with the
request. The key is the identity of that checkout attempt:

- **A network retry reuses the key.** The server finds the existing attempt
  and returns the same order and the same reservation. It does not create a
  second order and it does not take a second hold.
- **A deliberate new checkout gets a new key** (a fresh page load generates
  one), so it is a genuinely separate order with its own hold.
- **A key reused for a different basket is refused.** Returning the first
  order would show the customer goods they did not order, so the request fails
  with a clear message instead.
- **One reservation is never shared between orders.** A reservation's id is
  derived from its own order id, so a hold cannot name two orders.

### When a checkout is interrupted

Checkout moves stock in two writes per line: the deduction, then the note on
the attempt saying that line is taken. A process can stop between the two.

`taken: false` therefore does **not** mean "nothing happened". It may mean
"the deduction happened and the note did not". Recovery therefore decides what
to undo from the **durable claim marker on the product**, which is written in
the same update as the quantity change, and treats the attempt's note as a
second, corroborating source rather than the only one.

So a line is restored if either says it moved. Without that, a crash in this
window would leave units out of stock with nothing left to bring them back —
the attempt would be marked rolled back, the order cancelled, and the stock
silently short forever.

`npm run inventory:recover` finds attempts untouched for two minutes, restores
whatever actually moved, and marks the order cancelled and unpaid so it can
never be settled against a hold it does not have. Because each restore uses the
same claim key the deduction used, running it repeatedly is safe.

The rollback also clears the attempt to `rolled_back`, a terminal state — the
scan will not pick it up again.

### After recovery, the order is not payable

An attempt that was rolled back leaves an order that must never be charged.
The rollback sets `status: cancelled` and `payment.status: failed`, and only
while the order is not already paid. So the three conditions cannot all be true
at once: an order that is payable, a payment marked taken, and no live hold.

### Paying

Nothing on the storefront can mark an order paid. Two paths can:

- `POST /api/paystack/verify` — the browser returns from Paystack.
- `POST /api/paystack/webhook` — Paystack calls us.

Both funnel into the same reconciler (`lib/payments/reconcile.ts`), which:

1. Asks Paystack what actually happened for that reference.
2. Checks the amount against what the order says it is owed.
3. Claims the reservation, then consumes it **if** it is still valid.
4. Otherwise tries to take the stock freshly.
5. Only if both fail does it record `needs_review`.

### Why payment and expiry cannot both win

Consuming a reservation and releasing one are **mutually exclusive**, and the
exclusivity is enforced by the database rather than by careful ordering in
application code.

- A **consume** is a single conditional update requiring `status: "active"`
  plus the caller's claim token. Only the holder of a live claim can settle.
- A **release** is a single conditional update that takes the reservation
  from `active` to `releasing`, and it refuses to run at all while any live
  claim is held by somebody else.
- Both are compare-and-swap against the same field, so **exactly one wins**
  when they race. The loser is told which state it found and acts on that,
  never on its earlier read.

A release that fails to claim restores **nothing**. That is the rule that
stops the expiry sweep putting units back after money has been taken.

### A failed consumption is never ignored

If the claim cannot be taken, the reconciler does not mark the order paid. It
distinguishes the reasons, and each gets a different, correct response:

| Reason found | What it means | What happens |
| --- | --- | --- |
| `busy` | Another worker is settling this very hold | Order is **not** paid. The event stays open and a retry picks up the real outcome |
| `settled` / `consumed` | A previous callback already settled it | Order is marked paid; nothing moves |
| `settled` / `released` | The hold expired or was cancelled first | Treated as a late payment — see below |
| `missing` | The hold could not be read | Order is **not** paid; a retry reconciles |

The `busy` case matters most: taking fresh stock there would deduct units that
another worker is deducting at the same moment.

### Late payments

A payment that arrives after its hold expired is honoured **only** by taking
the units freshly at that moment. If any line cannot be taken, everything
already taken is put back and the order is flagged `needs_review` for a person
to refund or restock. Money is never silently held against goods that do not
exist, and the order is never marked paid on the strength of a hold it no
longer has.

### Duplicate callbacks and the event lease

Each reference has one event document. A worker must own its lease before it
settles anything, so a burst of duplicate callbacks resolves to one worker:

- A **live lease** blocks a second worker; it is told to retry rather than
  starting a second settlement.
- An **expired lease** — a worker that died — can be taken over, which is what
  keeps an event from sitting in `processing` forever.

The takeover is a single conditional update that names **the exact lease it is
replacing** (`claimToken` and `claimExpiresAt` both have to still match). Two
workers reading the same expired lease race on that filter, and only one can
match, because the winner has already replaced the fields the loser's filter
still describes. **Two workers cannot both take over the same expired event.**

A retrying webhook or verify call therefore always resumes the same event
rather than starting a new one.

### Running out of time

A hold that is never paid expires. Expiry is handled in two independent ways,
because a single mechanism is a single point of failure:

1. **Lazily**, whenever the order is read or a related operation runs. A stale
   hold is released at that moment regardless of any scheduler.
2. **By a scheduled sweep**, `POST /api/cron/release-expired`, which is what
   stops unpurchased holds from sitting on stock indefinitely when a customer
   never returns.

---

## 3. Deployment setup (required for expiry)

The sweep endpoint exists but **does not run by itself**. Choose one of the
following. Until you do, holds still release lazily on read, but units stay
unavailable for longer than they should.

### Option A — Vercel Cron

`vercel.json` already declares the schedule (every 5 minutes):

```json
{
  "crons": [{ "path": "/api/cron/release-expired", "schedule": "*/5 * * * *" }]
}
```

Set these environment variables on the project:

| Variable | Purpose |
| --- | --- |
| `CRON_SECRET` | Shared secret; Vercel sends it as `Authorization: Bearer <secret>` |
| `MONGODB_URI` | Database the holds live in |
| `MONGODB_DB` | Database name, if not the default |

Vercel Cron is available on Pro plans. On a schedule that frequent, check that
your plan allows it before relying on this.

### Option B — any external scheduler

Call the endpoint yourself, however often you like:

```bash
curl -X POST https://<your-domain>/api/cron/release-expired \
  -H "Authorization: Bearer $CRON_SECRET"
```

A crontab entry is enough:

```
*/5 * * * * curl -fsS -X POST https://<your-domain>/api/cron/release-expired -H "Authorization: Bearer $CRON_SECRET"
```

### Option C — run it by hand

```bash
npm run inventory:release
```

This runs `scripts/release-expired.mjs` against whatever `MONGODB_URI` points at.

### Verifying it works

```bash
npm run inventory:indexes   # create the indexes the queries rely on
npm run inventory:verify    # report holds, orphans, checkouts, and imports
npm run inventory:recover   # finish or roll back anything interrupted
```

`inventory:verify` is read-only and exits non-zero when something is genuinely
wrong, so it can be used as a deployment gate. It reports:

- holds that are past their expiry,
- holds whose owning order no longer exists (**orphaned holds**),
- checkout attempts left mid-flight,
- import batches that never finished,
- reservations attached to orders that are already closed.

Run it after a deployment and after any incident.

---

## 4. Recovery

One command for the operator:

```bash
npm run inventory:recover
```

It handles four interrupted states:

| State | What it means | What the command does |
| --- | --- | --- |
| Checkout attempt not finished | Units may be deducted with no reservation naming them | Restores every line that actually moved, cancels the unpaid order |
| Ledger entry owed | Stock changed but its history was never written | Replays the entry with the values captured at the time |
| Release stuck in `releasing` | A process died mid-restore | Resumes the restore; each line lands once |
| Import batch in `applying` | A product import stopped part-way | Rolls the catalogue back, row by row |

Safe to run repeatedly, and safe to run while the site is live: it never
touches a reservation held by a live claim, an attempt younger than two
minutes, or an import still being applied.

### It reports incomplete rather than claiming success

Recovery can itself be interrupted, or fail because the database is refusing
writes. Reporting success in either case is the worst outcome, because the
operator stops looking. So the work is re-read from the database at the end and
the command:

- **exits non-zero** when anything is still owed, an import batch is still
  open, a batch would not fully roll back, **a checkout recovery threw**, or
  **a stalled checkout survived the attempt**;
- **names what is left**, so the next run knows where to look;
- **exits zero** when everything actionable is done, noting any checkout that
  is merely too recent to touch.

#### A failed recovery is a failure, not a footnote

Two cases used to be collected quietly and then ignored:

- **`resumeCheckout` threw.** The error went into a list that nothing read, so
  a recovery that failed on every stalled checkout still exited 0. It now
  counts as outstanding work.
- **A stalled checkout was still stalled afterwards.** Recovery ran, found it,
  and did not resolve it. Previously invisible if the call returned rather than
  throwing. It is now named in the report and counts as outstanding work.

#### Recent in-flight is different from failed

They are separated by **whether this run tried to recover it**:

| Observation | Meaning | Exit |
| --- | --- | --- |
| Stalled, younger than the two-minute floor, never attempted | May genuinely be in flight in another process | 0 — rerun after the window |
| Stalled, older than the floor, attempted, now gone | Recovered | 0 |
| Stalled, older than the floor, attempted, still stalled | Recovery did not take | 1 |
| Stalled, older than the floor, attempt threw | Recovery failed | 1 |

A recent in-flight checkout needs no action beyond **running
`npm run inventory:recover` again after the stall window** — which is what the
command prints. It is deliberately not treated as an error, because doing so
would report healthy concurrent traffic as breakage and train operators to
ignore the exit code.

`npm run inventory:verify` uses the same rule. It exits non-zero when recovery
is required, so it works as a deploy gate rather than a report nobody reads.

## 5. Stock movements

`stock_movements` is append-only. Documents are never updated or deleted by app
code. Each record states:

| Field | Meaning |
| --- | --- |
| `productId`, `variantId` | Exactly which sellable row changed |
| `before`, `after`, `delta` | The change itself |
| `reason` | Why, in words |
| `source` | `adjustment`, `pos_sale`, `website_order`, `import`, `reservation_release`, `restock` |
| `reference` | Order id, import reference, or adjustment id |
| `actor` | Staff email, or `staff`, or `system` |
| `claimKey` | Unique per intended change, so a retry cannot double-record |

The `claimKey` is what makes the ledger safe to write from a retried operation.
A retry that computes the same change writes nothing the second time.

### One entry per real quantity change

Units leave stock exactly once — when the hold is created at checkout. That is
the single deduction record for those units, and it carries the reservation id
so the whole life of the hold can be traced.

**Confirming payment does not write another movement.** The units are already
gone and already recorded; a second negative entry at payment time would count
the same sale twice. The payment fact is recorded on the order instead
(`payment.status`, `payment.paidAt`). If the hold expires and is released, the
restore is its own entry. So a paid sale reads as one deduction, and a released
hold reads as one deduction plus one restore that net to zero.

A late payment is different: the hold is gone and the units are genuinely taken
at that moment, so that take **does** get its own movement record.

### The ledger entry cannot be lost

A stock change and its audit entry are two documents, so a process can die
between them. The specific danger is a *retry*: it calls the same conditional
update again, sees the claim marker already present, reports
"already applied", and the ledger entry is never written. Stock is right and
the history is quietly missing a line.

That is closed by writing the entry the change owes **into the same document
update as the quantity change**. MongoDB applies one update to one document
atomically, so the owed entry exists exactly when the change landed. It carries
the real `before`, `after` and `delta` from that instant.

Writing it to the ledger is then a second, recoverable step:

- on a replica set it happens inside the same transaction, so there is no
  window at all;
- otherwise the entry is written immediately after, and anything left behind is
  replayed by `npm run inventory:recover`.

**Replay never recomputes the values.** It writes the stored ones. Recomputing
`before` from current stock would attribute another change's delta to this
claim — which is exactly what an earlier version of this code did when it
backfilled a release by subtracting from the current quantity.

The ledger insert is keyed to the claim, so a replay after a partial run, or
two recovery processes running at once, cannot write the same entry twice.

### What the tests stop at

Each crash window is opened deliberately in a test, not merely described:

| Window | Test |
| --- | --- |
| Between deduction and the attempt's progress note | `crash-windows`: "crash between the deduction and the attempt line mark is recovered, not leaked" |
| Between a stock change and its ledger entry | `crash-windows`: "crash after the deduction but before the ledger entry is replayed with original values" |
| Owed entry replayed after other changes landed | `crash-windows`: "an owed entry is never recomputed from current stock" |
| Two recovery runs at once | `crash-windows`: "two recovery runs at once write each owed entry exactly once" |
| Recovery run three times | `crash-windows`: "repeated recovery runs duplicate neither stock nor ledger entries" |

Each test was also run with the protection removed, to confirm it fails. A test
that passes whether or not the fix is present proves nothing.

## 6. Adjustments

**Inventory → Adjust** on any product or option. Choose add, remove, or set an
exact quantity, and give a reason (required, 300 characters).

- The form sends the quantity it was opened with. If stock moved underneath it,
  the save is refused with a 409 and the real current quantity, so a stale tab
  cannot overwrite a sale.
- The same panel sets that row's low-stock alert level. It is only sent when
  edited, so a plain quantity change never pins an inherited level onto a row.

---

## 7. Low-stock thresholds

A row is flagged at its **own** level, then the product's, then the default of
five. Zero is a real level ("only warn when out"), not an absent one.

| Where | What it does |
| --- | --- |
| Product form | Sets the product-wide level |
| Adjust panel (Inventory) | Sets the level for one option |
| Spreadsheet import | Optional `low_stock_threshold` column |

The spreadsheet column is appended **last**, so existing files and existing
column orders still import. Blank means "keep what is there"; an invalid value
fails that row with a readable message rather than being read as zero.

---

## 8. Spreadsheet imports

The spreadsheet formats, column order and export are unchanged. What changed is
that an import can no longer half-apply — including when the process dies.

- Nothing is applied until every row has been validated.
- Updates are conditional on the product still matching what the import read,
  so an edit made during the import is refused rather than overwritten.
- **An import is all-or-nothing.** A failure on the last row leaves the
  catalogue exactly as it was, and the operator is told so — not "N rows were
  applied".

Two strategies, chosen by what the database can do:

**Transactional (preferred).** Every update, insert, movement and cost write
runs inside one MongoDB transaction. Any failure aborts the lot.

**Staged (no transactions).** The plan is written to `import_batches` before
anything is applied, including each row's *before* values.

### Why the staging is not enough on its own

Two windows remain after a change but before its progress marker is saved:

- a product was updated but `import_batches.applied` never heard about it;
- a product was inserted but its id never reached `createdIds`.

Rollback that trusted those markers would quietly leave the row behind. So
neither is trusted alone:

- every row **stamps its batch and row number onto the product** in the same
  update as the change, so the catalogue itself says what to undo;
- a created id is **claimed in the batch before the insert**, so the worst case
  is a name for a product that does not exist, which deleting handles without
  complaint.

### A sale during an import is never erased

The dangerous part of rollback is restoring stock. If a product was sold, held
or adjusted after the import row landed, its quantity is no longer what the
import left. Writing the pre-import number back would erase that sale and put a
sold unit back on the shelf.

So the product is checked for **any** change since the import before a single
field is restored, and every restore is itself a compare-and-set.

The check is a revision, described in the next section: every write that
changes a product bumps `~touch.rev` in the same atomic update as the change,
and the import records the revision it wrote. If the numbers disagree, somebody
else has written since.

When they disagree the row is **left entirely alone** — not one field is put
back. Round 5 restored the untouched fields of a sold row, on the reasoning
that a sale does not touch price. Round 6 reversed that deliberately: restoring
half a row produces a product that never existed, with the import's price and
post-import stock, and leaves a person to work out which half is real. The row
is reported for manual review instead.

When the revision still matches, the rollback restores the row in one atomic
compare-and-set that checks the stamp, revision, and every imported field. If a
competing write wins first, the row is left intact and sent for review. A stock
rollback also stores its owed movement in that same product update before
draining it to the append-only ledger.

### Imported products are not deleted blindly

A product the import *created* is removed on rollback only through a
**deletion lifecycle**, never a check-then-delete:

1. **Claim** — one atomic update sets `~deletingImportProduct` on the product,
   conditioned on all of:
   - it still carries **this batch's** stamp,
   - nothing has touched it since (`~touch.rev` still equals what the stamp
     recorded, and `~touch.by` still names the import),
   - no other rollback holds a live claim.

   From this instant checkout, POS and stock adjustments **refuse to write to
   the product**, because the claim is part of their filters.
2. **Settle** — a short pause lets a write that had already read the product
   finish and bump its revision.
3. **Recheck** — with no new writer able to start, the rollback re-reads the
   product and checks orders, stock movements, and any owed ledger entries.
   Pending movements are **drained into the ledger** first; if the drain cannot
   complete, the product is kept.
4. **Delete** — conditioned on the claim still being ours *and* the product
   still being untouched. Import rollback and admin deletion use the same
   claim and stock-writer rules.

If any step fails, the claim is released and the product is **kept and
reported**. Keeping a product a person must look at is always better than
deleting on a promise the storage cannot keep.

The claim carries a two-minute lease. A process that dies mid-deletion leaves a
marker that expires, so a crash cannot make a product permanently unsellable.

Single-product deletion and the Settings bulk-clear action also use this
lifecycle. They keep products referenced by an order, an active reservation, or
stock history. A recovered pending movement is written to the ledger and the
product is kept for audit. The inventory editor refuses stale stock snapshots;
quantity changes go through the adjustment action. Removing an option that an
order or active checkout references is refused as well.

### Edits are detected by revision, not by guesswork

The import stamp records *who wrote through the import*. It does not, on its
own, say whether anything has touched the product since — an admin edit leaves
the stamp in place.

Every path that materially changes a product therefore bumps a **revision** in
the same atomic update as the change:

| Path | `~touch.by` |
| --- | --- |
| Spreadsheet import | `import` |
| Import creating a product | `import_create` |
| Admin product edit | `admin_edit` |
| Inventory adjustment | `admin_adjustment` |
| POS sale | `pos_sale` |
| Checkout hold / stock take | `stock_take` |
| Release or refund restoring stock | `stock_restore` |

A revision is only as strong as the discipline of the writers bumping it, so the
deletion also compares the product's price, stock and barcode against the create
row. A script or an older deployment that changes a price without touching the
marker is still caught — it just does not get the benefit of the cheaper check.

A revision is a monotonic counter, not a timestamp: two writes in the same
millisecond are entirely possible, and a timestamp comparison would call them
equal. A sale of 2 from 12 can land stock back on a value that *looks* like the
pre-import number, but it can never land the revision back.

When the revision has moved, the row is left completely alone — no field is
restored. Restoring the untouched half of a sold row would produce a product
that never existed: the import's price with post-import stock.

### Manual review survives a crash

A kept product is written onto the batch document **as it is preserved**, not
collected and saved at the end:

```
manualReview: [{ productId, reason, at }]
```

A rollback that dies mid-run therefore still leaves the operator a list, and
`npm run inventory:recover` prints it on every later run:

```
  1 product(s) need a person to review them:
    new-1  (import batch:import:...)
      kept — 1 order(s) reference this product (first: ord-8241); review before removing
```

A batch carrying a review item is **never** marked `rolled_back`. It stays
`rolling_back`, so recovery and the deploy gate keep reporting it until a
person clears the item and closes the batch. Calling it complete would make
every later run ignore it.

### If a safe fallback cannot be guaranteed

On a standalone `mongod` without transactions, POS sales refuse to run at all
rather than applying half a sale. Product imports do run staged, because every
row is individually recoverable and the newer-stock guard protects concurrent
sales. If you want the stronger guarantee, deploy a **replica set** — a single
node is enough — and POS and imports both run transactionally.

## 9. What protects held stock from edits

**Deleting a product** is refused while any of its units are held for an unpaid
order; the admin is told how many holds are live and what to do instead. This
matters because a deleted product leaves its hold pointing at nothing: the sale
could never be honoured and the customer's money would have no goods behind it.

**Editing a product** writes only the document being edited, and only the fields
that screen owns.

> **A bug worth recording.** Every product write used to go through one helper
> that read the whole catalogue, changed one entry, and wrote every entry back.
> A checkout that decremented stock between that read and that write had its
> decrement silently reverted — sold units returned to the shelf, and the shop
> could oversell against stock it no longer had. The same helper deleted every
> product absent from its snapshot, so two admins saving at once could delete
> each other's work. Both the create, edit, and delete paths now write single
> documents; `tests/catalogue-write-safety.test.mjs` fails if that is undone.

For staff corrections to quantity, use **Inventory → Adjust** — it keeps the
ledger straight and refuses a stale quantity rather than overwriting it.

---

## 10. Known limitations

Stated plainly so nobody assumes otherwise:

- **No live verification was possible in this environment.** There is no MongoDB
  replica set, no Paystack account, and no scheduler. The logic is covered by
  tests against an in-memory stand-in for the database, not against a real one.
- **The stand-in is not MongoDB.** It models single-document atomicity and
  conditional updates, which is what the design leans on. It does **not** model
  real transactions, write conflicts, or a network failure between two
  statements. Where the design depends on a transaction, the test asserts the
  transaction was used rather than proving MongoDB executed it.
- **Transactions require a replica set.** The capability is probed with `hello`
  rather than assumed. A standalone `mongod` falls back to the staged design.
  Deploy a replica set (a single node is enough) to get the stronger guarantee.
- **The fallback is recoverable, not atomic.** A crash between two writes is
  detected and repaired by `inventory:recover`; on a replica set the same
  window closes entirely.
- **Two crash windows are closed by a durable marker, not by a transaction.**
  A deduction records its claim marker on the product and its owed ledger entry
  in the same document update. That is atomic per document, which is what makes
  the recovery possible — but between documents the system is still
  sequentially consistent, not transactional.
- **The cron endpoint does not run unless you configure it.** Without it,
  expired holds are only released when something reads them.
- **Delivery pricing is untouched.** `lib/delivery.ts` computes per-city fees
  while `data/settings.json` declares a flat fee with a free-delivery threshold
  and a pickup discount. These disagree. Changing either would change what
  customers are charged, so neither was altered — **this decision is still
  open** and needs an answer before launch.

### What was not run

- No payment was made, and no webhook was delivered by Paystack.
- The expiry sweep has never run on a schedule.
- No browser session: the checkout key change and the admin screens are covered
  by compile and lint only, not clicked through.
- No test against a real MongoDB replica set, so real `withTransaction`
  behaviour and write-conflict retries are unverified.
