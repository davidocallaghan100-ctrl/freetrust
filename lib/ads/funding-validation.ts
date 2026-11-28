export type AdFundingIntentForValidation = {
  id: string
  campaign_id: string
  amount_cents: number
  livemode: boolean
  campaign_livemode: boolean
  status: string
  stripe_checkout_session_id: string | null
}

export type AdFundingSessionForValidation = {
  id: string
  mode: string | null
  status: string | null
  payment_status: string | null
  amount_total: number | null
  currency: string | null
  livemode: boolean
  client_reference_id: string | null
  metadata: Record<string, string | undefined> | null
}

export type FundingSessionValidation =
  | { ok: true; duplicate: boolean }
  | { ok: false; reason: string }

/** Validate the initial Checkout response before binding its id to an intent. */
export function validateAdFundingCheckoutSession(
  session: AdFundingSessionForValidation,
  funding: AdFundingIntentForValidation,
): FundingSessionValidation {
  if (funding.status !== 'pending') return { ok: false, reason: 'intent_not_pending' }
  if (session.mode !== 'payment') return { ok: false, reason: 'wrong_mode' }
  if (session.client_reference_id !== funding.id) return { ok: false, reason: 'wrong_reference' }
  if (session.metadata?.type !== 'freetrust_ad_funding') return { ok: false, reason: 'wrong_type' }
  if (session.metadata?.funding_id !== funding.id) return { ok: false, reason: 'wrong_funding_intent' }
  if (session.metadata?.campaign_id !== funding.campaign_id) return { ok: false, reason: 'wrong_campaign' }
  if (funding.campaign_livemode !== funding.livemode) {
    return { ok: false, reason: 'wrong_campaign_livemode' }
  }
  if (session.livemode !== funding.livemode) return { ok: false, reason: 'wrong_livemode' }
  if (session.status !== 'open') return { ok: false, reason: 'not_open' }
  if (session.payment_status !== 'unpaid') return { ok: false, reason: 'not_unpaid' }
  if (!Number.isSafeInteger(session.amount_total) || session.amount_total !== funding.amount_cents) {
    return { ok: false, reason: 'wrong_amount' }
  }
  if (session.currency?.toLowerCase() !== 'eur') return { ok: false, reason: 'wrong_currency' }

  if (funding.stripe_checkout_session_id) {
    return session.id === funding.stripe_checkout_session_id
      ? { ok: true, duplicate: true }
      : { ok: false, reason: 'checkout_session_already_bound' }
  }
  return { ok: true, duplicate: false }
}

/**
 * Verify every server-created Checkout binding before crediting prepaid funds.
 * The Stripe event signature is verified by the calling webhook; this function
 * binds the event to one persisted funding intent and one deployment mode.
 */
export function validateAdFundingSession(
  session: AdFundingSessionForValidation,
  funding: AdFundingIntentForValidation,
): FundingSessionValidation {
  if (session.mode !== 'payment') return { ok: false, reason: 'wrong_mode' }
  if (session.client_reference_id !== funding.id) return { ok: false, reason: 'wrong_reference' }
  if (session.metadata?.type !== 'freetrust_ad_funding') return { ok: false, reason: 'wrong_type' }
  if (session.metadata?.funding_id !== funding.id) return { ok: false, reason: 'wrong_funding_intent' }
  if (session.metadata?.campaign_id !== funding.campaign_id) return { ok: false, reason: 'wrong_campaign' }
  if (funding.campaign_livemode !== funding.livemode) {
    return { ok: false, reason: 'wrong_campaign_livemode' }
  }
  if (!funding.stripe_checkout_session_id || session.id !== funding.stripe_checkout_session_id) {
    return { ok: false, reason: 'wrong_checkout_session' }
  }
  if (session.livemode !== funding.livemode) return { ok: false, reason: 'wrong_livemode' }
  if (session.status !== 'complete') return { ok: false, reason: 'not_complete' }
  if (session.payment_status !== 'paid') return { ok: false, reason: 'not_paid' }
  if (!Number.isSafeInteger(session.amount_total) || session.amount_total !== funding.amount_cents) {
    return { ok: false, reason: 'wrong_amount' }
  }
  if (session.currency?.toLowerCase() !== 'eur') return { ok: false, reason: 'wrong_currency' }

  if (funding.status === 'paid') return { ok: true, duplicate: true }
  if (funding.status !== 'pending') return { ok: false, reason: 'intent_not_pending' }
  return { ok: true, duplicate: false }
}

/** Link an expired event to its exact stored session before marking it failed. */
export function isExactAdFundingSessionLink(
  session: AdFundingSessionForValidation,
  funding: AdFundingIntentForValidation,
): boolean {
  return session.mode === 'payment'
    && session.id === funding.stripe_checkout_session_id
    && session.client_reference_id === funding.id
    && session.metadata?.type === 'freetrust_ad_funding'
    && session.metadata?.funding_id === funding.id
    && session.metadata?.campaign_id === funding.campaign_id
    && funding.campaign_livemode === funding.livemode
    && session.livemode === funding.livemode
}
