import Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  isExactAdFundingSessionLink,
  validateAdFundingCheckoutSession,
  validateAdFundingSession,
  type AdFundingIntentForValidation,
  type AdFundingSessionForValidation,
} from './funding-validation'

export const FREETRUST_AD_FUNDING_TYPE = 'freetrust_ad_funding'

function toValidationSession(session: Stripe.Checkout.Session): AdFundingSessionForValidation {
  return {
    id: session.id,
    mode: session.mode,
    status: session.status,
    payment_status: session.payment_status,
    amount_total: session.amount_total,
    currency: session.currency,
    livemode: session.livemode,
    client_reference_id: session.client_reference_id,
    metadata: session.metadata,
  }
}

async function readFundingIntent(
  admin: SupabaseClient,
  fundingId: string,
): Promise<AdFundingIntentForValidation> {
  const { data: fundingRow, error: fundingError } = await admin
    .from('ad_campaign_funding')
    .select('id, campaign_id, amount_cents, livemode, status, stripe_checkout_session_id')
    .eq('id', fundingId)
    .maybeSingle()
  if (fundingError) throw new Error(`Could not read ad funding intent: ${fundingError.message}`)
  if (!fundingRow) throw new Error(`Ad funding intent ${fundingId} was not found`)

  const { data: campaign, error: campaignError } = await admin
    .from('ad_campaigns')
    .select('livemode')
    .eq('id', fundingRow.campaign_id)
    .maybeSingle()
  if (campaignError) throw new Error(`Could not read ad campaign Stripe mode: ${campaignError.message}`)
  if (!campaign) throw new Error(`Ad funding campaign ${fundingRow.campaign_id} was not found`)

  return {
    id: fundingRow.id,
    campaign_id: fundingRow.campaign_id,
    amount_cents: Number(fundingRow.amount_cents),
    livemode: fundingRow.livemode,
    campaign_livemode: campaign.livemode,
    status: fundingRow.status,
    stripe_checkout_session_id: fundingRow.stripe_checkout_session_id,
  }
}

async function requireReconciliation(
  admin: SupabaseClient,
  fundingId: string,
  sessionId: string,
): Promise<void> {
  const { error } = await admin
    .from('ad_campaign_funding')
    .update({ status: 'reconciliation_required', updated_at: new Date().toISOString() })
    .eq('id', fundingId)
    .eq('status', 'pending')
    .eq('stripe_checkout_session_id', sessionId)
  if (error) throw new Error(`Could not flag ad funding for reconciliation: ${error.message}`)
}

/**
 * Process only FreeTrust advertising funding sessions. The Stripe webhook
 * route remains the caller and must have verified the event signature first.
 * The database RPC is the idempotent source of truth for crediting funds.
 */
