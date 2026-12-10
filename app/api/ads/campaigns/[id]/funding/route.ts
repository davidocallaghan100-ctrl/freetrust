export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canManageCampaignOwner } from '@/lib/ads/access'
import { validateAdFundingAmountBody } from '@/lib/ads/api-contracts'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { isUuid } from '@/lib/ads/policy'
import {
  FREETRUST_AD_FUNDING_TYPE,
  handleAdFundingCheckoutSession,
  persistAdFundingCheckoutSession,
} from '@/lib/ads/stripe-funding'
import { validateAdFundingCheckoutSession } from '@/lib/ads/funding-validation'
import { assertAdFundingEnvironment, getConfiguredStripeLivemode } from '@/lib/ads/stripe-mode'
import { getFreeTrustBaseUrl } from '@/lib/monetization/stripe'

const FUNDING_FIELDS = 'id, campaign_id, amount_cents, livemode, status, stripe_checkout_session_id'
const CHECKOUT_LIFETIME_SECONDS = 30 * 60
type AdFundingIntentRow = {
  id: string
  campaign_id: string
  amount_cents: number
  livemode: boolean
  status: string
  stripe_checkout_session_id: string | null
}

function toValidationSession(session: Stripe.Checkout.Session) {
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

function toValidationIntent(
  intent: AdFundingIntentRow,
  campaignLivemode: boolean,
) {
  return {
    ...intent,
    amount_cents: Number(intent.amount_cents),
    campaign_livemode: campaignLivemode,
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } },
) {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return privateJson({ error: 'Unauthorized' }, 401)
  if (!isUuid(params.id)) return privateJson({ error: 'Invalid campaign id' }, 400)

  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
  const amountResult = validateAdFundingAmountBody(parsed.value)
  if (!amountResult.ok) return privateJson({ error: amountResult.error }, 400)
  const amountCents = amountResult.value

  const secretKey = process.env.STRIPE_SECRET_KEY?.trim()
  if (!secretKey) return privateJson({ error: 'Stripe funding is not configured' }, 503)

  let livemode: boolean
  let baseUrl: string
  let stripe: Stripe
  try {
    livemode = getConfiguredStripeLivemode(secretKey)
    assertAdFundingEnvironment(livemode)
    baseUrl = getFreeTrustBaseUrl()
    stripe = new Stripe(secretKey, { apiVersion: '2024-04-10' })
  } catch {
    return privateJson({ error: 'Stripe funding is not configured safely' }, 503)
  }

  try {
    const admin = createAdminClient()
    const { data: campaign, error: campaignError } = await admin
      .from('ad_campaigns')
      .select('id, created_by, owner_type, owner_id, billing_mode, campaign_name, livemode, lifetime_budget_cents, funded_balance_cents, spent_cents, status, approved_at')
      .eq('id', params.id)
      .maybeSingle()
    if (campaignError) {
      console.error('[POST /api/ads/campaigns/[id]/funding] campaign lookup failed:', campaignError.message)
      return privateJson({ error: 'Campaign funding is temporarily unavailable' }, 503)
    }
    if (!campaign) return privateJson({ error: 'Campaign not found' }, 404)
    if (campaign.billing_mode !== 'prepaid') {
      return privateJson({ error: 'Admin-free placements do not use prepaid funding' }, 409)
    }
    if (!await canManageCampaignOwner(admin, user.id, campaign.owner_type, campaign.owner_id)) {
      return privateJson({ error: 'Forbidden' }, 403)
    }
    if (campaign.livemode !== livemode) {
      return privateJson({ error: 'This campaign belongs to a different Stripe mode. Create a new campaign in the configured environment.' }, 409)
    }
    if (!campaign.approved_at || ['draft', 'pending_approval', 'completed', 'rejected'].includes(campaign.status)) {
      return privateJson({ error: 'Campaigns must be approved before they can be funded' }, 409)
    }

    const { data: pendingRows, error: pendingError } = await admin
      .from('ad_campaign_funding')
      .select(FUNDING_FIELDS)
      .eq('campaign_id', campaign.id)
      .eq('funded_by', user.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(1)
    if (pendingError) {
      console.error('[POST /api/ads/campaigns/[id]/funding] pending intent lookup failed:', pendingError.message)
      return privateJson({ error: 'Campaign funding is temporarily unavailable' }, 503)
    }

    let fundingIntent: AdFundingIntentRow | null = pendingRows?.[0] ?? null
    if (fundingIntent) {
      if (Number(fundingIntent.amount_cents) !== amountCents || fundingIntent.livemode !== livemode) {
        return privateJson({ error: 'A different funding Checkout is already pending for this campaign' }, 409)
      }
      if (fundingIntent.stripe_checkout_session_id) {
        const existingSession = await stripe.checkout.sessions.retrieve(fundingIntent.stripe_checkout_session_id)
        const validation = validateAdFundingCheckoutSession(
          toValidationSession(existingSession),
          toValidationIntent(fundingIntent, campaign.livemode),
        )
        if (validation.ok && existingSession.url) {
          return privateJson({
            fundingIntentId: fundingIntent.id,
            checkoutSessionId: existingSession.id,
            url: existingSession.url,
            amountCents,
            currency: 'eur',
            livemode,
            reused: true,
          })
        }
        if (existingSession.status === 'expired') {
          await handleAdFundingCheckoutSession(admin, existingSession)
          fundingIntent = null
        } else if (existingSession.status === 'complete') {
          return privateJson({ error: 'Payment is being processed; refresh the campaign funding status shortly' }, 409)
        } else {
          console.error('[POST /api/ads/campaigns/[id]/funding] stored Checkout failed validation:', validation.ok ? 'missing URL' : validation.reason)
          return privateJson({ error: 'The pending Checkout could not be verified; contact support before retrying' }, 409)
        }
      }
    }

    let fundingId: string
    if (fundingIntent) {
      fundingId = fundingIntent.id
    } else {
      const { data, error } = await admin.rpc('reserve_ad_campaign_funding', {
        p_campaign_id: campaign.id,
        p_funded_by: user.id,
        p_amount_cents: amountCents,
        p_livemode: livemode,
      })
      if (error || typeof data !== 'string' || !isUuid(data)) {
        console.error('[POST /api/ads/campaigns/[id]/funding] funding reservation failed:', error?.message ?? 'invalid intent id')
        return privateJson({ error: 'Funding cannot be reserved for this campaign' }, 409)
      }
      fundingId = data
    }

    // Reload after the reservation RPC because it may have returned an existing
    // intent during a concurrent retry. Never trust a caller-supplied intent id.
    const { data: storedFunding, error: storedError } = await admin
      .from('ad_campaign_funding')
      .select(FUNDING_FIELDS)
      .eq('id', fundingId)
      .maybeSingle()
    if (storedError || !storedFunding || storedFunding.status !== 'pending') {
      console.error('[POST /api/ads/campaigns/[id]/funding] reserved intent could not be verified:', storedError?.message ?? 'not pending')
      return privateJson({ error: 'Funding intent could not be verified' }, 503)
    }
    if (Number(storedFunding.amount_cents) !== amountCents || storedFunding.livemode !== livemode) {
      return privateJson({ error: 'Funding intent does not match the requested amount or Stripe mode' }, 409)
    }
    if (storedFunding.stripe_checkout_session_id) {
      return privateJson({ error: 'A Checkout is already being prepared for this campaign; retry shortly' }, 409)
    }

    const metadata = {
      type: FREETRUST_AD_FUNDING_TYPE,
      funding_id: fundingId,
      campaign_id: campaign.id,
    }
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      currency: 'eur',
      client_reference_id: fundingId,
      expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_LIFETIME_SECONDS,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'eur',
          unit_amount: amountCents,
          product_data: {
            name: 'FreeTrust campaign funding',
            description: campaign.campaign_name.slice(0, 250),
          },
        },
      }],
      ...(user.email ? { customer_email: user.email } : {}),
      metadata,
      payment_intent_data: { metadata },
      success_url: `${baseUrl}/feed?ad_funding=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/feed?ad_funding=cancelled&campaign_id=${encodeURIComponent(campaign.id)}`,
    }, { idempotencyKey: `freetrust-ad-funding-checkout-${fundingId}` })

    if (!session.url) {
      await admin.from('ad_campaign_funding')
        .update({ status: 'reconciliation_required', updated_at: new Date().toISOString() })
        .eq('id', fundingId)
        .eq('status', 'pending')
      try { await stripe.checkout.sessions.expire(session.id) } catch { /* keep the intent fail-closed */ }
      return privateJson({ error: 'Stripe did not return a Checkout link; the intent was held for reconciliation' }, 503)
    }

    try {
      const bound = await persistAdFundingCheckoutSession(admin, fundingId, session)
      if (!bound) throw new Error('Checkout session was not bound to its funding intent')
    } catch (bindingError) {
      await admin.from('ad_campaign_funding')
        .update({ status: 'reconciliation_required', updated_at: new Date().toISOString() })
        .eq('id', fundingId)
        .eq('status', 'pending')
      try { await stripe.checkout.sessions.expire(session.id) } catch { /* do not return an unbound URL */ }
      console.error('[POST /api/ads/campaigns/[id]/funding] Checkout binding failed:', bindingError)
      return privateJson({ error: 'Checkout could not be safely bound to its funding intent; contact support' }, 503)
    }

    return privateJson({
      fundingIntentId: fundingId,
      checkoutSessionId: session.id,
      url: session.url,
      amountCents,
      currency: 'eur',
      livemode,
      reused: false,
    }, 201)
  } catch (error) {
    console.error('[POST /api/ads/campaigns/[id]/funding] unexpected:', error instanceof Error ? error.message : String(error))
    return privateJson({ error: 'Could not start campaign funding Checkout' }, 503)
  }
}
