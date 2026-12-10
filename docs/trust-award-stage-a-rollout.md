# Trust-award Stage A rollout and verification

## Scope

This release closes the generic client award endpoints, makes the profile
completion claim server-verified, fixes the database idempotency writer, and
restricts the ₮200 signup award to accounts whose `auth.users.created_at` is on
or after the recorded rollout instant. It does not reconcile article rewards,
change marketplace fees, top up historical accounts, or edit existing ledger
rows. The profile-completion reward is the Stage C-approved ₮50 and follows the
six fields used by the active profile-completeness UI. The migration retires the
old seven-field ₮10 trigger/function; any prior profile reward ledger row counts
as claimed, so no recipient is retroactively topped up. The migration also
removes browser-role write grants/policies from `trust_balances`
and `trust_ledger`. Anonymous and authenticated SELECT access to `trust_balances`
is retained because balances are an intentionally public reputation metric;
`trust_ledger` remains authenticated and protected by its own-row RLS policy.
Server writes continue through service-role RPCs.

## Signup cutoff activation

The migration inserts `trust_signup_bonus_policy.rollout_at` as `NULL`, which
denies every signup claim through `signup_bonus_is_eligible`. It also blocks the
currently deployed signup handlers' legacy direct service-role insert fallback
for a fresh ₮200/₮200 balance row, so that fallback cannot bypass the cutoff
during the migration-before-deploy window. The normal `issue_trust_once` path
runs as its database function owner and remains the only supported grant writer.

The deployed pre-Stage-A handlers were audited at the release base: their
partial-grant branch calls `issue_trust` with `type='signup_bonus_topup'`, and
Stage A rejects that type inside `issue_trust_event` before any ledger or wallet
write. The only direct wallet fallbacks in those handlers are fresh-row
`INSERT`s, covered by the service-role insert trigger; neither handler directly
updates an existing balance. Thus the legacy grant paths are blocked while the
cutoff remains `NULL` without a broad trigger on legitimate wallet updates.

Do not substitute the migration timestamp or a planned deployment time. Once
Stage A code is live and the Production migration has been separately approved
and applied, activate the policy once with:

```sql
UPDATE public.trust_signup_bonus_policy
   SET rollout_at = clock_timestamp()
 WHERE singleton IS TRUE
   AND rollout_at IS NULL
RETURNING rollout_at;
```

Record the returned UTC timestamp with the release record. The statement must
return exactly one row. If it returns zero rows, stop and inspect the existing
policy value; never overwrite or move an established cutoff to make an account
eligible. This activation is a separate Production write and requires explicit
approval.

## Isolated verification

Use only a data-less Supabase branch or the approved `freetrust-test` project.
Never point this procedure at Production. Prepare a schema-ready baseline for
`auth.users`, `profiles`, `trust_balances`, and `trust_ledger`, then apply the
Stage A migration and verify:

1. Migration applies with no duplicate referenced ledger keys.
2. Authenticated and anonymous roles have no INSERT/UPDATE/DELETE/TRUNCATE,
   REFERENCES, or TRIGGER privileges on `trust_balances` or `trust_ledger`;
   anonymous and authenticated SELECT access remains available for public
   `trust_balances`, authenticated SELECT remains available for own-row
   `trust_ledger`, and no non-SELECT RLS policy remains on either table.
3. `signup_bonus_is_eligible` returns false before activation, and false for a
   user created before the cutoff after activation.
4. A service-role direct insert of a new ₮200/₮200 balance row is rejected by
   `trust_balances_block_signup_fallback`; the server-side `issue_trust_once`
   function can still issue an eligible claim.
5. A synthetic user created at/after the cutoff can claim exactly ₮200 once;
   repeated callback/API attempts leave the ledger and balance unchanged.
6. An older synthetic user receives no signup award; direct RPC calls for an
   ineligible account or a `signup_bonus_topup` fail closed.
7. The profile claim requires the active UI's six stored fields, awards ₮50,
   does not duplicate a legacy profile-award row, and issues at most once.
8. A transaction-wrapped migration run followed by `ROLLBACK` leaves no Stage A
   schema objects or altered trigger/function definitions behind. Then apply
   the migration separately for the authenticated Preview flow.

Remove all synthetic auth/profile/ledger rows after the Preview flow. Do not
copy member data from Production to the test environment.

The isolated runtime smoke at `scripts/trust-award-stage-a-runtime-smoke.mjs`
probes the NULL cutoff, the legacy partial top-up RPC, the legacy canonical
signup RPC, and the direct fresh-wallet insert. It runs only when
`STAGE_A_NULL_CUTOFF_SMOKE=1` is passed to the Vercel Preview build; it refuses
to run outside Preview or unless both the Supabase URL and service-role JWT
identify `freetrust-test`. The script creates a unique synthetic auth user,
checks that no Trust rows were written, and removes its ledger, balance, and
auth-user rows in `finally`. Confirm `rollout_at` is still NULL using the
read-only Supabase query before starting the Preview build.

## Production rollout record (2026-12-10)

- Pre-migration export: `/home/computer/storage/private/freetrust-stage-a-pre-migration-2026-12-10/production-full-export.json`.
- Migration `20261209171400` applied to Production with the cutoff left `NULL`.
- Stage A application deployed READY as Vercel deployment `dpl_GDiu135hefueYADaWtj1GjPB26Nx`; `https://freetrust.co` aliases this deployment.
- After confirming the new app was serving, the cutoff was activated once. Returned `rollout_at`: `2026-12-10 15:54:09.601866+00`.
- Post-activation read-only check: one migration record, 207 balances, 412 ledger rows, zero claims; the existing profile-field guard remains enabled. The target test account predates the cutoff.
- Live checks: `/api/trust/action` returns 403; unauthenticated `/api/trust/award` returns 401. `/api/directory/members` returned 145 profiles and omitted the target account ID. `/community`, `/impact`, and the homepage loaded; public leaderboard/impact/stats/invest metrics APIs returned 200 without the target ID. No Production signup or profile-bonus claim was generated for testing.
- PITR was not enabled. Stage A.2, historical Trust corrections/reversal, and fee changes remain separate gated work.
