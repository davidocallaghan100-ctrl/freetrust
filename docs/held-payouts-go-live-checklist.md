# Held-Payout Combined Go-Live Checklist

**State:** Prepared for handoff; not authorization to execute. The release is one combined unit: the existing single-item held-payout flow plus basket line release/disputes/refunds and seller-created custom orders. Do not release any component separately. Do not push, apply a migration, change live settings, or deploy until David explicitly approves the exact next action with “go.”

## Agent-side checks

### Before any release authorization

- [ ] Confirm the target is the isolated `/home/computer/freetrust-held-payouts-release` `release/held-payouts-pilot` candidate and record the exact commit/source manifest.
- [ ] Compare the complete candidate file set against the active Production deployment. List additions, modifications, and removals; reconcile only the explicitly approved held-payout release scope.
- [ ] Keep CJ Dropshipping, Search Engine, unrelated FreeTrust changes, and unrelated platform services out of the release.
- [ ] Confirm the local held-payout suite, TypeScript, lint, SQL parsing, and production build pass on the exact release commit.
- [ ] Confirm the settlement cron remains unscheduled. Do not enable or schedule it as part of this release.
- [ ] Confirm all live-pilot gates fail closed unless both `MARKETPLACE_HELD_PAYOUTS_ENABLED=true` and `HELD_PAYOUTS_LIVE_PILOT=true` are deliberately enabled with a live Stripe key, approved seller allowlist, and aggregate cap.
- [ ] Confirm the agreed pilot cap and eligible seller IDs from David; the existing recorded preference is a €10 cap, but do not assume a setting is configured.
- [ ] Confirm settlement/refund alerts use the configured `Hello@freetrust.co` recipient; do not hard-code or disclose credentials.
- [ ] Verify the combined smoke-test data can use real, approved listings/proposals and consenting buyer/seller accounts. FreeTrust must not receive fake or seeded commerce data.
- [ ] Review `held-payouts-pilot-release-notes.md`, including the distinct 5% buyer and 5% seller/platform fees, their applicable subtotal basis, the default-off/non-held checkout impact, and the redacted environment-template audit.

### Migration and release controls

- [ ] Retain the four already-applied migration sources in `supabase/migrations/` with the required `ALREADY APPLIED TO PRODUCTION — DO NOT RE-RUN` warning. They are historical source copies, not new migrations; do not edit their SQL bodies or reapply them.
- [ ] The only unapplied migration in this candidate is `supabase/migrations/20261204190000_held_payout_extensions.sql`.
- [ ] Keep `docs/held-payout-extensions-dry-run.sql` as a new-migration-only **rollback-only validation bundle**. It intentionally aborts with a success sentinel; never execute it as an applied migration and never add `COMMIT`.
- [ ] The four earlier migrations were applied on 2026-12-02 after David's explicit **“GO for STEP 1 ONLY: apply the four database migrations to live Supabase.”** The four SQL files from commit `e5bd659` were sent as separate tracked migration-API requests: `20261201115900` at 23:49:05, `20261201120000` at 23:50:34, `20261201121000` at 23:50:45, and `20261201122000` at 23:50:51 UTC; each succeeded. Supabase generated version IDs `20261202234910`, `20261202235038`, `20261202235048`, and `20261202235056`, respectively. These explain the filename-prefix mismatch. The unrelated Search index migration is `20261202195210`.
- [ ] For any future new migration apply, David's required method is one explicit SQL transaction per separately authorized migration, not `supabase db push`. First verify Production project identity and migration history. Do not treat all five held-payout migration files as unapplied.
- [ ] Confirm the project-level Supabase GitHub integration and Production migration auto-apply setting directly; do not infer it from GitHub Actions or Vercel configuration. If the dashboard/API cannot confirm it, record the setting as unconfirmed.

**No push or merge to main until the Supabase GitHub integration is confirmed and the migration history is reconciled.**

**Current status:** The project-level Supabase GitHub integration/Production auto-apply setting was not confirmed in this local-only pass; GitHub `main` promotion remains blocked.

- [ ] Only after David gives an explicit `go` for the exact deployment, deploy the committed `release/held-payouts-pilot` branch to Production using Vercel CLI from a clean checkout of the approved commit. Do not push or merge to GitHub `main`.
- [ ] Verify the resulting deployment is READY and matches the approved source manifest; do not use Preview as a substitute because the recorded Preview environment is Production-Supabase-backed.
- [ ] Do not run the live €5 smoke cases unless approval explicitly includes those charges/refunds and David has completed the dashboard gates below.

## David-side dashboard checks

Complete these directly in the relevant dashboards; never paste secrets into chat or source files.

### Vercel Production

- [ ] Confirm the Production project and branch/deployment target are the intended FreeTrust production app.
- [ ] Set/verify the live Stripe secret key and required alert-email configuration in Production.
- [ ] Only for an explicitly approved pilot, set both held-payout flags, the comma-separated allowlist of approved seller profile UUIDs, and the agreed aggregate order cap. Keep them off until exact approval is given.
- [ ] Verify no settlement cron schedule is enabled.

### Stripe

- [ ] Confirm the live webhook endpoints and event subscriptions match the reviewed combined candidate for platform and Connect events; verify signing secrets stay in Vercel only.
- [ ] Confirm the designated pilot seller is fully onboarded for both charges and payouts and has the intended manual payout schedule.
- [ ] Confirm there are no unreviewed webhook destinations or alternate payout/refund procedures for the pilot.
- [ ] Keep refunds on held-payout charges inside the app's admin workflow; do not issue held-payout refunds from the Stripe Dashboard.

### Approval checkpoint

- [ ] David explicitly approves the exact migration/deployment/settings actions and separately approves the five €5 smoke transactions (including their refund/recovery side effects where applicable).
- [ ] If any source-manifest, migration-history, seller-allowlist, Stripe-mode, or fee/cap check differs from the approved plan, stop and keep the feature disabled.

## After an approved combined release

- [ ] Run `docs/held-payouts-five-eur-smoke-tests.md` only within the approved test window.
- [ ] Verify each case from the app, settlement ledger/audit trail, and Stripe records without modifying or deleting audit history.
- [ ] Stop immediately on a duplicate charge/transfer/refund, mismatched seller/amount/currency/metadata, unexpected instant payout, unresolved external refund, or reconciliation-required state. Preserve records and escalate; do not retry a financial mutation blindly.
- [ ] Report the deployment ID, test evidence, unresolved items, and whether pilot flags remain enabled. Do not widen the allowlist or cap without separate approval.
