import 'server-only'
import {
  cjRefundRetryDelayMs,
  type CjRefundAttemptResult,
  type CjRefundOrder,
} from './cj-refunds'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type ClaimedCjRefundOrder = CjRefundOrder & {
  buyer_id: string
  cj_step: string
  refund_attempts: number
  refund_claim_token: string | null
  refund_claim_expires_at: string | null
  catalogue_snapshot: unknown
}

export type CjRefundOrderUpdate = Record<string, unknown>

export type CjRefundWorkerResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'refunded'; refundId: string }
  | { outcome: 'retry_scheduled'; reason: string; nextAttemptAt: string }
  | { outcome: 'reconciliation_required'; reason: string }

export type CjRefundWorkerDependencies = {
  refund: (order: CjRefundOrder) => Promise<CjRefundAttemptResult>
  updateOrder: (orderId: string, claimToken: string, update: CjRefundOrderUpdate) => Promise<void>
  now?: () => Date
}

function validCjOrderNumber(value: unknown): value is string {
  return typeof value === 'string' && /^FTCJ[A-Za-z0-9]{6,40}$/.test(value)
}

function snapshotTitle(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'CJ supplier product'
  const title = (value as Record<string, unknown>).title
  return typeof title === 'string' && title.trim()
    ? title.trim().slice(0, 200)
    : 'CJ supplier product'
}

async function updateClaimedRefund(
  order: ClaimedCjRefundOrder,
  dependencies: CjRefundWorkerDependencies,
  update: CjRefundOrderUpdate,
) {
  await dependencies.updateOrder(order.id, order.refund_claim_token!, {
    ...update,
    refund_claim_token: null,
    refund_claim_expires_at: null,
    updated_at: (dependencies.now ?? (() => new Date()))().toISOString(),
  })
}

/** Processes only a claimed CJ-order refund. Stripe ambiguity never triggers a blind retry. */
export async function processClaimedCjSupplierRefund(
  order: ClaimedCjRefundOrder,
  dependencies: CjRefundWorkerDependencies,
): Promise<CjRefundWorkerResult> {
  if (order.status !== 'refund_processing' || !order.refund_claim_token) {
    return { outcome: 'skipped', reason: 'refund_claim_missing' }
  }

  const now = dependencies.now ?? (() => new Date())
  const markReconciliation = async (reason: string, extra: CjRefundOrderUpdate = {}) => {
    await updateClaimedRefund(order, dependencies, {
      ...extra,
      status: 'reconciliation_required',
      cj_step: 'reconciliation_required',
      refund_last_error_code: reason,
      last_error_code: reason,
    })
    return { outcome: 'reconciliation_required', reason } as const
  }

  if (!UUID_PATTERN.test(order.id)
    || !validCjOrderNumber(order.cj_order_number)
    || !Number.isSafeInteger(order.refund_attempts)
    || order.refund_attempts < 1
    || order.refund_attempts > 4
    || !['refund_started', 'refund_pending'].includes(order.cj_step)) {
    return markReconciliation('cj_refund_order_scope_invalid')
  }

  const result = await dependencies.refund(order)
  if (result.outcome === 'refunded') {
    await updateClaimedRefund(order, dependencies, {
      status: 'refunded',
      cj_step: 'refunded',
      stripe_refund_id: result.refundId,
      refund_completed_at: now().toISOString(),
      refund_last_error_code: null,
      refund_notice_status: 'pending',
      refund_notice_claim_token: null,
      refund_notice_claim_expires_at: null,
      refund_notice_attempts: 0,
      refund_notice_next_attempt_at: now().toISOString(),
      refund_notice_last_error_code: null,
    })
    return { outcome: 'refunded', refundId: result.refundId }
  }

  if (result.outcome === 'reconciliation_required') {
    return markReconciliation(result.reason)
  }

  const delay = cjRefundRetryDelayMs(order.refund_attempts)
  if (delay === null) {
    return markReconciliation(
      result.outcome === 'pending'
        ? 'stripe_refund_still_pending_after_max_attempts'
        : 'stripe_refund_retry_limit_reached',
      result.outcome === 'pending' ? { stripe_refund_id: result.refundId } : {},
    )
  }

  const nextAttemptAt = new Date(now().getTime() + delay).toISOString()
  await updateClaimedRefund(order, dependencies, {
    status: 'refund_required',
    cj_step: 'refund_retry',
    ...(result.outcome === 'pending' ? { stripe_refund_id: result.refundId } : {}),
    refund_next_attempt_at: nextAttemptAt,
    refund_last_error_code: result.reason,
    last_error_code: result.reason,
  })
  return { outcome: 'retry_scheduled', reason: result.reason, nextAttemptAt }
}

