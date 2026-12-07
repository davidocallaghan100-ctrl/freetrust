import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import test, { before } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const resendStub = pathToFileURL(resolve(projectRoot, 'scripts/held-payout-runtime-resend-stub.mjs')).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/lib/resend') {
      return { url: resendStub, shortCircuit: true }
    }
    if (!specifier.startsWith('@/')) return nextResolve(specifier, context)

    const base = resolve(projectRoot, specifier.slice(2))
    const target = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, resolve(base, 'index.ts')]
      .find(candidate => existsSync(candidate))
    if (!target) throw new Error(`Could not resolve application alias ${specifier}`)
    return { url: pathToFileURL(target).href, shortCircuit: true }
  },
})

process.env.MARKETPLACE_HELD_PAYOUTS_ENABLED = 'true'
process.env.HELD_PAYOUTS_LIVE_PILOT = 'false'
process.env.STRIPE_SECRET_KEY = 'sk_test_held_payout_runtime_tests'
process.env.VERCEL_ENV = 'test'

const { allocateUnallocatedHeldRefund, confirmHeldRefundsFromRefundEvent, preflightHeldRefundsBeforeRelease } =
  await import('../lib/settlement/external-refunds.ts')
const { reconcileHeldRefund, refundHeldLedgerRow, releaseHeldOrder } =
  await import('../lib/settlement/held-payout.ts')
const { handleHeldStripeDisputeEvent } = await import('../lib/settlement/stripe-disputes.ts')

before(() => {
  assert.equal(process.env.MARKETPLACE_HELD_PAYOUTS_ENABLED, 'true')
  assert.equal(process.env.HELD_PAYOUTS_LIVE_PILOT, 'false')
  assert.equal(process.env.VERCEL_ENV, 'test')
})

class FakeQuery {
  constructor(db, table) {
    this.db = db
    this.table = table
    this.operation = 'select'
    this.values = null
    this.filters = []
    this.returning = false
  }

  select() {
    if (this.operation === 'update' || this.operation === 'insert') this.returning = true
    return this
  }

  update(values) {
    this.operation = 'update'
    this.values = values
    return this
  }

  insert(values) {
    this.operation = 'insert'
    this.values = values
    return this
  }

  eq(column, value) { this.filters.push(row => row[column] === value); return this }
  neq(column, value) { this.filters.push(row => row[column] !== value); return this }
  is(column, value) {
    this.filters.push(row => value === null ? row[column] == null : row[column] === value)
    return this
  }
  in(column, values) { this.filters.push(row => values.includes(row[column])); return this }
  not(column, operator, value) {
    if (operator === 'is' && value === null) this.filters.push(row => row[column] != null)
    return this
  }
  order() { return this }
  limit() { return this }

  upsert(values, options = {}) {
    this.operation = 'upsert'
    this.values = values
    this.upsertOptions = options
    return this
  }

  async maybeSingle() {
    const result = await this.execute()
    return { ...result, data: Array.isArray(result.data) ? result.data[0] ?? null : result.data }
  }

  async single() {
    const result = await this.execute()
    return { ...result, data: Array.isArray(result.data) ? result.data[0] ?? null : result.data }
  }

  then(resolveResult, rejectResult) {
    return this.execute().then(resolveResult, rejectResult)
  }

  async execute() {
    const rows = this.db.tables[this.table] ?? (this.db.tables[this.table] = [])
    const matching = rows.filter(row => this.filters.every(filter => filter(row)))

    if (this.operation === 'select') return { data: structuredClone(matching), error: null }

    if (this.operation === 'update') {
      const injectedError = this.db.consumeUpdateFailure(this.table)
      if (injectedError) return { data: null, error: injectedError }
      for (const row of matching) Object.assign(row, this.values)
      return { data: this.returning ? structuredClone(matching) : null, error: null }
    }

    if (this.operation === 'insert') {
      const inserted = Array.isArray(this.values) ? this.values : [this.values]
      rows.push(...inserted)
      return { data: this.returning ? structuredClone(inserted) : null, error: null }
    }

    if (this.operation === 'upsert') {
      const values = Array.isArray(this.values) ? this.values : [this.values]
      const conflictColumns = String(this.upsertOptions?.onConflict ?? '').split(',').filter(Boolean)
      for (const value of values) {
        const existing = conflictColumns.length
          ? rows.find(row => conflictColumns.every(column => row[column] === value[column]))
          : null
        if (existing && this.upsertOptions?.ignoreDuplicates) continue
        if (existing) Object.assign(existing, value)
        else rows.push(structuredClone(value))
      }
      return { data: null, error: null }
    }

    throw new Error(`Unsupported fake Supabase operation ${this.operation}`)
  }
}

class FakeSupabase {
  constructor(tables = {}, timeline = []) {
    this.tables = structuredClone(tables)
    this.timeline = timeline
    this.rpcHandlers = new Map()
    this.updateFailures = new Map()
    this.rpcCalls = []
  }

  from(table) { return new FakeQuery(this, table) }

  failNextUpdate(table, message) {
    this.updateFailures.set(table, new Error(message))
  }

  consumeUpdateFailure(table) {
    const error = this.updateFailures.get(table)
    if (error) this.updateFailures.delete(table)
    return error ?? null
  }

  async rpc(name, args) {
    this.timeline.push(`rpc:${name}`)
    this.rpcCalls.push({ name, args: structuredClone(args) })
    const handler = this.rpcHandlers.get(name)
    return handler ? handler(args) : { data: null, error: null }
  }
}

const testCharge = {
  id: 'ch_held_runtime', object: 'charge', livemode: false, currency: 'eur',
}

