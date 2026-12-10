import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true }
    if (specifier.startsWith('.') && !/\.[^/]+$/.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})

const { cjRefundRetryDelayMs, createOrReconcileCjRefund } = await import('../lib/fulfillment/cj-refunds.ts')
const {
  processClaimedCjRefundNotice,
  processClaimedCjSupplierRefund,
} = await import('../lib/fulfillment/cj-refund-worker.ts')

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const BUYER_ID = '22222222-2222-4222-8222-222222222222'
const PAYMENT_INTENT_ID = 'pi_test_cj_refund_1'
const FIXED_NOW = new Date('2026-11-24T20:00:00.000Z')

function refundOrder(overrides = {}) {
  return {
    id: ORDER_ID,
    cj_order_number: 'FTCJ1234567890',
    status: 'refund_processing',
    stripe_payment_intent_id: PAYMENT_INTENT_ID,
    stripe_refund_id: null,
    amount_cents: 2450,
    currency: 'eur',
    ...overrides,
  }
}

function claimedRefund(overrides = {}) {
  return {
    ...refundOrder(),
    buyer_id: BUYER_ID,
    cj_step: 'refund_started',
    refund_attempts: 1,
    refund_claim_token: 'refund-claim-1',
    refund_claim_expires_at: '2026-11-24T20:10:00.000Z',
    catalogue_snapshot: { title: 'Verified product' },
    ...overrides,
  }
}

function stripeRefund(overrides = {}) {
  return {
    id: 're_test_cj_refund_1',
    amount: 2450,
    currency: 'eur',
    status: 'succeeded',
    payment_intent: PAYMENT_INTENT_ID,
    metadata: { type: 'cj_supplier_product', cj_supplier_order_id: ORDER_ID },
    ...overrides,
  }
}

function stripeMock() {
  const calls = { retrieve: [], list: [], create: [] }
  const client = {
    refunds: {
      async retrieve(refundId) {
        calls.retrieve.push(refundId)
        return stripeRefund({ id: refundId })
      },
      async list(params) {
        calls.list.push(params)
        return { data: [], has_more: false }
      },
      async create(params, options) {
        calls.create.push({ params, options })
        return stripeRefund()
      },
    },
  }
  return { client, calls }
}

test('CJ refund retry schedule is bounded and rejects invalid attempts', () => {
  assert.equal(cjRefundRetryDelayMs(1), 60_000)
  assert.equal(cjRefundRetryDelayMs(2), 5 * 60_000)
  assert.equal(cjRefundRetryDelayMs(3), 15 * 60_000)
  assert.equal(cjRefundRetryDelayMs(4), null)
  assert.equal(cjRefundRetryDelayMs(0), null)
  assert.equal(cjRefundRetryDelayMs(1.5), null)
})

test('CJ full refund uses the exact paid amount and a stable order-scoped Stripe idempotency key', async () => {
  const { client, calls } = stripeMock()
  const result = await createOrReconcileCjRefund(refundOrder(), client)

  assert.deepEqual(result, { outcome: 'refunded', refundId: 're_test_cj_refund_1' })
  assert.equal(calls.list.length, 1)
  assert.deepEqual(calls.create, [{
    params: {
      payment_intent: PAYMENT_INTENT_ID,
      amount: 2450,
      metadata: { type: 'cj_supplier_product', cj_supplier_order_id: ORDER_ID },
    },
    options: { idempotencyKey: `cj-supplier-full-refund-${ORDER_ID}` },
  }])
})

test('persisted Stripe refund ID is retrieved exactly; it is never replaced by a second create call', async () => {
  const { client, calls } = stripeMock()
  const result = await createOrReconcileCjRefund(refundOrder({ stripe_refund_id: 're_persisted_1' }), client)

  assert.deepEqual(result, { outcome: 'refunded', refundId: 're_persisted_1' })
  assert.deepEqual(calls.retrieve, ['re_persisted_1'])
  assert.equal(calls.list.length, 0)
  assert.equal(calls.create.length, 0)
})

test('pre-existing partial or unrelated refund requires reconciliation and never creates another refund', async () => {
  const existingRefund = stripeRefund({ amount: 1000, metadata: { type: 'other_payment', cj_supplier_order_id: 'other-order' } })
  const { client, calls } = stripeMock()
  client.refunds.list = async (params) => {
    calls.list.push(params)
    return { data: [existingRefund], has_more: false }
  }
  const result = await createOrReconcileCjRefund(refundOrder(), client)

  assert.deepEqual(result, { outcome: 'reconciliation_required', reason: 'stripe_refund_already_exists' })
  assert.equal(calls.create.length, 0)
})

test('a timed-out Stripe create is reconciled by payment intent before any retry can create another refund', async () => {
  let creates = 0
  const { client, calls } = stripeMock()
  client.refunds.create = async (params, options) => {
    creates += 1
    calls.create.push({ params, options })
    throw new Error('simulated response timeout after provider acceptance')
  }
  const first = await createOrReconcileCjRefund(refundOrder(), client)
  assert.deepEqual(first, { outcome: 'retryable', reason: 'stripe_refund_request_uncertain' })

  client.refunds.list = async (params) => {
    calls.list.push(params)
    return { data: [stripeRefund()], has_more: false }
  }
  const second = await createOrReconcileCjRefund(refundOrder(), client)
  assert.deepEqual(second, { outcome: 'refunded', refundId: 're_test_cj_refund_1' })
  assert.equal(creates, 1)
})

