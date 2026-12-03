# Offline Orders View — Implementation Report

## What changed

- The Orders page now saves a local snapshot of up to the 500 most recent orders in the existing IndexedDB store used by the POS.
- The saved snapshot contains only fields needed to view orders: order ID, date, customer name, item names and quantities, total, source, payment method/status, and order status. It omits customer phone, email, address, and notes.
- A read-only offline Orders screen is served when `/admin/orders` cannot be reached. It supports search and filtering by source and reports the last saved time and whether the snapshot was limited to 500 orders.
- Pending POS sales appear in a separate “waiting to sync” section and are not presented as confirmed server orders.
- On the existing Orders page, losing internet displays a stale-data warning, hides order action links and menus, and disables Add New Order. Search, filters, and CSV export remain available locally.
- When connection returns from the standalone offline Orders screen, it reloads the normal authenticated Orders page.
- Explicit online logout clears the cached order snapshot while preserving unsynced POS sales.
- Orders navigation uses a full page load so the service worker can provide the offline screen.
- Fixed the manifest icon `purpose` value to `any`, which was required for the current Next.js types and production build.

## Checks run

- `node --import tsx --test tests/*.test.mjs` — passed, 365 tests.
- `node --test tests/offline-orders.test.mjs` — passed, 5 focused checks.
- `node --check public/offline-orders.js && node --check public/service-worker.js` — passed.
- `npm run build` — passed, including Next.js lint and TypeScript checks; 67 static pages generated.
- `npm test` — the repository script could not start in this execution environment because `tsx` failed to open its IPC pipe (`listen EPERM /tmp/tsx-...`). The same full suite passed using `node --import tsx --test tests/*.test.mjs`.

## Setup and limits

1. Deploy these files to a preview first.
2. On the cashier desktop, open the installed POS app while online. This registers/updates the service worker.
3. Open the Orders page while online and wait for its “Offline order list saved” message.
4. Close and reopen the installed app once if the browser is still using an older service worker. Then disconnect the internet and open Orders.

The offline list is read-only and can be stale. Only the 500 most recent orders are saved. Offline browser storage is local to that desktop; it is not encrypted by this change. Online logout clears the order snapshot. Payment confirmation, order edits/status changes, and stock changes remain online-only. A live Chrome/Edge offline session was not exercised here, so complete that manual check on the Vercel preview before merging.

No commit, push, merge, or deployment was made.