const testLedger = {
  id: 'ledger_held_runtime', order_id: 'order_held_runtime', order_line_id: null,
  seller_id: '11111111-1111-4111-8111-111111111111', stripe_account_id: 'acct_test_runtime',
  amount_cents: 9_500, original_amount_cents: 9_500, gross_amount_cents: 10_000,
  gross_refunded_cents: 0, buyer_fee_cents: 500, buyer_refunded_cents: 0,
  seller_reversed_cents: 0, currency: 'EUR', charge_id: testCharge.id,
  transfer_id: 'tr_held_runtime', transfer_reversal_id: null, refund_id: null,
  payout_id: null, state: 'held',
}

function createRefundDb({ pendingExternalStatus = null } = {}) {
  const db = new FakeSupabase({
    settlement_ledger: [structuredClone(testLedger)],
    orders: [{ id: testLedger.order_id, type: 'service', status: 'paid_held', refund_status: 'none', title: 'Test service' }],
    disputes: [],
    settlement_refunds: [],
    settlement_unallocated_refunds: [],
    settlement_unallocated_refund_resolutions: [],
    settlement_external_refund_status: pendingExternalStatus ? [pendingExternalStatus] : [],
  })

  db.rpcHandlers.set('assert_held_order_release_allowed', () => ({ data: true, error: null }))
  db.rpcHandlers.set('assert_held_single_item_refund_allowed', () => ({ data: true, error: null }))
  db.rpcHandlers.set('observe_pending_held_external_refund', args => {
    const rows = db.tables.settlement_external_refund_status
    const existing = rows.find(row => row.refund_id === args.p_refund_id)
    const lock = {
      refund_id: args.p_refund_id,
      charge_id: args.p_charge_id,
      order_id: args.p_order_id,
      amount_cents: args.p_amount_cents,
      currency: args.p_currency,
      provider_status: args.p_provider_status,
      event_id: args.p_event_id,
      metadata: args.p_metadata,
    }
    if (existing) Object.assign(existing, lock)
    else rows.push(lock)
    return { data: true, error: null }
  })
  db.rpcHandlers.set('complete_pending_held_external_refund', args => {
    const evidence = {
      refund_id: args.p_refund_id,
      charge_id: args.p_charge_id,
      order_id: args.p_order_id,
      amount_cents: args.p_amount_cents,
      currency: args.p_currency,
      provider_created_at: args.p_provider_created_at,
      raw_event_id: args.p_raw_event_id,
      metadata: args.p_metadata,
    }
    const rows = db.tables.settlement_unallocated_refunds
    const existing = rows.find(row => row.refund_id === evidence.refund_id)
    if (existing) Object.assign(existing, evidence)
    else rows.push(evidence)
    const status = db.tables.settlement_external_refund_status.find(row => row.refund_id === evidence.refund_id)
    if (status) status.provider_status = 'succeeded'
    return { data: true, error: null }
  })
  db.rpcHandlers.set('claim_unallocated_held_refund_alert', () => ({ data: 'claimed', error: null }))
  db.rpcHandlers.set('mark_unallocated_held_refund_alert_sent', () => ({ data: true, error: null }))

  db.rpcHandlers.set('claim_held_single_item_refund', args => {
    const order = db.tables.orders[0]
    order.status = 'refund_pending'
    order.refund_status = 'pending'
    db.tables.settlement_refunds.push({
      id: 'refund_request_runtime', order_id: order.id, ledger_id: testLedger.id,
      amount_cents: args.p_amount_cents, seller_reversal_amount_cents: 9_500,
      state: 'pending', provider_attempt: 0, stripe_transfer_reversal_id: null, stripe_refund_id: null,
    })
    return {
      data: {
        refund_request_id: 'refund_request_runtime', seller_reversal_amount_cents: 9_500,
        order_status_before: 'paid_held', refund_status_before: 'none', provider_attempt: 0,
      },
      error: null,
    }
  })

  db.rpcHandlers.set('set_held_order_refund_state', args => {
    const order = db.tables.orders.find(row => row.id === args.p_order_id)
    if (!order || (args.p_expected_status && order.status !== args.p_expected_status)) {
      return { data: false, error: null }
    }
    order.status = args.p_new_status
    order.refund_status = args.p_new_refund_status
    return { data: true, error: null }
  })

  db.rpcHandlers.set('finalize_held_settlement_refund', () => {
    db.tables.settlement_refunds[0].state = 'succeeded'
    db.tables.orders[0].status = 'refunded'
    db.tables.orders[0].refund_status = 'refunded'
    db.tables.settlement_ledger[0].state = 'refunded'
    return { data: 'succeeded', error: null }
  })

  return db
}

function createFakeStripe({ refunds = [], currentRefund = null, reversalPages = null, transferSnapshot = null, timeline = [] } = {}) {
  const reversals = []
  const calls = { refundLists: [], reversalLists: [], refundCreates: [], reversalCreates: [] }
  const stripe = {
    charges: {
      retrieve: async id => {
        timeline.push(`stripe:charge:${id}`)
        return { ...testCharge, id }
      },
    },
    refunds: {
      retrieve: async id => {
        timeline.push(`stripe:refund-retrieve:${id}`)
        if (currentRefund?.id === id) return currentRefund
        throw new Error(`Unexpected refund retrieve ${id}`)
      },
      list: async params => {
        calls.refundLists.push(params)
        timeline.push('stripe:refund-list')
        if (!params.starting_after) return { data: refunds, has_more: false }
        return { data: [], has_more: false }
      },
      create: async (params, options) => {
        calls.refundCreates.push({ params, options })
        timeline.push('stripe:refund-create')
        return {
          id: 're_app_runtime', object: 'refund', status: 'succeeded',
          charge: params.charge, amount: params.amount, currency: 'eur',
          created: 1_797_000_000, metadata: params.metadata,
        }
      },
    },
    transfers: {
      retrieve: async id => {
        timeline.push(`stripe:transfer-retrieve:${id}`)
        return transferSnapshot ?? { id, amount: 9_500, amount_reversed: 0 }
      },
      listReversals: async (transferId, params) => {
        calls.reversalLists.push({ transferId, params })
        timeline.push(`stripe:reversal-list:${params.starting_after ?? 'first'}`)
        if (reversalPages) {
          if (!params.starting_after) return reversalPages[0]
          const next = reversalPages.find((_, index) => reversalPages[index - 1]?.data?.at(-1)?.id === params.starting_after)
          return next ?? { data: [], has_more: false }
        }
        return { data: reversals, has_more: false }
      },
      createReversal: async (transferId, params, options) => {
        calls.reversalCreates.push({ transferId, params, options })
        timeline.push('stripe:reversal-create')
        const reversal = {
          id: `trr_runtime_${reversals.length + 1}`, object: 'transfer_reversal',
          transfer: transferId, amount: params.amount, currency: 'eur', metadata: params.metadata,
        }
        reversals.push(reversal)
        return reversal
      },
    },
    _reversals: reversals,
    _calls: calls,
  }
  return stripe
}

