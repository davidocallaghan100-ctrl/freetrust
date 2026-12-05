# Held-Payout Combined Pilot — Release Notes

**Release state:** Local-only review candidate, not approved for release. No migration apply, provider mutation, Production setting change, push, PR, or deployment is authorized by this document. Leave the candidate uncommitted until the current review and verification finish.

## Combined scope

- One combined release only: existing single-item held payouts, basket line settlement/refund/dispute handling, and seller-created custom orders with an immutable accepted-terms snapshot.
- Basket and custom checkout use the same held-payout eligibility boundary: both feature flags, the correct Stripe mode, every seller allowlisted, and aggregate amount within the configured cap. If an active pilot gate requires held payouts and the order is ineligible, checkout must fail closed rather than fall through to an instant/legacy payout path.
- Single-item app disputes allow only a seller-favourable full release or buyer-favourable full refund; unresolved, split, or action-mismatched decisions keep funds held. Basket disputes are line-scoped: a seller-favourable decision may release that item, while buyer/split/unresolved outcomes remain held. A basket item with any open app dispute cannot be refunded during this pilot.
- The pilot permits full refunds only. Single-item and basket refunds must equal the full original buyer amount including buyer fee, with no prior refund; seller recovery remains idempotent and provider evidence must match the ledger request.
- Stripe charge disputes and external refunds remain charge-wide. An unallocated external refund quarantines the order and blocks settlement pending admin reconciliation.
- Connect transfer-reversal ledger/refund updates are constrained by both the connected account from `event.account` and the Stripe transfer ID.
- The settlement cron remains unscheduled. The €5 runbook is manual and requires separate explicit approval for all five real transactions and their refund/reversal effects.

## Fee and rollout impact

- Basket checkout applies a 5% buyer fee to the applicable item subtotal and adds it to the single buyer charge; it separately withholds a 5% seller/platform fee from each seller's item subtotal. Apply the fee basis after discounts where discounts are supported; the current basket route calculates from priced item subtotals and does not apply a basket discount. The buyer fee is allocated across lines proportionally. A full-line buyer refund includes that line's buyer fee; seller recovery follows the existing transfer-reversal rule. Do not silently alter the model, combine the fees, or extend it to other payment paths.
- Basket/custom eligibility remains default-off. In test mode with both held-payout flags off and no live Stripe key, the legacy non-held basket path remains available. With a live Stripe key, the extension gate blocks legacy fallback even when the held-payout flags are off, so ineligible basket/custom checkout can be unavailable until an approved pilot configuration passes seller allowlist, aggregate-cap, Stripe-mode, and payout-schedule checks. This is intentional fail-closed behavior and a potential checkout-availability impact, not permission to change live settings.
- Seller bank payouts remain manual. No automatic payout schedule or settlement cron is enabled by this candidate.

## Migration status

- The four earlier SQL sources from `e5bd659` were already applied to Production on 2026-12-02 following David's explicit authorization. The candidate retains copies with only the required leading `-- ALREADY APPLIED TO PRODUCTION — DO NOT RE-RUN` comment; their SQL bodies are unchanged. Tests and SQL parsing cover these files as historical sources. **Do not apply or re-run them.**
- `supabase/migrations/20261204190000_held_payout_extensions.sql` is the only unapplied held-payout migration in this candidate. `docs/held-payout-extensions-dry-run.sql` is generated for this migration only, is rollback-only, and intentionally raises a success sentinel. Never execute it as a migration; it contains no `COMMIT`.
- The historical migration filenames differ from Supabase's generated version IDs. The applied mapping is: `20261201115900` → `20261202234910`; `20261201120000` → `20261202235038`; `20261201121000` → `20261202235048`; `20261201122000` → `20261202235056`. This is explained by the tracked migration-API requests; it is not evidence that the four sources are unapplied.

## Resend runtime dependency

Runtime code constructs `Resend` in `app/api/cron/outbound-sequence/route.ts` and `lib/resend.ts`. Candidate `package.json` already declares `resend` as `^6.10.0`; `package-lock.json` resolves `6.20.0`, matching the source candidate. Keep this existing provider method and dependency. This local port adds the held-payout test script only; no dependency or lockfile update is needed.

## Environment-template placeholder audit (redacted)

The current local `.env.example` and `.env.local.example` contain **13 non-empty credential-looking assignments**, all template placeholders, not populated credentials. `COMPOSIO_API_KEY` is empty and was not counted. No full value is recorded. The last-four column is the final four characters of the placeholder literal—not a credential suffix.

