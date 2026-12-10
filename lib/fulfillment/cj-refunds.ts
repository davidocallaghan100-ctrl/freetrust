import 'server-only'

export const CJ_REFUND_MAX_ATTEMPTS = 4
export const CJ_REFUND_RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const

export type CjRefundOrder = {
  id: string
  cj_order_number: string
  status: string
  stripe_payment_intent_id: string | null
  stripe_refund_id: string | null
  amount_cents: number
  currency: string
}

export type CjRefundStripeSummary = {
  id: string
  amount: number
  currency: string
  status: string | null
  payment_intent: string | { id?: string } | null
  metadata: Record<string, string> | null
}

export type CjRefundStripeClient = {
  refunds: {
    retrieve: (refundId: string) => Promise<CjRefundStripeSummary>
    list: (params: { payment_intent: string; limit: number }) => Promise<{
      data: CjRefundStripeSummary[]
      has_more: boolean
    }>
    create: (
      params: {
        payment_intent: string
        amount: number
        metadata: Record<string, string>
      },
      options: { idempotencyKey: string },
    ) => Promise<CjRefundStripeSummary>
  }
}

export type CjRefundAttemptResult =
  | { outcome: 'refunded'; refundId: string }
  | { outcome: 'pending'; refundId: string; reason: string }
  | { outcome: 'retryable'; reason: string }
  | { outcome: 'reconciliation_required'; reason: string }

export function cjRefundRetryDelayMs(attempt: number): number | null {
  if (!Number.isSafeInteger(attempt) || attempt < 1) return null
  return CJ_REFUND_RETRY_BACKOFF_MS[attempt - 1] ?? null
}

function classifyRefund(refund: CjRefundStripeSummary, order: CjRefundOrder): CjRefundAttemptResult {
  const paymentIntentId = typeof refund.payment_intent === 'string'
    ? refund.payment_intent
    : refund.payment_intent && typeof refund.payment_intent.id === 'string'
      ? refund.payment_intent.id
      : null
  if (refund.metadata?.type !== 'cj_supplier_product'
    || refund.metadata?.cj_supplier_order_id !== order.id
    || paymentIntentId !== order.stripe_payment_intent_id) {
    return { outcome: 'reconciliation_required', reason: 'stripe_refund_identity_mismatch' }
  }
  if (refund.amount !== order.amount_cents
    || typeof refund.currency !== 'string'
    || refund.currency.toLowerCase() !== order.currency.toLowerCase()) {
    return { outcome: 'reconciliation_required', reason: 'stripe_refund_amount_or_currency_mismatch' }
  }
  if (refund.status === 'succeeded') return { outcome: 'refunded', refundId: refund.id }
  if (refund.status === 'pending' || refund.status === 'requires_action') {
    return { outcome: 'pending', refundId: refund.id, reason: 'stripe_refund_pending' }
  }
  return { outcome: 'reconciliation_required', reason: 'stripe_refund_not_succeeded' }
}

/**
 * Reconcile before creating a full refund. A stable Stripe idempotency key
 * prevents duplicate refunds after timeouts; any pre-existing unrelated or
 * partial refund is sent to manual reconciliation instead of being guessed at.
 */
export async function createOrReconcileCjRefund(
  order: CjRefundOrder,
  stripe: CjRefundStripeClient,
): Promise<CjRefundAttemptResult> {
  if (order.status !== 'refund_processing'
    || !/^FTCJ[A-Za-z0-9]{6,40}$/.test(order.cj_order_number)
    || !order.id
    || !order.stripe_payment_intent_id
    || !Number.isSafeInteger(order.amount_cents)
    || order.amount_cents <= 0
    || typeof order.currency !== 'string'
    || order.currency.toLowerCase() !== 'eur') {
    return { outcome: 'reconciliation_required', reason: 'stripe_refund_payment_details_invalid' }
  }

  // Once an ID is persisted, only retrieve that exact Stripe object. Never
  // create a second refund because a list/search response is incomplete.
  if (order.stripe_refund_id) {
    try {
      const refund = await stripe.refunds.retrieve(order.stripe_refund_id)
      if (refund.id !== order.stripe_refund_id) {
        return { outcome: 'reconciliation_required', reason: 'stripe_refund_id_mismatch' }
      }
      return classifyRefund(refund, order)
    } catch {
      return { outcome: 'retryable', reason: 'stripe_refund_lookup_uncertain' }
    }
  }

  let existing: CjRefundStripeSummary[]
  try {
    const page = await stripe.refunds.list({ payment_intent: order.stripe_payment_intent_id, limit: 100 })
    if (page.has_more) return { outcome: 'reconciliation_required', reason: 'stripe_refund_history_incomplete' }
    existing = Array.isArray(page.data) ? page.data : []
  } catch {
    return { outcome: 'retryable', reason: 'stripe_refund_lookup_uncertain' }
  }

  if (existing.length) {
    const matches = existing.filter((refund) => refund.metadata?.cj_supplier_order_id === order.id
      && refund.metadata?.type === 'cj_supplier_product')
    if (matches.length !== 1 || existing.length !== 1) {
      return { outcome: 'reconciliation_required', reason: 'stripe_refund_already_exists' }
    }
    return classifyRefund(matches[0], order)
  }

  try {
    const refund = await stripe.refunds.create({
      payment_intent: order.stripe_payment_intent_id,
      amount: order.amount_cents,
      metadata: {
        type: 'cj_supplier_product',
        cj_supplier_order_id: order.id,
      },
    }, { idempotencyKey: `cj-supplier-full-refund-${order.id}` })
    return classifyRefund(refund, order)
  } catch {
    return { outcome: 'retryable', reason: 'stripe_refund_request_uncertain' }
  }
}