test('persisted held-order release still runs when all new-order pilot gates are off', async () => {
  const priorEnv = {
    marketplace: process.env.MARKETPLACE_HELD_PAYOUTS_ENABLED,
    livePilot: process.env.HELD_PAYOUTS_LIVE_PILOT,
    sellerIds: process.env.HELD_PAYOUTS_PILOT_SELLER_IDS,
    maxOrder: process.env.HELD_PAYOUTS_PILOT_MAX_ORDER_EUR,
    stripeKey: process.env.STRIPE_SECRET_KEY,
    vercelEnv: process.env.VERCEL_ENV,
  }
  process.env.MARKETPLACE_HELD_PAYOUTS_ENABLED = 'false'
  process.env.HELD_PAYOUTS_LIVE_PILOT = 'false'
  process.env.HELD_PAYOUTS_PILOT_SELLER_IDS = ''
  process.env.HELD_PAYOUTS_PILOT_MAX_ORDER_EUR = '1'
  process.env.STRIPE_SECRET_KEY = 'sk_live_local_fake_only'
  process.env.VERCEL_ENV = 'production'

  try {
    const timeline = []
    const db = createRefundDb()
    db.timeline = timeline
    db.tables.orders[0].status = 'delivered'
    db.rpcHandlers.set('claim_held_order_release', args => {
      const order = db.tables.orders.find(row => row.id === args.p_order_id)
      if (!order || order.status !== args.p_expected_status) return { data: false, error: null }
      order.status = 'release_pending'
      return { data: true, error: null }
    })
    db.rpcHandlers.set('assert_held_order_release_allowed', () => ({ data: true, error: null }))

    const stripe = createFakeStripe({ timeline })
    stripe.charges.retrieve = async id => ({ ...testCharge, id, livemode: true })
    const payoutCreates = []
    stripe.accounts = {
      retrieve: async () => ({
        charges_enabled: true,
        payouts_enabled: true,
        settings: { payouts: { schedule: { interval: 'manual' } } },
      }),
    }
    stripe.payouts = {
      list: async () => ({ data: [], has_more: false }),
      create: async params => {
        payoutCreates.push(params)
        return { id: 'po_flags_off_runtime', metadata: params.metadata }
      },
    }

    const result = await releaseHeldOrder({
      db, stripe, orderId: testLedger.order_id, actor: 'system', reason: 'persisted held order flags-off regression',
    })

    assert.equal(result.status, 'release_pending')
    assert.deepEqual(result.payoutIds, ['po_flags_off_runtime'])
    assert.equal(payoutCreates.length, 1)
    assert.equal(db.tables.settlement_ledger[0].payout_id, 'po_flags_off_runtime')
    assert.equal(db.tables.orders[0].status, 'release_pending')
  } finally {
    for (const [name, value] of Object.entries({
      MARKETPLACE_HELD_PAYOUTS_ENABLED: priorEnv.marketplace,
      HELD_PAYOUTS_LIVE_PILOT: priorEnv.livePilot,
      HELD_PAYOUTS_PILOT_SELLER_IDS: priorEnv.sellerIds,
      HELD_PAYOUTS_PILOT_MAX_ORDER_EUR: priorEnv.maxOrder,
      STRIPE_SECRET_KEY: priorEnv.stripeKey,
      VERCEL_ENV: priorEnv.vercelEnv,
    })) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('failed Stripe dispute reversal keeps the atomic chargeback lock and blocks release', async () => {
  const timeline = []
  const db = new FakeSupabase({
    settlement_ledger: [structuredClone(testLedger)],
    orders: [{
      id: testLedger.order_id, type: 'service', status: 'paid_held', refund_status: 'none',
      title: 'Test held order',
    }],
    disputes: [],
    settlement_dispute_events: [],
    settlement_dispute_resolutions: [],
    settlement_dispute_snapshots: [],
    settlement_dispute_reversal_attempts: [],
    settlement_audit_log: [],
  }, timeline)

  db.rpcHandlers.set('lock_held_charge_for_dispute', args => {
    const ledger = db.tables.settlement_ledger[0]
    const order = db.tables.orders[0]
    db.tables.settlement_dispute_snapshots.push({
      dispute_id: args.p_dispute_id,
      charge_id: args.p_charge_id,
      ledger_id: ledger.id,
      order_id: order.id,
      snapshot: { ledger: structuredClone(ledger), order: structuredClone(order) },
    })
    ledger.state = 'chargeback'
    ledger.chargeback_reversal_status = args.p_allow_transfer_reversal ? 'pending' : 'not_required'
    order.status = 'chargeback_open'
    return { data: true, error: null }
  })
  db.rpcHandlers.set('claim_held_chargeback_reversal_attempt', args => {
    const ledger = db.tables.settlement_ledger[0]
    db.tables.settlement_dispute_reversal_attempts.push({
      ledger_id: args.p_ledger_id, dispute_id: args.p_dispute_id, attempt_no: 1,
      transfer_id: ledger.transfer_id, state: 'processing', error: null,
    })
    ledger.chargeback_reversal_status = 'processing'
    return {
      data: {
        status: 'claimed', attempt_no: 1,
        idempotency_key: `test-${args.p_ledger_id}-${args.p_dispute_id}`,
        transfer_id: ledger.transfer_id,
      },
      error: null,
    }
  })
  db.rpcHandlers.set('record_held_chargeback_reversal_attempt', args => {
    const ledger = db.tables.settlement_ledger[0]
    const attempt = db.tables.settlement_dispute_reversal_attempts[0]
    attempt.state = args.p_state
    attempt.error = args.p_error
    ledger.chargeback_reversal_status = args.p_state === 'succeeded' ? 'succeeded' : 'retryable'
    ledger.chargeback_reversal_last_error = args.p_error
    return { data: true, error: null }
  })

  const stripe = createFakeStripe({ timeline })
  stripe.transfers.createReversal = async () => {
    timeline.push('stripe:dispute-reversal-failed')
    throw new Error('simulated Stripe transfer reversal failure')
  }
  const dispute = {
    id: 'dp_chargeback_runtime', object: 'dispute', status: 'needs_response',
    charge: testCharge.id, livemode: false, amount: 10_000, currency: 'eur',
    created: 1_797_000_000, reason: 'product_not_received',
  }
  const event = {
    id: 'evt_chargeback_runtime', type: 'charge.dispute.created', livemode: false,
    created: dispute.created, data: { object: dispute },
  }

  await assert.rejects(
    () => handleHeldStripeDisputeEvent(db, stripe, event),
    /simulated Stripe transfer reversal failure/,
  )

  assert.ok(timeline.indexOf('rpc:lock_held_charge_for_dispute') < timeline.indexOf('stripe:dispute-reversal-failed'))
  assert.equal(db.tables.settlement_ledger[0].state, 'chargeback')
  assert.equal(db.tables.settlement_ledger[0].chargeback_reversal_status, 'retryable')
  assert.equal(db.tables.orders[0].status, 'chargeback_open')
  assert.equal(db.tables.settlement_dispute_reversal_attempts[0].state, 'failed')
  assert.match(db.tables.settlement_dispute_reversal_attempts[0].error, /simulated Stripe transfer reversal failure/)

  // First prove the normal chargeback-open state is blocked, then bypass that
  // UI-level status check to ensure the persisted settlement lock is itself
  // non-releasable even if an order status is stale.
  await assert.rejects(
    () => releaseHeldOrder({ db, stripe, orderId: testLedger.order_id, actor: 'admin', reason: 'release must stay blocked' }),
    /disputed order requires|open Stripe chargeback/i,
  )
  db.tables.orders[0].status = 'delivered'
  await assert.rejects(
    () => releaseHeldOrder({ db, stripe, orderId: testLedger.order_id, actor: 'admin', reason: 'stale status regression' }),
    /No held settlement rows are available for release/,
  )
})

test('ambiguous Stripe dispute reversal result stays unresolved and cannot become a restore-safe failure', async () => {
  const db = new FakeSupabase({
    settlement_ledger: [structuredClone(testLedger)],
    orders: [{
      id: testLedger.order_id, type: 'service', status: 'paid_held', refund_status: 'none',
      title: 'Ambiguous reversal test order',
    }],
    settlement_dispute_events: [], settlement_dispute_resolutions: [],
    settlement_dispute_snapshots: [], settlement_dispute_reversal_attempts: [], settlement_audit_log: [],
  })
  db.rpcHandlers.set('lock_held_charge_for_dispute', args => {
    const ledger = db.tables.settlement_ledger[0]
    const order = db.tables.orders[0]
    db.tables.settlement_dispute_snapshots.push({
      dispute_id: args.p_dispute_id, charge_id: args.p_charge_id,
      ledger_id: ledger.id, order_id: order.id,
      snapshot: { ledger: structuredClone(ledger), order: structuredClone(order) },
    })
    ledger.state = 'chargeback'
    ledger.chargeback_reversal_status = 'pending'
    order.status = 'chargeback_open'
    return { data: true, error: null }
  })
  db.rpcHandlers.set('claim_held_chargeback_reversal_attempt', args => {
    const ledger = db.tables.settlement_ledger[0]
    db.tables.settlement_dispute_reversal_attempts.push({
      ledger_id: args.p_ledger_id, dispute_id: args.p_dispute_id, attempt_no: 1,
      transfer_id: ledger.transfer_id, idempotency_key: 'stable-dispute-reversal-key', state: 'processing',
    })
    return { data: {
      status: 'claimed', attempt_no: 1, idempotency_key: 'stable-dispute-reversal-key',
      transfer_id: ledger.transfer_id,
    }, error: null }
  })
  db.rpcHandlers.set('record_held_chargeback_reversal_attempt', args => {
    const ledger = db.tables.settlement_ledger[0]
    const attempt = db.tables.settlement_dispute_reversal_attempts[0]
    attempt.state = args.p_state
    attempt.error = args.p_error
    ledger.chargeback_reversal_status = args.p_state === 'uncertain' ? 'uncertain' : 'retryable'
    ledger.chargeback_reversal_last_error = args.p_error
    return { data: true, error: null }
  })

  const stripe = createFakeStripe()
  stripe.transfers.createReversal = async () => {
    const error = new Error('connection timed out after sending reversal request')
    error.type = 'StripeConnectionError'
    throw error
  }
  const dispute = {
    id: 'dp_ambiguous_runtime', object: 'dispute', status: 'needs_response',
    charge: testCharge.id, livemode: false, amount: 10_000, currency: 'eur',
    created: 1_797_000_100, reason: 'product_not_received',
  }
  const event = {
    id: 'evt_ambiguous_runtime', type: 'charge.dispute.created', livemode: false,
    created: dispute.created, data: { object: dispute },
  }

  await assert.rejects(
    () => handleHeldStripeDisputeEvent(db, stripe, event),
    /connection timed out after sending reversal request/,
  )
  assert.equal(db.tables.settlement_ledger[0].state, 'chargeback')
  assert.equal(db.tables.settlement_ledger[0].chargeback_reversal_status, 'uncertain')
  assert.equal(db.tables.settlement_dispute_reversal_attempts[0].state, 'uncertain')
})

test('new terminal Stripe dispute event is not hidden by an older completed action at the same timestamp', async () => {
  const eventCreatedAt = new Date(1_797_000_200 * 1000).toISOString()
  const oldEventId = 'evt_prevented_same_second'
  const newerEventId = 'evt_z_closed_lost_same_second'
  const db = new FakeSupabase({
    settlement_ledger: [structuredClone(testLedger)],
    orders: [{ id: testLedger.order_id, status: 'paid_held', refund_status: 'none', title: 'Same-second dispute test' }],
    settlement_dispute_events: [{
      stripe_event_id: oldEventId, dispute_id: 'dp_same_second', charge_id: testCharge.id,
      event_type: 'charge.dispute.updated', status: 'prevented', event_created_at: eventCreatedAt,
      created_at: eventCreatedAt,
    }],
    settlement_dispute_resolutions: [{
      closing_event_id: oldEventId, dispute_id: 'dp_same_second', state: 'completed',
      closing_event_created_at: eventCreatedAt,
    }],
    settlement_dispute_snapshots: [],
  })
  db.rpcHandlers.set('lock_held_charge_for_dispute', () => ({ data: false, error: null }))
  const stripe = createFakeStripe()
  const dispute = {
    id: 'dp_same_second', object: 'dispute', status: 'lost', charge: testCharge.id,
    livemode: false, amount: 10_000, currency: 'eur', created: 1_797_000_200,
    reason: 'product_not_received',
  }
  const event = {
    id: newerEventId, type: 'charge.dispute.closed', livemode: false,
    created: dispute.created, data: { object: dispute },
  }

  await handleHeldStripeDisputeEvent(db, stripe, event)

  const lockCall = db.rpcCalls.find(call => call.name === 'lock_held_charge_for_dispute')
  assert.equal(lockCall?.args.p_stripe_event_id, newerEventId)
})

test('partial external-refund recovery does not suppress a later chargeback reversal of the remaining transfer', async () => {
  const externalReversal = {
    id: 'trr_external_partial_runtime', object: 'transfer_reversal',
    transfer: testLedger.transfer_id, amount: 1_000, currency: 'eur',
    metadata: { external_refund_id: 're_external_partial_runtime', settlement_ledger_id: testLedger.id },
  }
  const partiallyRecoveredLedger = {
    ...structuredClone(testLedger),
    amount_cents: 8_500,
    seller_reversed_cents: 1_000,
    transfer_reversal_id: externalReversal.id,
  }
  const db = new FakeSupabase({
    settlement_ledger: [partiallyRecoveredLedger],
    orders: [{
      id: testLedger.order_id, type: 'service', status: 'paid_held', refund_status: 'none',
      title: 'Partial external refund chargeback regression',
    }],
    settlement_dispute_events: [],
    settlement_dispute_resolutions: [],
    settlement_dispute_snapshots: [],
    settlement_dispute_reversal_attempts: [],
    settlement_audit_log: [],
  })
  db.rpcHandlers.set('lock_held_charge_for_dispute', args => {
    const ledger = db.tables.settlement_ledger[0]
    const order = db.tables.orders[0]
    db.tables.settlement_dispute_snapshots.push({
      dispute_id: args.p_dispute_id, charge_id: args.p_charge_id,
      ledger_id: ledger.id, order_id: order.id,
      snapshot: { ledger: structuredClone(ledger), order: structuredClone(order) },
    })
    ledger.state = 'chargeback'
    ledger.chargeback_reversal_status = args.p_allow_transfer_reversal ? 'pending' : 'not_required'
    order.status = 'chargeback_open'
    return { data: true, error: null }
  })
  db.rpcHandlers.set('claim_held_chargeback_reversal_attempt', args => {
    const ledger = db.tables.settlement_ledger[0]
    db.tables.settlement_dispute_reversal_attempts.push({
      ledger_id: args.p_ledger_id, dispute_id: args.p_dispute_id, attempt_no: 1,
      transfer_id: ledger.transfer_id, idempotency_key: `chargeback-${args.p_dispute_id}`,
      state: 'processing',
    })
    ledger.chargeback_reversal_status = 'processing'
    return { data: {
      status: 'claimed', attempt_no: 1, idempotency_key: `chargeback-${args.p_dispute_id}`,
      transfer_id: ledger.transfer_id,
    }, error: null }
  })
  db.rpcHandlers.set('record_held_chargeback_reversal_attempt', args => {
    const ledger = db.tables.settlement_ledger[0]
    const attempt = db.tables.settlement_dispute_reversal_attempts[0]
    attempt.state = args.p_state
    attempt.reversal_id = args.p_reversal_id
    attempt.error = args.p_error
    ledger.chargeback_reversal_status = args.p_state === 'succeeded' ? 'succeeded' : 'retryable'
    return { data: true, error: null }
  })

  const stripe = createFakeStripe({
    reversalPages: [{ data: [externalReversal], has_more: false }],
    transferSnapshot: { id: testLedger.transfer_id, amount: 9_500, amount_reversed: 1_000 },
  })
  const dispute = {
    id: 'dp_after_partial_external_refund', object: 'dispute', status: 'needs_response',
    charge: testCharge.id, livemode: false, amount: 10_000, currency: 'eur',
    created: 1_797_000_300, reason: 'product_not_received',
  }
  const event = {
    id: 'evt_after_partial_external_refund', type: 'charge.dispute.created', livemode: false,
    created: dispute.created, data: { object: dispute },
  }

  await handleHeldStripeDisputeEvent(db, stripe, event)

  assert.equal(stripe._calls.reversalCreates.length, 1)
  assert.equal(stripe._calls.reversalCreates[0].transferId, testLedger.transfer_id)
  assert.equal(stripe._calls.reversalCreates[0].params.amount, 8_500)
  assert.equal(stripe._calls.reversalCreates[0].params.metadata.stripe_dispute_id, dispute.id)
  assert.equal(db.tables.settlement_dispute_reversal_attempts[0].state, 'succeeded')
  assert.equal(db.tables.settlement_dispute_reversal_attempts[0].reversal_id, 'trr_runtime_1')
  assert.equal(db.tables.settlement_ledger[0].chargeback_reversal_status, 'succeeded')
  assert.equal(db.tables.settlement_ledger[0].transfer_reversal_id, externalReversal.id,
    'chargeback evidence must not overwrite the generic partial-refund reversal reference')
})

test('an existing dispute-tagged partial reversal is not accepted as full chargeback recovery', async () => {
  const db = new FakeSupabase({
    settlement_ledger: [{ ...structuredClone(testLedger), amount_cents: 8_500, transfer_reversal_id: 'trr_external_partial_runtime' }],
    orders: [{ id: testLedger.order_id, type: 'service', status: 'paid_held', refund_status: 'none', title: 'Partial dispute reversal' }],
    settlement_dispute_events: [],
    settlement_dispute_resolutions: [],
    settlement_dispute_snapshots: [],
    settlement_dispute_reversal_attempts: [],
    settlement_audit_log: [],
  })
  db.rpcHandlers.set('lock_held_charge_for_dispute', args => {
    const ledger = db.tables.settlement_ledger[0]
    const order = db.tables.orders[0]
    db.tables.settlement_dispute_snapshots.push({
      dispute_id: args.p_dispute_id, charge_id: args.p_charge_id,
      ledger_id: ledger.id, order_id: order.id,
      snapshot: { ledger: structuredClone(ledger), order: structuredClone(order) },
    })
    ledger.state = 'chargeback'
    ledger.chargeback_reversal_status = 'pending'
    order.status = 'chargeback_open'
    return { data: true, error: null }
  })
  db.rpcHandlers.set('claim_held_chargeback_reversal_attempt', args => {
    db.tables.settlement_dispute_reversal_attempts.push({
      ledger_id: args.p_ledger_id, dispute_id: args.p_dispute_id, attempt_no: 1,
      transfer_id: db.tables.settlement_ledger[0].transfer_id,
      idempotency_key: `chargeback-${args.p_dispute_id}`, state: 'processing',
    })
    return { data: {
      status: 'claimed', attempt_no: 1, idempotency_key: `chargeback-${args.p_dispute_id}`,
      transfer_id: db.tables.settlement_ledger[0].transfer_id,
    }, error: null }
  })
  db.rpcHandlers.set('record_held_chargeback_reversal_attempt', args => {
    db.tables.settlement_dispute_reversal_attempts[0].state = args.p_state
    db.tables.settlement_dispute_reversal_attempts[0].error = args.p_error
    db.tables.settlement_ledger[0].chargeback_reversal_status = args.p_state
    return { data: true, error: null }
  })

  const dispute = {
    id: 'dp_partial_existing_reversal', object: 'dispute', status: 'needs_response',
    charge: testCharge.id, livemode: false, amount: 10_000, currency: 'eur',
    created: 1_797_000_400, reason: 'product_not_received',
  }
  const partialReversal = {
    id: 'trr_partial_dispute_runtime', object: 'transfer_reversal',
    transfer: testLedger.transfer_id, amount: 2_000, currency: 'eur',
    metadata: { stripe_dispute_id: dispute.id },
  }
  const stripe = createFakeStripe({ reversalPages: [{ data: [partialReversal], has_more: false }] })
  const event = {
    id: 'evt_partial_existing_reversal', type: 'charge.dispute.created', livemode: false,
    created: dispute.created, data: { object: dispute },
  }

  await assert.rejects(handleHeldStripeDisputeEvent(db, stripe, event), /does not match the saved remaining settlement amount/)

  assert.equal(stripe._calls.reversalCreates.length, 0, 'mismatched existing evidence must not trigger another reversal')
  assert.equal(db.tables.settlement_dispute_reversal_attempts[0].state, 'uncertain',
    'mismatched provider reversal evidence must remain unresolved and block seller restoration')
  assert.equal(db.tables.settlement_ledger[0].chargeback_reversal_status, 'uncertain')
})

const pendingRefund = {
  id: 're_external_pending', object: 'refund', status: 'pending', charge: testCharge.id,
  amount: 10_500, currency: 'eur', created: 1_797_000_000, metadata: {},
}

test('pending external Stripe refund is locked and blocks held-payout preflight', async () => {
  const db = createRefundDb()
  const stripe = createFakeStripe({ refunds: [pendingRefund] })

  await assert.rejects(
    () => preflightHeldRefundsBeforeRelease(db, stripe, [testCharge.id]),
    /Pending external Stripe refund re_external_pending blocks held-payout settlement/,
  )

  const observed = db.timeline.find(name => name === 'rpc:observe_pending_held_external_refund')
  assert.equal(observed, 'rpc:observe_pending_held_external_refund')
  assert.deepEqual(db.tables.settlement_external_refund_status, [{
    refund_id: pendingRefund.id,
    charge_id: testCharge.id,
    order_id: testLedger.order_id,
    amount_cents: pendingRefund.amount,
    currency: 'EUR',
    provider_status: 'pending',
    event_id: null,
    metadata: {
      id: pendingRefund.id, charge: testCharge.id, amount: pendingRefund.amount,
      currency: 'EUR', status: 'pending', created: pendingRefund.created,
      reason: null, flow: null, settlement_refund_id: null,
    },
  }])
  assert.equal(stripe._calls.refundLists.length, 1)
})

test('refund.updated re-fetches Stripe status and quarantines a formerly pending external refund', async () => {
  const succeededRefund = { ...pendingRefund, status: 'succeeded' }
  const db = createRefundDb({
    pendingExternalStatus: { refund_id: succeededRefund.id, order_id: testLedger.order_id, provider_status: 'pending' },
  })
  const stripe = createFakeStripe({ currentRefund: succeededRefund, refunds: [succeededRefund] })
  const event = {
    id: 'evt_refund_updated_runtime', type: 'refund.updated', livemode: false,
    data: { object: { id: succeededRefund.id, object: 'refund', status: 'pending' } },
  }

  await confirmHeldRefundsFromRefundEvent(db, stripe, event)

  assert.deepEqual(stripe._calls.refundLists, [{ charge: testCharge.id, limit: 100 }])
  assert.equal(db.timeline.filter(name => name === 'rpc:complete_pending_held_external_refund').length, 1)
  assert.equal(db.timeline.filter(name => name === 'rpc:claim_unallocated_held_refund_alert').length, 1)
  assert.deepEqual(db.tables.settlement_unallocated_refunds, [{
    refund_id: succeededRefund.id,
    charge_id: testCharge.id,
    order_id: testLedger.order_id,
    amount_cents: succeededRefund.amount,
    currency: 'EUR',
    provider_created_at: new Date(succeededRefund.created * 1000).toISOString(),
    raw_event_id: event.id,
    metadata: {
      id: succeededRefund.id, charge: testCharge.id, amount: succeededRefund.amount,
      currency: 'EUR', status: 'succeeded', created: succeededRefund.created,
      reason: null, flow: null, settlement_refund_id: null,
    },
  }])
  assert.deepEqual(db.rpcCalls.find(call => call.name === 'complete_pending_held_external_refund')?.args, {
    p_refund_id: succeededRefund.id,
    p_charge_id: testCharge.id,
    p_order_id: testLedger.order_id,
    p_amount_cents: succeededRefund.amount,
    p_currency: 'EUR',
    p_provider_created_at: new Date(succeededRefund.created * 1000).toISOString(),
    p_raw_event_id: event.id,
    p_metadata: {
      id: succeededRefund.id, charge: testCharge.id, amount: succeededRefund.amount,
      currency: 'EUR', status: 'succeeded', created: succeededRefund.created,
      reason: null, flow: null, settlement_refund_id: null,
    },
    p_observation_source: 'stripe_webhook',
  })
  assert.equal(db.tables.settlement_external_refund_status[0].provider_status, 'succeeded')
})

test('single-item refund recovers a seller reversal after persistence failure without repeating the reversal', async () => {
  const timeline = []
  const db = createRefundDb()
  db.timeline = timeline
  db.failNextUpdate('settlement_refunds', 'simulated refund-request persistence outage')
  const stripe = createFakeStripe({ timeline })

  await assert.rejects(
    () => refundHeldLedgerRow({
      db, stripe, ledgerId: testLedger.id, amountCents: 10_500,
      actor: 'admin', reason: 'runtime retry regression',
    }),
    /Transfer reversal trr_runtime_1 succeeded but its state could not be saved/,
  )

  assert.ok(timeline.indexOf('rpc:claim_held_single_item_refund') < timeline.indexOf('stripe:reversal-create'))
  assert.equal(stripe._calls.reversalCreates.length, 1)
  assert.equal(stripe._calls.refundCreates.length, 0)
  assert.equal(db.tables.orders[0].refund_status, 'reconciliation_required')
  assert.equal(db.tables.settlement_refunds[0].state, 'pending')

  const existingReversal = stripe._reversals[0]
  stripe.transfers.listReversals = async (transferId, params) => {
    stripe._calls.reversalLists.push({ transferId, params })
    timeline.push(`stripe:reversal-list:${params.starting_after ?? 'first'}`)
    if (!params.starting_after) {
      return {
        data: [{
          id: 'trr_older_unrelated', object: 'transfer_reversal', transfer: transferId,
          amount: 100, currency: 'eur', metadata: { settlement_refund_id: 'another_request' },
        }],
        has_more: true,
      }
    }
    if (params.starting_after === 'trr_older_unrelated') return { data: [existingReversal], has_more: false }
    return { data: [], has_more: false }
  }

  const result = await reconcileHeldRefund({
    db, stripe, refundRequestId: 'refund_request_runtime', actor: 'admin',
  })

  assert.deepEqual(result, { status: 'succeeded', refundId: 're_app_runtime', reversalId: 'trr_runtime_1' })
  assert.equal(stripe._calls.reversalCreates.length, 1, 'retry must reuse the existing Stripe reversal')
  assert.equal(stripe._calls.refundCreates.length, 1)
  assert.ok(stripe._calls.reversalLists.some(call => call.params.starting_after === 'trr_older_unrelated'))
  assert.equal(db.tables.settlement_refunds[0].state, 'succeeded')
  assert.equal(db.tables.orders[0].refund_status, 'refunded')
})

test('single-item refund fails closed when reversal history has an empty continuation page', async () => {
  const db = createRefundDb()
  const stripe = createFakeStripe({ reversalPages: [{ data: [], has_more: true }] })

  await assert.rejects(
    () => refundHeldLedgerRow({
      db, stripe, ledgerId: testLedger.id, amountCents: 10_500,
      actor: 'admin', reason: 'empty reversal history page regression',
    }),
    /Could not verify complete seller transfer-reversal history/,
  )

  assert.equal(stripe._calls.reversalLists.length, 1)
  assert.equal(stripe._calls.reversalCreates.length, 0)
  assert.equal(stripe._calls.refundCreates.length, 0)
  assert.equal(db.tables.settlement_refunds[0].state, 'pending')
  assert.equal(db.tables.orders[0].refund_status, 'reconciliation_required')
})

test('external-refund allocation reads every reversal page before recovering the remaining seller balance', async () => {
  const refundId = 're_external_allocation_runtime'
  const priorReversal = {
    id: 'trr_external_prior_page', object: 'transfer_reversal', transfer: testLedger.transfer_id,
    amount: 1_000, currency: 'eur', metadata: { settlement_refund_id: 'another_refund' },
  }
  const succeededRefund = {
    id: refundId, object: 'refund', status: 'succeeded', charge: testCharge.id,
    amount: 10_500, currency: 'eur', created: 1_797_000_000, metadata: {},
  }
  const db = createRefundDb()
  db.tables.settlement_unallocated_refunds.push({
    refund_id: refundId, order_id: testLedger.order_id, charge_id: testCharge.id,
    amount_cents: 10_500, currency: 'EUR',
  })
  db.tables.settlement_unallocated_refund_resolutions.push({
    refund_id: refundId, order_id: testLedger.order_id, action: 'recover_seller',
    actor: 'admin', reason: 'recover allocated dashboard refund', state: 'processing',
    allocation_plan: [{
      ledger_id: testLedger.id, amount_cents: 10_500,
      expected_seller_reversal_cents: 8_500, seller_reversed_before_cents: 1_000,
    }],
  })
  db.tables.settlement_ledger[0].seller_reversed_cents = 1_000
  const completedAllocations = []
  db.rpcHandlers.set('claim_unallocated_held_refund_allocation', () => ({ data: 'claimed', error: null }))
  db.rpcHandlers.set('complete_unallocated_held_refund_allocation', args => {
    completedAllocations.push(args)
    return { data: { status: 'completed' }, error: null }
  })
  const stripe = createFakeStripe({
    currentRefund: succeededRefund,
    reversalPages: [
      { data: [priorReversal], has_more: true },
      { data: [], has_more: false },
    ],
    transferSnapshot: { id: testLedger.transfer_id, amount: 9_500, amount_reversed: 1_000 },
  })

  const result = await allocateUnallocatedHeldRefund({
    db, stripe, refundId, orderId: testLedger.order_id, action: 'recover_seller',
    actor: 'admin', reason: 'recover allocated dashboard refund',
    allocations: [{ ledger_id: testLedger.id, amount_cents: 10_500 }],
  })

  assert.equal(result.status, 'completed')
  assert.equal(stripe._calls.reversalLists.length, 2)
  assert.equal(stripe._calls.reversalLists[1].params.starting_after, priorReversal.id)
  assert.equal(stripe._calls.reversalCreates.length, 1)
  assert.equal(stripe._calls.reversalCreates[0].params.amount, 8_500)
  assert.equal(stripe._calls.reversalCreates[0].options.idempotencyKey, `ext-refund-${refundId}-${testLedger.id}`)
  assert.equal(completedAllocations.length, 1)
  assert.equal(completedAllocations[0].p_results[0].actual_seller_reversal_cents, 8_500)
})

test('external-refund allocation fails closed when reversal history has an empty continuation page', async () => {
  const refundId = 're_external_empty_page_runtime'
  const succeededRefund = {
    id: refundId, object: 'refund', status: 'succeeded', charge: testCharge.id,
    amount: 10_500, currency: 'eur', created: 1_797_000_000, metadata: {},
  }
  const db = createRefundDb()
  db.tables.settlement_unallocated_refunds.push({
    refund_id: refundId, order_id: testLedger.order_id, charge_id: testCharge.id,
    amount_cents: succeededRefund.amount, currency: 'EUR',
  })
  db.tables.settlement_unallocated_refund_resolutions.push({
    refund_id: refundId, order_id: testLedger.order_id, action: 'recover_seller',
    actor: 'admin', reason: 'empty reversal history page regression', state: 'processing',
    allocation_plan: [{
      ledger_id: testLedger.id, amount_cents: succeededRefund.amount,
      expected_seller_reversal_cents: 8_500, seller_reversed_before_cents: 1_000,
    }],
  })
  db.tables.settlement_ledger[0].seller_reversed_cents = 1_000
  db.rpcHandlers.set('claim_unallocated_held_refund_allocation', () => ({ data: 'claimed', error: null }))
  db.rpcHandlers.set('fail_unallocated_held_refund_allocation', () => ({ data: true, error: null }))
  const stripe = createFakeStripe({
    currentRefund: succeededRefund,
    reversalPages: [{ data: [], has_more: true }],
    transferSnapshot: { id: testLedger.transfer_id, amount: 9_500, amount_reversed: 1_000 },
  })

  await assert.rejects(
    () => allocateUnallocatedHeldRefund({
      db, stripe, refundId, orderId: testLedger.order_id, action: 'recover_seller',
      actor: 'admin', reason: 'empty reversal history page regression',
      allocations: [{ ledger_id: testLedger.id, amount_cents: succeededRefund.amount }],
    }),
    /Could not paginate transfer reversals for tr_held_runtime/,
  )

  assert.equal(stripe._calls.reversalLists.length, 1)
  assert.equal(stripe._calls.reversalCreates.length, 0)
  assert.ok(db.rpcCalls.some(call => call.name === 'fail_unallocated_held_refund_allocation'))
})
