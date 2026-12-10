export type MonetizationPaymentState =
  | 'unpaid'
  | 'paid'
  | 'past_due'
  | 'requires_action'
  | 'refunded'
  | 'disputed'
  | 'revoked'

export type InvoicePaymentStatus = 'paid' | 'failed' | 'refunded' | 'disputed' | 'uncollectible'

const SUBSCRIPTION_LIFECYCLE_EVENT_TYPES = new Set([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
])

const MONETIZATION_INVOICE_EVENT_TYPES = new Set([
  'invoice.paid',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
  'invoice.payment_action_required',
  'invoice.marked_uncollectible',
])

export function isSubscriptionLifecycleEventType(eventType: string): boolean {
  return SUBSCRIPTION_LIFECYCLE_EVENT_TYPES.has(eventType)
}

export function isMonetizationInvoiceEventType(eventType: string): boolean {
  return MONETIZATION_INVOICE_EVENT_TYPES.has(eventType)
}

export function invoicePaidEventAction(
  eventType: 'invoice.paid' | 'invoice.payment_succeeded',
): 'apply_paid' | 'acknowledge_only' {
  // `invoice.paid` is the authoritative entitlement signal. Stripe may also
  // deliver `invoice.payment_succeeded`; acknowledge it without granting or
  // updating paid state and wait for the canonical invoice event.
  return eventType === 'invoice.paid' ? 'apply_paid' : 'acknowledge_only'
}

export function assertStripeEventLivemode(
  stripeObject: { livemode?: unknown },
  eventLivemode: boolean,
  context: string,
): void {
  if (typeof stripeObject.livemode !== 'boolean' || stripeObject.livemode !== eventLivemode) {
    throw new Error(`${context} livemode does not match its Stripe event`)
  }
}

export function eventTimestamp(value: unknown): number | null {
  const timestamp = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(timestamp) ? timestamp : null
}

/**
 * Apply newer Stripe events in order. If two events share Stripe's second-level
 * timestamp, allow an equally or more restrictive state but never let an
 * equally-timed success undo a refund, dispute, or access revocation.
 */
export function shouldApplyStripeEventState(
  currentEventCreated: unknown,
  eventCreated: number,
  currentState: string | null | undefined,
  nextState: string,
  priorities: Readonly<Record<string, number>>,
): boolean {
  const currentTimestamp = eventTimestamp(currentEventCreated)
  if (currentTimestamp === null || eventCreated > currentTimestamp) return true
  if (eventCreated < currentTimestamp) return false
  return (priorities[nextState] ?? 0) >= (priorities[currentState ?? ''] ?? -1)
}

function stripeObjectId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value
  if (value && typeof value === 'object') {
    const id = (value as { id?: unknown }).id
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  return null
}

/** Return the charge reference from a Stripe PaymentIntent, expanded or not. */
export function latestChargeIdFromPaymentIntent(paymentIntent: unknown): string | null {
  if (!paymentIntent || typeof paymentIntent !== 'object') return null
  return stripeObjectId((paymentIntent as { latest_charge?: unknown }).latest_charge)
}

export function invoicePaymentLinkFields(
  paymentIntentId: string | null,
  chargeId: string | null,
): { stripe_payment_intent_id?: string; stripe_charge_id?: string } {
  return {
    ...(paymentIntentId ? { stripe_payment_intent_id: paymentIntentId } : {}),
    ...(chargeId ? { stripe_charge_id: chargeId } : {}),
  }
}

/**
 * Charge webhooks can be matched either by their concrete charge ID or by the
 * PaymentIntent stored on the invoice-level payment row. Keeping both keys
 * lets disputes/refunds resolve even if the charge ID was not yet persisted.
 */
export function chargePaymentLookupKeys(charge: unknown): {
  chargeId: string | null
  paymentIntentId: string | null
} {
  if (!charge || typeof charge !== 'object') return { chargeId: null, paymentIntentId: null }
  const value = charge as { id?: unknown; payment_intent?: unknown }
  return {
    chargeId: stripeObjectId(value.id),
    paymentIntentId: stripeObjectId(value.payment_intent),
  }
}

export function invoiceSubscriptionPaymentState(
  status: 'paid' | 'failed' | 'uncollectible',
  paymentIntentStatus?: string | null,
  override?: 'requires_action' | 'revoked',
): MonetizationPaymentState {
  if (status === 'paid') return 'paid'
  if (status === 'uncollectible') return 'revoked'
  if (override) return override
  return paymentIntentStatus === 'requires_action' ? 'requires_action' : 'past_due'
}

export function refundedChargeOutcome(): { status: InvoicePaymentStatus; paymentState: MonetizationPaymentState } {
  // Fail closed even for a partial refund: any refunded subscription charge
  // requires a subsequent verified successful invoice before access returns.
  return { status: 'refunded', paymentState: 'refunded' }
}

export function closedDisputeOutcome(
  disputeStatus: string,
  amountRefundedCents: number,
): { status: InvoicePaymentStatus; paymentState: MonetizationPaymentState } {
  if (disputeStatus === 'won') {
    return amountRefundedCents > 0
      ? { status: 'refunded', paymentState: 'refunded' }
      : { status: 'paid', paymentState: 'paid' }
  }
  // Unknown/non-won terminal outcomes are treated as a loss; do not grant
  // subscription access on ambiguous dispute statuses.
  return { status: 'uncollectible', paymentState: 'revoked' }
}

export type CheckoutSessionRetryDecision =
  | { kind: 'reuse'; url: string }
  | { kind: 'pending' }
  | { kind: 'expired' }

/** A complete session remains blocking until its subscription webhook reconciles it. */
export function checkoutSessionRetryDecision(session: {
  status?: unknown
  url?: unknown
}): CheckoutSessionRetryDecision {
  if (session.status === 'open') {
    return typeof session.url === 'string' && session.url.length > 0
      ? { kind: 'reuse', url: session.url }
      : { kind: 'pending' }
  }
  if (session.status === 'expired') return { kind: 'expired' }
  return { kind: 'pending' }
}
