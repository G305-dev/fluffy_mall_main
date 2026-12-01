# Fluffy Mall dependency security remediation

## Changes
- Upgraded Next.js and eslint-config-next to 15.5.29, the patched Next.js 15 release line verified against the November 2026 advisories.
- Updated the lockfile and added compatible overrides for vulnerable nested PostCSS, UUID, and Vercel CLI config/Zod dependencies. Kept ExcelJS and Vercel Blob on their existing major versions.
- Updated dynamic page parameters and search parameters to Next.js 15 async types, and awaited cookies() where used.

## Verification (Dec 1, 2026)
- `npm audit`: passed, 0 vulnerabilities.
- `npm run lint`: passed, no ESLint warnings or errors. `next lint` reports a deprecation notice for a future Next.js 16 migration.
- `node --import tsx --test tests/*.test.mjs`: passed, 250/250 tests.
- `npm run build`: passed; production build generated 65 static pages.

## Apply locally
Extract the files in this archive over the matching paths in the existing inventory branch, then run:

```powershell
npm ci
npm audit
npm run lint
npm test
npm run build
```

Only stage and commit after these commands pass in the local clone. This work was done in an isolated copy; nothing was committed or pushed to GitHub.
