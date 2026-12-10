import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const root = new URL('../', import.meta.url)
const read = relative => readFileSync(new URL(relative, root), 'utf8')

test('generic member-callable trust-action endpoint is closed', () => {
  const route = read('app/api/trust/action/route.ts')
  assert.match(route, /export async function POST\(\)/)
  assert.match(route, /status: 403/)
  assert.doesNotMatch(route, /NextRequest|req\.json|issue_trust/)
})

test('member award endpoint ignores request values and only invokes verified profile claim', () => {
  const route = read('app/api/trust/award/route.ts')
  assert.match(route, /claimProfileCompletionBonus\(user\.id\)/)
  assert.doesNotMatch(route, /NextRequest|req\.json|body\?\.amount|body\?\.reason|issue_trust/)

  const helper = read('lib/trust/profileCompletionBonus.ts')
  const rewards = read('lib/trust/rewards.ts')
  assert.match(rewards, /COMPLETE_PROFILE:\s*50/)
  assert.match(helper, /PROFILE_COMPLETION_BONUS_AMOUNT = TRUST_REWARDS\.COMPLETE_PROFILE/)
  assert.match(helper, /p_amount: PROFILE_COMPLETION_BONUS_AMOUNT/)
  assert.match(helper, /import\s+\{\s*TRUST_REWARDS\s*\}/)
  assert.match(helper, /claim_profile_completion_bonus/)
})

test('profile completion compatibility route shares the same verified claim', () => {
  const route = read('app/api/profile/complete-bonus/route.ts')
  assert.match(route, /claimProfileCompletionBonus\(user\.id\)/)
  assert.doesNotMatch(route, /trust_balance|amount:\s*10|bonus:\s*10|trust_ledger/)
})