test('refund processor records confirmed success and queues a notice without calling the supplier', async () => {
  const order = claimedRefund()
  const updates = []
  const result = await processClaimedCjSupplierRefund(order, {
    refund: async () => ({ outcome: 'refunded', refundId: 're_confirmed_1' }),
    updateOrder: async (orderId, claimToken, update) => {
      assert.equal(orderId, ORDER_ID)
      assert.equal(claimToken, 'refund-claim-1')
      updates.push(update)
    },
    now: () => FIXED_NOW,
  })

  assert.deepEqual(result, { outcome: 'refunded', refundId: 're_confirmed_1' })
  assert.equal(updates[0].status, 'refunded')
  assert.equal(updates[0].cj_step, 'refunded')
  assert.equal(updates[0].stripe_refund_id, 're_confirmed_1')
  assert.equal(updates[0].refund_notice_status, 'pending')
  assert.equal(updates[0].refund_claim_token, null)
})

test('refund processor backs off transient failures and stops at four attempts', async (t) => {
  await t.test('retryable error uses the bounded first delay', async () => {
    const updates = []
    const result = await processClaimedCjSupplierRefund(claimedRefund(), {
      refund: async () => ({ outcome: 'retryable', reason: 'stripe_refund_lookup_uncertain' }),
      updateOrder: async (_id, _token, update) => updates.push(update),
      now: () => FIXED_NOW,
    })
    assert.deepEqual(result, {
      outcome: 'retry_scheduled',
      reason: 'stripe_refund_lookup_uncertain',
      nextAttemptAt: '2026-11-24T20:01:00.000Z',
    })
    assert.equal(updates[0].status, 'refund_required')
    assert.equal(updates[0].cj_step, 'refund_retry')
  })

  await t.test('fourth attempt is sent to manual reconciliation', async () => {
    const updates = []
    const result = await processClaimedCjSupplierRefund(claimedRefund({ refund_attempts: 4 }), {
      refund: async () => ({ outcome: 'retryable', reason: 'stripe_refund_request_uncertain' }),
      updateOrder: async (_id, _token, update) => updates.push(update),
      now: () => FIXED_NOW,
    })
    assert.deepEqual(result, { outcome: 'reconciliation_required', reason: 'stripe_refund_retry_limit_reached' })
    assert.equal(updates[0].status, 'reconciliation_required')
  })
})

function claimedNotice(overrides = {}) {
  return {
    id: ORDER_ID,
    buyer_id: BUYER_ID,
    cj_order_number: 'FTCJ1234567890',
    status: 'refunded',
    cj_step: 'refunded',
    amount_cents: 2450,
    currency: 'eur',
    stripe_refund_id: 're_confirmed_1',
    refund_completed_at: FIXED_NOW.toISOString(),
    refund_notice_status: 'sending',
    refund_notice_claim_token: 'notice-claim-1',
    refund_notice_attempts: 1,
    catalogue_snapshot: { title: 'Verified product' },
    ...overrides,
  }
}

test('buyer notice sends only for a confirmed refund and records a sent state under its claim', async () => {
  const updates = []
  const noticeCalls = []
  const result = await processClaimedCjRefundNotice(claimedNotice(), {
    sendNotice: async (input) => {
      noticeCalls.push(input)
      return { sent: true }
    },
    updateNotice: async (orderId, claimToken, update) => {
      assert.equal(orderId, ORDER_ID)
      assert.equal(claimToken, 'notice-claim-1')
      updates.push(update)
    },
    now: () => FIXED_NOW,
  })

  assert.deepEqual(result, { outcome: 'sent' })
  assert.deepEqual(noticeCalls, [{
    buyerId: BUYER_ID,
    orderId: ORDER_ID,
    orderTitle: 'Verified product',
    amountCents: 2450,
    currency: 'eur',
  }])
  assert.equal(updates[0].refund_notice_status, 'sent')
  assert.equal(updates[0].refund_notice_claim_token, null)
})

test('buyer-notice delivery retries are bounded and a missing buyer email fails closed', async (t) => {
  await t.test('provider failure schedules a retry', async () => {
    const updates = []
    const result = await processClaimedCjRefundNotice(claimedNotice(), {
      sendNotice: async () => ({ sent: false, reason: 'provider_error' }),
      updateNotice: async (_id, _token, update) => updates.push(update),
      now: () => FIXED_NOW,
    })
    assert.deepEqual(result, { outcome: 'retry_scheduled', nextAttemptAt: '2026-11-24T20:01:00.000Z' })
    assert.equal(updates[0].refund_notice_status, 'pending')
  })

  await t.test('no email address is not retried indefinitely', async () => {
    const updates = []
    const result = await processClaimedCjRefundNotice(claimedNotice(), {
      sendNotice: async () => ({ sent: false, reason: 'no_email' }),
      updateNotice: async (_id, _token, update) => updates.push(update),
      now: () => FIXED_NOW,
    })
    assert.deepEqual(result, { outcome: 'failed', reason: 'refund_notice_buyer_email_unavailable' })
    assert.equal(updates[0].refund_notice_status, 'failed')
  })

  await t.test('attempt limit marks notice failed', async () => {
    const updates = []
    const result = await processClaimedCjRefundNotice(claimedNotice({ refund_notice_attempts: 4 }), {
      sendNotice: async () => ({ sent: false, reason: 'provider_error' }),
      updateNotice: async (_id, _token, update) => updates.push(update),
      now: () => FIXED_NOW,
    })
    assert.deepEqual(result, { outcome: 'failed', reason: 'refund_notice_send_failed' })
    assert.equal(updates[0].refund_notice_status, 'failed')
  })
})
