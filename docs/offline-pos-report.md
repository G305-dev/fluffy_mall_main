# Fluffy POS offline mode — implementation report

## Delivered

- Added an installable POS PWA with a standalone app manifest and service worker. After the first authenticated online visit to `/admin/pos`, the browser stores the POS page and its Next.js assets for reopening offline.
- Added an authenticated POS catalogue endpoint. The POS saves the limited product fields it needs in IndexedDB; it does not cache admin cost fields or cache API responses.
- Product lookup works both ways from that saved catalogue: USB/barcode scanner input with Enter and manual search by product or variant name. Exact barcode matches are added directly; ambiguous name matches stay in the result list.
- Added local offline cash sales. Each sale is stored atomically with the device's cached stock check, customer details, and an idempotency key. The local catalogue quantity is reduced immediately so the same desktop cannot sell the same cached unit twice.
- Sales sync automatically when connectivity returns, when POS becomes visible, and on a 30-second foreground interval. The existing authenticated POS endpoint performs the server stock check and records the sale; retries reuse the same idempotency key.
- Bank transfers remain online-only so staff can confirm receipt. Cash sales can be completed online or saved offline.
- A server stock or saved-price conflict leaves the offline sale on the device as `Needs Admin review`; it is never silently deleted or repriced. The interface shows its customer, items, total, and error, and lets staff retry after an Admin reviews stock, prices, and orders.
- Logout clears the cached product list and protected POS page while retaining offline sales. The cashier is warned before logging out with queued sales; logout is deferred while offline.
- Added Cash to the payment-method filter in reports.

## Important operating limits

- Offline stock is a snapshot stored on one browser profile. Two desktops that lose internet cannot share reservations. Both may sell the last unit based on separate snapshots; when they reconnect, the server accepts only a sale that still has stock, and a conflicting sale is retained for Admin review. This design prevents the server stock from going below zero but cannot guarantee last-unit correctness across disconnected computers.
- Offline sales are cash-only. Card/Paystack and bank-transfer verification require an online connection.
- IndexedDB is local browser storage, not a permanent backup. Keep the cashier browser profile on a dedicated, access-controlled desktop, reconnect and sync the queue at the end of each shift, and do not clear browser data while sales are pending.
- After logout, retained sales require an authorized staff member to sign in again online before they can sync.
- Product images are not guaranteed to be available offline; product names, barcode, price, variant, and stock remain available from the cached catalogue.
- The PWA must be deployed over HTTPS. A cashier must open `/admin/pos` online once and install it from a supported desktop browser before using it offline.

## Checks and repository status

- No tests, lint, TypeScript check, or production build were run for this package.
- Nothing was committed, pushed, merged, or deployed to GitHub.