| Template | Variable | Prefix | Last 4 (placeholder only) |
|---|---|---|---|
| `.env.example` | `NEXT_PUBLIC_SUPABASE_ANON_KEY` | placeholder | `E_ME` |
| `.env.example` | `VERCEL_TOKEN` | placeholder | `E_ME` |
| `.env.example` | `VERCEL_ANALYTICS_TOKEN` | placeholder | `E_ME` |
| `.env.example` | `STRIPE_SECRET_KEY` | `sk_live_` | `E_ME` |
| `.env.example` | `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | `pk_live_` | `E_ME` |
| `.env.example` | `STRIPE_WEBHOOK_SECRET` | `whsec_` | `E_ME` |
| `.env.example` | `STRIPE_IDENTITY_WEBHOOK_SECRET` | `whsec_` | `E_ME` |
| `.env.example` | `PAYPAL_CLIENT_SECRET` | placeholder | `E_ME` |
| `.env.local.example` | `STRIPE_SECRET_KEY` | `sk_test_` | `E_ME` |
| `.env.local.example` | `STRIPE_WEBHOOK_SECRET` | `whsec_` | `E_ME` |
| `.env.local.example` | `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | `pk_test_` | `E_ME` |
| `.env.local.example` | `VERCEL_ANALYTICS_TOKEN` | placeholder | `E_ME` |
| `.env.local.example` | `GOOGLE_CLIENT_SECRET` | placeholder | `E_ME` |

The exact current placeholder values are present in the local candidate's reachable Git history at `932efc1` (`chore: snapshot production baseline with redacted env templates`). A full read-only bare clone of the public GitHub repository found none of these exact placeholder values in any fetched branch/tag history. GitHub `main` currently has no Stripe assignments in `.env.example`; its `.env.local.example` uses distinct abbreviated test-key placeholders, not the local candidate values. GitHub code search returned no matches but marked its index incomplete, so the full-history conclusion is based on the fetched Git refs rather than code-search absence. This audit found no actual Stripe credentials in either local template; it does not claim to inspect Vercel settings or any other secret store. The release-port work makes no `.env*` changes.

## Verification status

- `npm ci`: completed. The full dependency audit reported 14 findings (13 moderate, 1 critical); no automatic dependency fix was applied.
- `npm run test:held-payout`: **PASS, 61/61**. Node emitted non-fatal module-type/reparse warnings for `lib/resend.ts` and `lib/stripe/account-updated.ts`.
- `NODE_OPTIONS=--max-old-space-size=4096 npx tsc --noEmit`: **PASS**. The package has no `check` script, so TypeScript was invoked directly.
- `npm run lint`: **PASS, 0 errors and 194 warnings**.
- `PYTHONPATH=/tmp/opencode/pglast-site python3 /home/computer/freetrust-held-payouts-release/scripts/test_migration_sql_syntax.py`: **PASS** with `pglast` 8.9; parsed 137 migrations, the new-migration-only rollback bundle, and 297 PL/pgSQL bodies. The parser was installed outside the repository.
- The first `NEXT_TELEMETRY_DISABLED=1 npm run build` attempt was killed during Next.js TypeScript validation with the package script's 4-GiB heap setting. The equivalent production build was then run as `NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS='--max-old-space-size=3072' npx next build --webpack`: **PASS** on Next.js 16.4.6/Webpack; TypeScript passed and all 99 static pages were generated. Non-fatal warnings: deprecated `middleware` and Edge Runtime conventions, plus Webpack cache/dependency-analysis warnings from `next-intl`. The build-generated `public/sw.js` was restored to its pre-build version.
- Read-only `npm audit --omit=dev`: 7 production dependency findings (6 moderate, 1 low; no high/critical); direct `next-pwa` and transitive packages are included. No upgrade or `npm audit fix` was attempted; review this separately before Production release.
- The build regenerated protected `public/sw.js`; it was restored to its pre-build version. `next-env.d.ts` remained unchanged. Final review confirmed a clean diff check, no staged files, no changes to protected Production-only paths, `package-lock.json`, `.env*`, or `vercel.json`, and exact SQL-body hash matches for all four historical migrations.
- The project-level Supabase GitHub integration/Production auto-apply setting was not confirmed in this local-only pass. GitHub `main` promotion remains blocked under the rule in the combined checklist.
- No authenticated browser, database, Stripe, or other provider end-to-end test is claimed. No live migration, setting change, push, merge, or deployment was performed.
