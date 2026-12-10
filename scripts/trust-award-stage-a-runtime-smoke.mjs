import crypto from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const expectedProjectRef = 'hgxjmcgomekffsuzgtbs'
const failures = []
const results = {}
let supabase
let userId
let fatalError

function record(name, passed, details = {}) {
  results[name] = { passed, ...details }
  if (!passed) failures.push(name)
}

function errorDetails(error, expectedText) {
  const message = error?.message ?? ''
  return {
    blocked: Boolean(error),
    expectedGuard: Boolean(error) && message.toLowerCase().includes(expectedText.toLowerCase()),
    code: error?.code ?? null,
  }
}

try {
  if (process.env.STAGE_A_NULL_CUTOFF_SMOKE !== '1') {
    throw new Error('The isolated runtime smoke requires its explicit build-only opt-in flag')
  }
  if (process.env.VERCEL_ENV !== 'preview') {
    throw new Error('The isolated runtime smoke may run only in a Vercel Preview build')
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!supabaseUrl || new URL(supabaseUrl).hostname !== `${expectedProjectRef}.supabase.co`) {
    throw new Error('Preview Supabase URL is not the approved isolated test project')
  }
  if (!serviceRoleKey) throw new Error('Preview service-role key is missing')

  const jwtParts = serviceRoleKey.split('.')
  if (jwtParts.length !== 3) throw new Error('Preview service-role key is not a JWT')
  const keyClaims = JSON.parse(Buffer.from(jwtParts[1], 'base64url').toString('utf8'))
  if (keyClaims.ref !== expectedProjectRef || keyClaims.role !== 'service_role') {
    throw new Error('Preview service-role key is not scoped to the isolated test project')
  }

  supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  const email = `stagea-null-cutoff-${crypto.randomUUID()}@example.com`
  const { data: created, error: createError } = await supabase.auth.admin.createUser({
    email,
    password: crypto.randomBytes(32).toString('hex'),
    email_confirm: true,
  })
  if (createError || !created?.user?.id) {
    throw new Error(`Could not create an isolated synthetic user (${createError?.code ?? 'no-user-id'})`)
  }
  userId = created.user.id

  const { data: eligible, error: eligibilityError } = await supabase.rpc('signup_bonus_is_eligible', {
    p_user_id: userId,
  })
  record('null_cutoff_is_ineligible', !eligibilityError && eligible === false, {
    eligible: eligibilityError ? null : eligible,
    code: eligibilityError?.code ?? null,
  })

  const topup = await supabase.rpc('issue_trust', {
    p_user_id: userId,
    p_amount: 100,
    p_type: 'signup_bonus_topup',
    p_ref: null,
    p_desc: 'Isolated Stage A runtime guard probe',
  })
  record('legacy_partial_signup_topup_rejected', errorDetails(
    topup.error,
    'signup bonus must be one canonical',
  ).expectedGuard, errorDetails(topup.error, 'signup bonus must be one canonical'))

  const canonicalGrant = await supabase.rpc('issue_trust', {
    p_user_id: userId,
    p_amount: 200,
    p_type: 'signup_bonus',
    p_ref: null,
    p_desc: 'Isolated Stage A runtime guard probe',
  })
  const canonicalResult = errorDetails(canonicalGrant.error, 'signup bonus account is not eligible')
  record('legacy_canonical_signup_rpc_rejected', canonicalResult.expectedGuard, canonicalResult)

  const { error: insertError } = await supabase.from('trust_balances').insert({
    user_id: userId,
    balance: 200,
    lifetime: 200,
  })
  const insertResult = errorDetails(insertError, 'direct service-role')
  record('legacy_fresh_wallet_insert_rejected', insertResult.expectedGuard, insertResult)

  const { count: ledgerCount, error: ledgerError } = await supabase
    .from('trust_ledger')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
  const { count: balanceCount, error: balanceError } = await supabase
    .from('trust_balances')
    .select('user_id', { count: 'exact', head: true })
    .eq('user_id', userId)
  record('no_grant_rows_created', !ledgerError && !balanceError && ledgerCount === 0 && balanceCount === 0, {
    ledgerCount,
    balanceCount,
    queryErrorCodes: [ledgerError?.code, balanceError?.code].filter(Boolean),
  })
} catch (error) {
  fatalError = error instanceof Error ? error.message : 'Unexpected runtime smoke failure'
  failures.push('runtime_setup_or_execution')
} finally {
  if (supabase && userId) {
    const ledgerCleanup = await supabase.from('trust_ledger').delete().eq('user_id', userId)
    const balanceCleanup = await supabase.from('trust_balances').delete().eq('user_id', userId)
    const profileCleanup = await supabase.from('profiles').delete().eq('id', userId)
    const userCleanup = await supabase.auth.admin.deleteUser(userId)
    const cleanupPassed = !ledgerCleanup.error && !balanceCleanup.error && !profileCleanup.error && !userCleanup.error
    record('synthetic_data_cleanup', cleanupPassed, {
      ledger: !ledgerCleanup.error,
      balance: !balanceCleanup.error,
      profile: !profileCleanup.error,
      authUser: !userCleanup.error,
      errorCodes: [ledgerCleanup.error?.code, balanceCleanup.error?.code, profileCleanup.error?.code, userCleanup.error?.code].filter(Boolean),
    })
  }
}

console.log(JSON.stringify({
  project: expectedProjectRef,
  environment: process.env.VERCEL_ENV ?? null,
  results,
  fatalError: fatalError ?? null,
  passed: failures.length === 0,
  failures,
}, null, 2))
if (failures.length) process.exitCode = 1