test('signup claim checks database-owned rollout eligibility before reading or issuing grants', () => {
  const route = read('app/api/auth/signup-bonus/route.ts')
  const eligibility = route.indexOf("'signup_bonus_is_eligible'")
  const balanceRead = route.indexOf(".from('trust_balances')")
  const issue = route.indexOf("admin.rpc('issue_trust_once'")
  assert.ok(eligibility >= 0 && balanceRead > eligibility && issue > balanceRead)
  assert.match(route, /signupEligible !== true[\s\S]*?status: 403/)
  assert.match(route, /signup-bonus:v1:\$\{user\.id\}:\$\{expectedAmount\}/)
  assert.match(route, /reason: 'manual_review'/)
  assert.doesNotMatch(route, /admin\.rpc\('issue_trust'|signup_bonus_topup.*p_amount|\.from\('trust_balances'\)\s*\.insert\(|\.from\('trust_ledger'\)\s*\.insert\(/)
})

test('auth callback requires cutoff eligibility and shares one atomic signup claim without split writes', () => {
  const callback = read('app/auth/callback/route.ts')
  const grant = callback.slice(
    callback.indexOf('// Determine "new user"'),
    callback.indexOf('// Award founding member badge'),
  )
  assert.match(grant, /signup_bonus_is_eligible/)
  assert.match(grant, /const isNewUser = !existingBalance && !existingBalanceError/)
  assert.match(grant, /const mayIssueSignupBonus = !signupEligibilityError && signupEligible === true/)
  assert.match(grant, /signupEligible === true/)
  assert.match(grant, /admin\.rpc\('issue_trust_once'/)
  assert.match(grant, /signup-bonus:v1:\$\{user\.id\}:\$\{signupAmount\}/)
  assert.match(grant, /priorSignupGrantsError/)
  assert.doesNotMatch(grant, /admin\.rpc\('issue_trust'|\.from\('trust_balances'\)\s*\.insert\(|\.from\('trust_ledger'\)\s*\.insert\(/)
})

test('migration leaves signup rollout unactivated and derives eligibility from auth.users.created_at', () => {
  const migration = read('supabase/migrations/20261209171400_trust_award_idempotency.sql')
  assert.match(migration, /INSERT INTO public\.trust_signup_bonus_policy \(singleton, rollout_at\)[\s\S]*?VALUES \(true, NULL\)/i)
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.signup_bonus_is_eligible\(p_user_id uuid\)[\s\S]*?FROM auth\.users[\s\S]*?v_created_at >= v_rollout_at/i)
  assert.match(migration, /IF NOT public\.signup_bonus_is_eligible\(p_user_id\) THEN[\s\S]*?signup bonus account is not eligible/i)
  assert.match(migration, /p_amount <> 200/)
  assert.match(migration, /signup_bonus_topup/)
  assert.match(migration, /REVOKE ALL ON TABLE public\.trust_signup_bonus_policy FROM PUBLIC, anon, authenticated, service_role/i)
})

test('migration blocks the deployed legacy direct-insert fallback for ₮200 signup wallets', () => {
  const migration = read('supabase/migrations/20261209171400_trust_award_idempotency.sql')
  assert.match(migration, /FUNCTION public\.block_legacy_signup_balance_fallback\(\)[\s\S]*?SECURITY INVOKER/i)
  assert.match(migration, /IF current_user = 'service_role'[\s\S]*?NEW\.balance = 200[\s\S]*?NEW\.lifetime = 200[\s\S]*?RAISE EXCEPTION/i)
  assert.match(migration, /CREATE TRIGGER trust_balances_block_signup_fallback\s+BEFORE INSERT ON public\.trust_balances/i)
})

test('legacy partial signup top-ups are rejected before the atomic writer can write', () => {
  const migration = read('supabase/migrations/20261209171400_trust_award_idempotency.sql')
  const writer = migration.slice(
    migration.indexOf('CREATE OR REPLACE FUNCTION public.issue_trust_event'),
    migration.indexOf('-- Keep older server-side callers working'),
  )
  const topUpGuard = writer.indexOf("lower(btrim(p_type)) = 'signup_bonus_topup'")
  const cutoffGuard = writer.indexOf('IF NOT public.signup_bonus_is_eligible(p_user_id) THEN')
  const ledgerWrite = writer.indexOf('INSERT INTO public.trust_ledger')

  assert.ok(topUpGuard >= 0 && topUpGuard < ledgerWrite)
  assert.ok(cutoffGuard >= 0 && cutoffGuard < ledgerWrite)
  assert.match(writer, /signup_bonus_topup' OR p_amount <> 200 OR p_ref IS NOT NULL THEN/)
  assert.match(writer, /signup bonus must be one canonical ₮200 grant/i)
})

test('issue_trust_once deduplicates both claim keys and referenced events atomically', () => {
  const migration = read('supabase/migrations/20261209171400_trust_award_idempotency.sql')
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS trust_ledger_event_idempotency_uidx\s+ON public\.trust_ledger \(user_id, type, reference_id\)\s+WHERE reference_id IS NOT NULL/i)
  assert.match(migration, /ON CONFLICT \(claim_key\) DO NOTHING/i)
  assert.match(migration, /ON CONFLICT \(user_id, type, reference_id\) WHERE reference_id IS NOT NULL\s+DO NOTHING/i)
  assert.match(migration, /same-key retries[\s\S]*?different award details are errors/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.issue_trust_once\(text, uuid, integer, text, uuid, text\)\s+TO service_role/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.issue_trust_event\(uuid, integer, text, uuid, text\)[\s\S]*?service_role/i)
})

test('browser roles retain intended Trust reads but cannot write balances or ledger rows', () => {
  const migration = read('supabase/migrations/20261209171400_trust_award_idempotency.sql')
  assert.match(migration, /ALTER TABLE public\.trust_balances ENABLE ROW LEVEL SECURITY/i)
  assert.match(migration, /ALTER TABLE public\.trust_ledger ENABLE ROW LEVEL SECURITY/i)
  assert.match(migration, /FROM pg_policies[\s\S]*?tablename IN \('trust_balances', 'trust_ledger'\)/i)
  assert.match(migration, /CREATE POLICY "Trust balances are public"[\s\S]*?FOR SELECT TO anon, authenticated\s+USING \(true\)/i)
  assert.match(migration, /CREATE POLICY "Trust ledger users view own"[\s\S]*?FOR SELECT TO authenticated\s+USING \(auth\.uid\(\) = user_id\)/i)
  assert.match(migration, /REVOKE ALL PRIVILEGES ON TABLE public\.trust_balances FROM PUBLIC, anon, authenticated/i)
  assert.match(migration, /REVOKE ALL PRIVILEGES \(user_id, balance, lifetime, updated_at\)[\s\S]*?ON TABLE public\.trust_balances FROM PUBLIC, anon, authenticated/i)
  assert.match(migration, /GRANT SELECT ON TABLE public\.trust_balances TO anon, authenticated/i)
  assert.match(migration, /REVOKE ALL PRIVILEGES ON TABLE public\.trust_ledger FROM PUBLIC, anon, authenticated/i)
  assert.match(migration, /REVOKE ALL PRIVILEGES \(id, user_id, amount, type, reference_id, description, created_at\)[\s\S]*?ON TABLE public\.trust_ledger FROM PUBLIC, anon, authenticated/i)
  assert.match(migration, /GRANT SELECT ON TABLE public\.trust_ledger TO authenticated/i)
  assert.doesNotMatch(migration, /GRANT SELECT ON TABLE public\.trust_ledger TO anon/i)
})

test('profile claim awards the approved ₮50 once, verifies six fields, and recognizes legacy awards', () => {
  const migration = read('supabase/migrations/20261209171400_trust_award_idempotency.sql')
  const profilePage = read('components/profile/ProfilePage.tsx')
  const uiCompleteness = profilePage.match(/function calcCompleteness[\s\S]*?\n}/)?.[0] ?? ''
  assert.match(migration, /DROP TRIGGER IF EXISTS on_onboarding_complete/i)
  assert.match(migration, /DROP FUNCTION IF EXISTS public\.award_profile_complete_bonus\(\)/i)
  assert.match(migration, /FOR UPDATE;/i)
  assert.match(migration, /p_amount IS DISTINCT FROM 50/)
  const fields = ['full_name', 'bio', 'avatar_url', 'cover_url', 'location', 'website']
  for (const field of fields) {
    assert.ok(migration.includes(`nullif(btrim(v_profile.${field}), '') IS NULL`))
    assert.ok(uiCompleteness.includes(`done: !!profile.${field}?.trim()`))
  }
  assert.equal((uiCompleteness.match(/\{ label:/g) ?? []).length, fields.length)
  assert.match(migration, /type = 'award'[\s\S]*?profile 100% complete/i)
  assert.match(migration, /'profile-completion:v1:'/)
  assert.match(profilePage, /Complete your profile to earn[\s\S]*?₮50 bonus/)
  assert.match(profilePage, /You earned ₮50 Trust for completing your profile/)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.claim_profile_completion_bonus\(uuid, integer\)\s+TO service_role/i)
})
