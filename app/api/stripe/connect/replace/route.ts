export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { isHeldPayoutFlowEnabled } from '@/lib/settlement/held-payout'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { normalizeStripeConnectCountryCode } from '@/lib/stripe/connect-countries'
import { getConnectAccountRecoveryBlockReason } from '@/lib/stripe/connect-account-recovery'

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL || 'https://freetrust.co'
const IDEMPOTENCY_RETRY_WINDOW_MS = 20 * 60 * 60 * 1000

type ReplacementAttempt = {
  id: string
  user_id: string
  previous_account_id: string
  target_country: string
  replacement_account_id: string | null
  status: 'creating' | 'account_created' | 'linked' | 'manual_review'
  created_at: string
}

function fail(message: string, status: number, code: string) {
  return NextResponse.json({ error: message, code }, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function getAttempt(admin: ReturnType<typeof createAdminClient>, userId: string, previousAccountId: string) {
  return admin.from('stripe_connect_account_replacement_attempts')
    .select('id, user_id, previous_account_id, target_country, replacement_account_id, status, created_at')
    .eq('user_id', userId)
    .eq('previous_account_id', previousAccountId)
    .maybeSingle()
}

async function verifyReplacementIsSafe(
  admin: ReturnType<typeof createAdminClient>,
  accountId: string,
  userId: string,
  targetCountry: string,
) {
  if (!stripe) throw new Error('Stripe is not configured')

  const account = await stripe.accounts.retrieve(accountId)
  if (account.id !== accountId) throw new Error('Connected account identity did not match')

  const [balance, directCharges, transfers, payouts] = await Promise.all([
    stripe.balance.retrieve({}, { stripeAccount: accountId }),
    stripe.charges.list({ limit: 1 }, { stripeAccount: accountId }),
    stripe.transfers.list({ destination: accountId, limit: 1 }),
    stripe.payouts.list({ limit: 1 }, { stripeAccount: accountId }),
  ])

  // Every query is scoped to the authenticated seller or the exact old account.
  // Any error (including an absent migration/table) throws and blocks replacement.
  const [orders, basketItems, ledger, orderFinalizations, basketFinalizations] = await Promise.all([
    admin.from('orders').select('id').eq('seller_id', userId).limit(1),
    admin.from('order_items').select('id').eq('seller_id', userId).limit(1),
    admin.from('settlement_ledger').select('id').eq('seller_id', userId).limit(1),
    admin.from('settlement_order_finalizations').select('order_id').eq('stripe_account_id', accountId).limit(1),
    admin.from('settlement_basket_line_finalizations').select('order_id').eq('seller_id', userId).limit(1),
  ])
  const databaseResults = [orders, basketItems, ledger, orderFinalizations, basketFinalizations]
  if (databaseResults.some(result => result.error)) {
    throw new Error('Could not verify FreeTrust order and settlement history')
  }

  const reason = getConnectAccountRecoveryBlockReason({
    currentCountry: account.country ?? null,
    targetCountry,
    accountType: account.type ?? null,
    detailsSubmitted: Boolean(account.details_submitted),
    chargesEnabled: Boolean(account.charges_enabled),
    payoutsEnabled: Boolean(account.payouts_enabled),
    availableBalances: balance.available.map(item => ({ amount: item.amount })),
    pendingBalances: balance.pending.map(item => ({ amount: item.amount })),
    hasDirectCharges: directCharges.data.length > 0,
    hasTransfers: transfers.data.length > 0,
    hasPayouts: payouts.data.length > 0,
    hasSellerOrders: (orders.data ?? []).length > 0,
    hasSellerOrderItems: (basketItems.data ?? []).length > 0,
    hasSettlementLedgerRows: (ledger.data ?? []).length > 0,
    hasFinalizedSettlementRows: (orderFinalizations.data ?? []).length > 0 || (basketFinalizations.data ?? []).length > 0,
  })
  return reason
}

function blockMessage(reason: string) {
  if (reason === 'same-country') return 'Choose a different country from the one on the existing Stripe account.'
  if (reason === 'details-submitted') return 'This Stripe account already has submitted onboarding details. FreeTrust cannot safely replace it automatically.'
  if (reason === 'account-enabled') return 'This Stripe account can already accept charges or payouts, so it cannot be replaced automatically.'
  if (reason === 'nonzero-balance') return 'The existing Stripe account has a balance. It must be reviewed before any account change.'
  if (reason === 'stripe-activity') return 'Stripe shows payment, transfer, or payout history on this account. Manual review is required.'
  if (reason === 'freetrust-activity') return 'FreeTrust found order or settlement history for this seller. Manual review is required.'
  if (reason === 'not-express') return 'This account type cannot be replaced through this flow.'
  return 'The existing account country could not be verified. Manual review is required.'
}

async function markManualReview(
  admin: ReturnType<typeof createAdminClient>,
  attemptId: string,
  reason: string,
) {
  const { error } = await admin.from('stripe_connect_account_replacement_attempts').update({
    status: 'manual_review',
    review_reason: reason,
    updated_at: new Date().toISOString(),
  }).eq('id', attemptId)
  if (error) console.error('[stripe/connect/replace] could not persist manual-review state')
}

async function createAccountLink(accountId: string) {
  if (!stripe) throw new Error('Stripe is not configured')
  const link = await stripe.accountLinks.create({
    account: accountId,
    refresh_url: `${BASE_URL}/seller/connect/refresh`,
    return_url: `${BASE_URL}/seller/connect/complete`,
    type: 'account_onboarding',
  })
  return link.url
}

export async function POST(req: NextRequest) {
  if (!stripe) return fail('Payments are not configured. Please contact FreeTrust support.', 503, 'stripe_unavailable')

  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return fail('Sign in before changing your Stripe payout country.', 401, 'unauthorized')

  let body: { country?: unknown; confirm?: unknown }
  try {
    body = await req.json() as { country?: unknown; confirm?: unknown }
  } catch {
    return fail('Choose a payout country and confirm the account replacement.', 400, 'invalid_request')
  }
  if (body.confirm !== true) return fail('Confirm that a new Stripe account will be created and the old one will remain at Stripe.', 400, 'confirmation_required')

  const targetCountry = normalizeStripeConnectCountryCode(body.country)
  if (!targetCountry) return fail('That country is not available for payouts from FreeTrust through Stripe Connect.', 400, 'unsupported_country')

  const { data: profile, error: profileError } = await supabase.from('profiles')
    .select('stripe_account_id, stripe_onboarded, stripe_onboarding_complete')
    .eq('id', user.id)
    .maybeSingle()
  if (profileError || !profile) return fail('Could not verify your current Stripe setup.', 503, 'profile_unavailable')
  const previousAccountId = profile.stripe_account_id as string | null
  if (!previousAccountId) return fail('No existing Stripe account needs replacing. Start the normal country-selection flow instead.', 409, 'no_existing_account')
  if (profile.stripe_onboarded === true || profile.stripe_onboarding_complete === true) {
    return fail('This seller already has an active Stripe setup and cannot use automatic country replacement.', 409, 'account_onboarded')
  }

  const admin = createAdminClient()
  let attemptResult = await getAttempt(admin, user.id, previousAccountId)
  if (attemptResult.error) return fail('Country recovery is not available until its safety record is installed. Your existing Stripe account is unchanged.', 503, 'recovery_state_unavailable')

  let attempt = attemptResult.data as ReplacementAttempt | null
  if (attempt && attempt.target_country !== targetCountry) {
    return fail('A recovery attempt for this account already exists with a different country. Please contact FreeTrust for manual review.', 409, 'recovery_country_locked')
  }
  if (attempt?.status === 'manual_review') {
    return fail('This account needs manual review before a country change. Your existing account is unchanged.', 409, 'manual_review_required')
  }

  if (!attempt) {
    let blockReason: string | null
    try {
      blockReason = await verifyReplacementIsSafe(admin, previousAccountId, user.id, targetCountry)
    } catch {
      console.error('[stripe/connect/replace] preflight could not be completed')
      return fail('FreeTrust could not verify the Stripe account and settlement history. No account was changed; contact support for manual review.', 503, 'preflight_unavailable')
    }
    if (blockReason) {
      return fail(`${blockMessage(blockReason)} Your existing Stripe account is unchanged.`, 409, 'manual_review_required')
    }

    const { data: inserted, error: insertError } = await admin.from('stripe_connect_account_replacement_attempts').insert({
      user_id: user.id,
      previous_account_id: previousAccountId,
      target_country: targetCountry,
      status: 'creating',
    }).select('id, user_id, previous_account_id, target_country, replacement_account_id, status, created_at').single()
    if (insertError || !inserted) {
      // A parallel request may have won the unique (member, old account) claim.
      attemptResult = await getAttempt(admin, user.id, previousAccountId)
      if (attemptResult.error || !attemptResult.data) {
        return fail('Could not safely start country recovery. Your existing Stripe account is unchanged.', 503, 'recovery_claim_failed')
      }
      attempt = attemptResult.data as ReplacementAttempt
      if (attempt.target_country !== targetCountry) {
        return fail('A recovery attempt for this account already exists with a different country. Please contact FreeTrust for manual review.', 409, 'recovery_country_locked')
      }
      if (attempt.status === 'manual_review') {
        return fail('This account needs manual review before a country change. Your existing account is unchanged.', 409, 'manual_review_required')
      }
    } else {
      attempt = inserted as ReplacementAttempt
    }
  }

  if (!attempt) return fail('Could not safely start country recovery. Your existing Stripe account is unchanged.', 503, 'recovery_state_unavailable')

  // If a retry follows a successful profile update but a failed attempt-state write,
  // recognize the new link rather than creating or linking another account.
  let replacementAccountId = attempt.replacement_account_id
  if (replacementAccountId && previousAccountId !== replacementAccountId) {
    const { data: currentProfile, error: currentProfileError } = await supabase.from('profiles')
      .select('stripe_account_id')
      .eq('id', user.id)
      .maybeSingle()
    if (currentProfileError || !currentProfile) return fail('Could not recheck the member account link.', 503, 'profile_unavailable')
    if (currentProfile.stripe_account_id === replacementAccountId) {
      if (attempt.status !== 'linked') {
        const { error: linkedError } = await admin.from('stripe_connect_account_replacement_attempts').update({
          status: 'linked', updated_at: new Date().toISOString(),
        }).eq('id', attempt.id)
        if (linkedError) return fail('The new account is linked, but recovery status needs a retry. Refresh this page to continue.', 503, 'recovery_state_sync_failed')
      }
      try {
        return NextResponse.json({ url: await createAccountLink(replacementAccountId), account_country: targetCountry }, { headers: { 'Cache-Control': 'no-store' } })
      } catch {
        return fail('The new account is linked. Refresh Seller Payments to request a fresh onboarding link.', 502, 'onboarding_link_failed')
      }
    }
    if (currentProfile.stripe_account_id !== previousAccountId) {
      await markManualReview(admin, attempt.id, 'profile_account_changed')
      return fail('The member’s linked Stripe account changed during recovery. Manual review is required; no account was deleted.', 409, 'account_link_changed')
    }

    let blockReason: string | null
    try {
      blockReason = await verifyReplacementIsSafe(admin, previousAccountId, user.id, targetCountry)
    } catch {
      return fail('FreeTrust could not re-verify account and settlement history. No account link was changed; retry later or contact support.', 503, 'preflight_unavailable')
    }
    if (blockReason) {
      await markManualReview(admin, attempt.id, blockReason)
      return fail(`${blockMessage(blockReason)} Your existing Stripe account is unchanged.`, 409, 'manual_review_required')
    }
  }

  if (attempt.status === 'linked' && !replacementAccountId) {
    await markManualReview(admin, attempt.id, 'linked_state_missing_replacement_id')
    return fail('The recovery record is incomplete. Manual review is required; the existing Stripe account was not deleted.', 409, 'recovery_state_inconsistent')
  }

  if (!replacementAccountId) {
    const attemptAge = Date.now() - Date.parse(attempt.created_at)
    if (!Number.isFinite(attemptAge) || attemptAge < 0 || attemptAge > IDEMPOTENCY_RETRY_WINDOW_MS) {
      await markManualReview(admin, attempt.id, 'stripe_idempotency_window_expired')
      return fail('This recovery attempt is too old to retry safely. Manual review is required; the existing account remains unchanged.', 409, 'manual_review_required')
    }

    const { data: latestProfile, error: latestProfileError } = await supabase.from('profiles')
      .select('stripe_account_id')
      .eq('id', user.id)
      .maybeSingle()
    if (latestProfileError || !latestProfile) return fail('Could not recheck the member account link.', 503, 'profile_unavailable')
    if (latestProfile.stripe_account_id !== previousAccountId) {
      await markManualReview(admin, attempt.id, 'profile_account_changed_before_creation')
      return fail('The member’s linked Stripe account changed during recovery. Manual review is required; no account was deleted.', 409, 'account_link_changed')
    }

    let blockReason: string | null
    try {
      blockReason = await verifyReplacementIsSafe(admin, previousAccountId, user.id, targetCountry)
    } catch {
      return fail('FreeTrust could not re-verify account and settlement history. No account link was changed; retry later or contact support.', 503, 'preflight_unavailable')
    }
    if (blockReason) {
      await markManualReview(admin, attempt.id, blockReason)
      return fail(`${blockMessage(blockReason)} Your existing Stripe account is unchanged.`, 409, 'manual_review_required')
    }

    try {
      const replacement = await stripe.accounts.create({
        type: 'express',
        country: targetCountry,
        ...(user.email ? { email: user.email } : {}),
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
        ...(isHeldPayoutFlowEnabled(user.id) ? { settings: { payouts: { schedule: { interval: 'manual' } } } } : {}),
        business_profile: { mcc: '7372', url: BASE_URL },
      }, { idempotencyKey: `ft-connect-country-recovery-${attempt.id}` })
      replacementAccountId = replacement.id
    } catch {
      // Keep the durable attempt and reuse its same Stripe idempotency key on retry.
      return fail('Stripe could not finish creating the new account. Your existing account remains linked; retry this same country or contact support.', 502, 'replacement_creation_failed')
    }

    const { error: saveReplacementError } = await admin.from('stripe_connect_account_replacement_attempts').update({
      replacement_account_id: replacementAccountId,
      status: 'account_created',
      updated_at: new Date().toISOString(),
    }).eq('id', attempt.id).is('replacement_account_id', null)
    if (saveReplacementError) {
      // The durable attempt ID keeps account creation idempotent if the client retries.
      return fail('Stripe created a replacement account, but FreeTrust could not finish recording it. Your old account remains linked; retry the same country or contact support.', 503, 'replacement_record_failed')
    }
    attempt = { ...attempt, replacement_account_id: replacementAccountId, status: 'account_created' }
  }

  if (!replacementAccountId) return fail('No replacement account is available to link. Your existing account is unchanged.', 503, 'replacement_missing')

  const { data: linkedProfile, error: linkError } = await supabase.from('profiles').update({
    stripe_account_id: replacementAccountId,
    stripe_onboarded: false,
    stripe_onboarding_complete: false,
  }).eq('id', user.id).eq('stripe_account_id', previousAccountId).select('id').maybeSingle()
  if (linkError) return fail('The replacement exists but FreeTrust could not finish switching the member link. The original account is preserved; refresh and retry.', 503, 'profile_link_failed')
  if (!linkedProfile) {
    const { data: currentProfile, error: currentProfileError } = await supabase.from('profiles')
      .select('stripe_account_id').eq('id', user.id).maybeSingle()
    if (currentProfileError || currentProfile?.stripe_account_id !== replacementAccountId) {
      await markManualReview(admin, attempt.id, 'profile_compare_and_set_failed')
      return fail('The member’s Stripe link changed while recovery was running. Manual review is required; neither Stripe account was deleted.', 409, 'account_link_changed')
    }
  }

  const { error: linkedStateError } = await admin.from('stripe_connect_account_replacement_attempts').update({
    status: 'linked',
    updated_at: new Date().toISOString(),
  }).eq('id', attempt.id)
  if (linkedStateError) {
    return fail('The new account is linked, but recovery status needs a retry. Refresh Seller Payments to continue.', 503, 'recovery_state_sync_failed')
  }

  try {
    return NextResponse.json({ url: await createAccountLink(replacementAccountId), account_country: targetCountry }, { headers: { 'Cache-Control': 'no-store' } })
  } catch {
    return fail('The new account is linked. Refresh Seller Payments to request a fresh onboarding link.', 502, 'onboarding_link_failed')
  }
}