export async function handleAdFundingCheckoutSession(
  admin: SupabaseClient,
  session: Stripe.Checkout.Session,
): Promise<boolean> {
  if (session.metadata?.type !== FREETRUST_AD_FUNDING_TYPE) return false

  const fundingId = session.metadata.funding_id
  if (!fundingId) throw new Error('Ad funding checkout is missing funding_id metadata')

  const funding = await readFundingIntent(admin, fundingId)
  const validationSession = toValidationSession(session)

  if (session.status === 'expired') {
    if (!isExactAdFundingSessionLink(validationSession, funding)) {
      throw new Error(`Expired ad funding session ${session.id} does not match its stored funding intent`)
    }
    if (funding.status === 'failed') return true
    if (funding.status !== 'pending') {
      throw new Error(`Expired ad funding session ${session.id} is not linked to a pending intent`)
    }

    const { error } = await admin
      .from('ad_campaign_funding')
      .update({ status: 'failed', updated_at: new Date().toISOString() })
      .eq('id', fundingId)
      .eq('status', 'pending')
      .eq('stripe_checkout_session_id', session.id)
      .eq('livemode', session.livemode)
    if (error) throw new Error(`Could not expire ad funding intent: ${error.message}`)
    return true
  }

  if (session.status !== 'complete') {
    throw new Error(`Ad funding session ${session.id} has unexpected status ${session.status ?? 'unknown'}`)
  }

  const validation = validateAdFundingSession(validationSession, funding)
  if (!validation.ok) {
    const exactStoredSession = session.id === funding.stripe_checkout_session_id
      && session.client_reference_id === funding.id
      && session.metadata?.funding_id === funding.id
      && session.metadata?.campaign_id === funding.campaign_id
      && session.metadata?.type === FREETRUST_AD_FUNDING_TYPE
    if (
      exactStoredSession
      && funding.status === 'pending'
      && ['wrong_livemode', 'wrong_campaign_livemode', 'wrong_amount', 'wrong_currency'].includes(validation.reason)
    ) {
      await requireReconciliation(admin, funding.id, session.id)
    }
    throw new Error(`Ad funding session ${session.id} failed validation: ${validation.reason}`)
  }
  if (validation.duplicate) return true

  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent?.id ?? null

  const { data: credited, error: settleError } = await admin.rpc('settle_ad_campaign_funding', {
    p_funding_id: fundingId,
    p_stripe_session_id: session.id,
    p_payment_intent_id: paymentIntentId,
    p_amount_cents: session.amount_total,
    p_currency: session.currency,
    p_livemode: session.livemode,
  })
  if (settleError) throw new Error(`Could not credit ad campaign funding: ${settleError.message}`)

  if (credited === true) return true

  // A duplicate, distinct Stripe event for the same successful Checkout is
  // accepted only if the durable funding row already records the exact same
  // session and amount. No client-supplied value can reach this path.
  const { data: persistedFunding, error: readError } = await admin
    .from('ad_campaign_funding')
    .select('status, amount_cents, livemode, stripe_checkout_session_id')
    .eq('id', fundingId)
    .maybeSingle()
  if (readError) throw new Error(`Could not verify ad funding result: ${readError.message}`)
  if (
    persistedFunding?.status === 'paid'
    && Number(persistedFunding.amount_cents) === session.amount_total
    && persistedFunding.livemode === session.livemode
    && persistedFunding.stripe_checkout_session_id === session.id
  ) return true

  throw new Error(`Ad funding ${fundingId} was not credited; manual reconciliation may be required`)
}

/** Persist the server-created Checkout session before returning its URL. */
export async function persistAdFundingCheckoutSession(
  admin: SupabaseClient,
  fundingId: string,
  session: Stripe.Checkout.Session,
): Promise<boolean> {
  if (session.metadata?.type !== FREETRUST_AD_FUNDING_TYPE) return false

  const funding = await readFundingIntent(admin, fundingId)
  const validation = validateAdFundingCheckoutSession(toValidationSession(session), funding)
  if (!validation.ok) {
    throw new Error(`Ad funding Checkout ${session.id} failed binding validation: ${validation.reason}`)
  }
  if (validation.duplicate) return true

  const { error } = await admin
    .from('ad_campaign_funding')
    .update({ stripe_checkout_session_id: session.id, updated_at: new Date().toISOString() })
    .eq('id', funding.id)
    .eq('campaign_id', funding.campaign_id)
    .eq('amount_cents', funding.amount_cents)
    .eq('livemode', session.livemode)
    .eq('status', 'pending')
    .is('stripe_checkout_session_id', null)
  if (error) throw new Error(`Could not bind ad funding Checkout session: ${error.message}`)

  // Supabase updates do not return changed rows unless explicitly selected.
  // Re-read the row to ensure the compare-and-set actually bound this session.
  const persisted = await readFundingIntent(admin, fundingId)
  if (
    persisted.status === 'pending'
    && persisted.livemode === session.livemode
    && persisted.campaign_livemode === session.livemode
    && persisted.stripe_checkout_session_id === session.id
  ) return true

  throw new Error(`Ad funding Checkout ${session.id} was not bound to its pending intent`)
}