export type ClaimedCjRefundNoticeOrder = {
  id: string
  buyer_id: string
  cj_order_number: string
  status: string
  cj_step: string
  amount_cents: number
  currency: string
  stripe_refund_id: string | null
  refund_completed_at: string | null
  refund_notice_status: string
  refund_notice_claim_token: string | null
  refund_notice_attempts: number
  catalogue_snapshot: unknown
}

export type CjRefundNoticeResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'sent' }
  | { outcome: 'retry_scheduled'; nextAttemptAt: string }
  | { outcome: 'failed'; reason: string }

export type CjRefundNoticeDependencies = {
  sendNotice: (input: {
    buyerId: string
    orderId: string
    orderTitle: string
    amountCents: number
    currency: string
  }) => Promise<{ sent: boolean; reason?: string }>
  updateNotice: (orderId: string, claimToken: string, update: CjRefundOrderUpdate) => Promise<void>
  now?: () => Date
}

/** Sends a transactional notice only after the Stripe refund is confirmed succeeded. */
export async function processClaimedCjRefundNotice(
  order: ClaimedCjRefundNoticeOrder,
  dependencies: CjRefundNoticeDependencies,
): Promise<CjRefundNoticeResult> {
  if (order.status !== 'refunded'
    || order.refund_notice_status !== 'sending'
    || !order.refund_notice_claim_token) {
    return { outcome: 'skipped', reason: 'refund_notice_claim_missing' }
  }

  const now = dependencies.now ?? (() => new Date())
  const finish = async (update: CjRefundOrderUpdate) => {
    await dependencies.updateNotice(order.id, order.refund_notice_claim_token!, {
      ...update,
      refund_notice_claim_token: null,
      refund_notice_claim_expires_at: null,
      updated_at: now().toISOString(),
    })
  }

  if (!UUID_PATTERN.test(order.id)
    || !UUID_PATTERN.test(order.buyer_id)
    || !validCjOrderNumber(order.cj_order_number)
    || order.cj_step !== 'refunded'
    || !order.stripe_refund_id
    || !order.refund_completed_at
    || !Number.isSafeInteger(order.amount_cents)
    || order.amount_cents <= 0
    || typeof order.currency !== 'string'
    || order.currency.toLowerCase() !== 'eur'
    || !Number.isSafeInteger(order.refund_notice_attempts)
    || order.refund_notice_attempts < 1
    || order.refund_notice_attempts > 4) {
    await finish({
      refund_notice_status: 'failed',
      refund_notice_last_error_code: 'refund_notice_order_scope_invalid',
    })
    return { outcome: 'failed', reason: 'refund_notice_order_scope_invalid' }
  }

  let sent = false
  let sendReason = ''
  try {
    const result = await dependencies.sendNotice({
      buyerId: order.buyer_id,
      orderId: order.id,
      orderTitle: snapshotTitle(order.catalogue_snapshot),
      amountCents: order.amount_cents,
      currency: order.currency,
    })
    sent = result.sent
    sendReason = result.reason ?? ''
  } catch {
    sendReason = 'refund_notice_send_failed'
  }

  if (sent) {
    await finish({
      refund_notice_status: 'sent',
      refund_notice_sent_at: now().toISOString(),
      refund_notice_last_error_code: null,
    })
    return { outcome: 'sent' }
  }

  const reason = sendReason === 'no_email'
    ? 'refund_notice_buyer_email_unavailable'
    : 'refund_notice_send_failed'
  const delay = sendReason === 'no_email' ? null : cjRefundRetryDelayMs(order.refund_notice_attempts)
  if (delay === null) {
    await finish({
      refund_notice_status: 'failed',
      refund_notice_last_error_code: reason,
    })
    return { outcome: 'failed', reason }
  }

  const nextAttemptAt = new Date(now().getTime() + delay).toISOString()
  await finish({
    refund_notice_status: 'pending',
    refund_notice_next_attempt_at: nextAttemptAt,
    refund_notice_last_error_code: reason,
  })
  return { outcome: 'retry_scheduled', nextAttemptAt }
}
