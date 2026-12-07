import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const routeSuffix = '/app/api/webhooks/stripe/connect/route.ts'
const routeStubs = new Map([
  ['next/server', 'scripts/held-payout-connect-next-server-stub.mjs'],
  ['stripe', 'scripts/held-payout-connect-stripe-stub.mjs'],
  ['@/lib/supabase/admin', 'scripts/held-payout-connect-admin-stub.mjs'],
  ['@/lib/settlement/stripe-events', 'scripts/held-payout-connect-stripe-events-stub.mjs'],
  ['@/lib/settlement/held-payout', 'scripts/held-payout-connect-held-payout-stub.mjs'],
  ['@/lib/stripe/account-updated', 'scripts/held-payout-connect-account-updated-stub.mjs'],
])

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith(routeSuffix) && routeStubs.has(specifier)) {
      const stubPath = resolve(projectRoot, routeStubs.get(specifier))
      return { url: pathToFileURL(stubPath).href, shortCircuit: true }
    }
    if (!specifier.startsWith('@/')) return nextResolve(specifier, context)

    const base = resolve(projectRoot, specifier.slice(2))
    const target = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, resolve(base, 'index.ts')]
      .find(candidate => existsSync(candidate))
    if (!target) throw new Error(`Could not resolve application alias ${specifier}`)
    return { url: pathToFileURL(target).href, shortCircuit: true }
  },
})

process.env.STRIPE_SECRET_KEY = 'sk_test_connect_webhook_runtime'
process.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect_runtime_test'

const { POST } = await import('../app/api/webhooks/stripe/connect/route.ts')

class FakeDb {
  constructor() {
    this.calls = []
    this.ledger = {
      id: 'ledger_connect_runtime', order_id: 'order_connect_runtime',
      charge_id: 'ch_connect_runtime', transfer_id: 'tr_connect_runtime',
      stripe_account_id: 'acct_connect_runtime', state: 'held',
      transfer_reversal_id: null, original_amount_cents: 9_500, amount_cents: 9_500,
    }
    this.evidence = new Map()
    this.resolutions = new Map()
    this.disputeSnapshots = []
    this.disputeEvents = []
    this.refunds = []
    this.orders = []
  }

  from(table) {
    const query = { table, operation: 'select', values: null, filters: [] }
    const builder = {
      select: () => builder,
      update: values => { query.operation = 'update'; query.values = values; return builder },
      eq: (column, value) => { query.filters.push([column, value]); return builder },
      limit: () => builder,
      maybeSingle: async () => {
        const row = this.rowsFor(table).find(item => query.filters.every(([column, value]) => item[column] === value))
        return { data: row ?? null, error: null }
      },
      then: (resolveResult, rejectResult) => Promise.resolve({
        data: this.rowsFor(table).filter(item => query.filters.every(([column, value]) => item[column] === value)),
        error: null,
      }).then(resolveResult, rejectResult),
    }

    const originalMaybeSingle = builder.maybeSingle
    builder.maybeSingle = async () => {
      if (query.operation === 'update') {
        const row = this.rowsFor(table).find(item => query.filters.every(([column, value]) => item[column] === value))
        if (!row) return { data: null, error: null }
        Object.assign(row, query.values)
        this.calls.push({ table, operation: 'update', values: query.values })
        return { data: row, error: null }
      }
      return originalMaybeSingle()
    }
    return builder
  }

  rowsFor(table) {
    if (table === 'settlement_ledger') return [this.ledger]
    if (table === 'settlement_dispute_snapshots') return this.disputeSnapshots
    if (table === 'settlement_dispute_events') return this.disputeEvents
    if (table === 'settlement_unallocated_refunds') return [...this.evidence.values()]
    if (table === 'settlement_unallocated_refund_resolutions') return [...this.resolutions.values()]
    if (table === 'settlement_refunds') return this.refunds
    if (table === 'orders') return this.orders
    return []
  }

  async rpc(name, args) {
    this.calls.push({ operation: 'rpc', name, args })
    return { data: true, error: null }
  }
}

function connectRefundReversal(id) {
  return {
    id, object: 'transfer_reversal', transfer: 'tr_connect_runtime',
    amount: 9_500, currency: 'eur', metadata: {
      external_refund_id: `re_external_${id}`,
      settlement_ledger_id: 'ledger_connect_runtime',
    },
  }
}

function connectDisputeReversal(id, amount = 9_500) {
  return {
    id, object: 'transfer_reversal', transfer: 'tr_connect_runtime',
    amount, currency: 'eur', metadata: { stripe_dispute_id: 'dp_connect_runtime' },
  }
}

function makeEvent(eventId) {
  return {
    id: eventId, object: 'event', type: 'transfer.reversed', livemode: false,
    account: 'acct_connect_runtime',
    data: { object: { id: 'tr_connect_runtime', object: 'transfer', destination: 'acct_connect_runtime' } },
  }
}

async function postEvent(event) {
  const request = {
    text: async () => JSON.stringify(event),
    headers: new Headers({ 'stripe-signature': 'test-signature' }),
  }
  return POST(request)
}

test('Connect transfer.reversed pages history, classifies external refunds, and ignores event replay', async () => {
  const reversals = [connectRefundReversal('trr_connect_page_one'), connectRefundReversal('trr_connect_page_two')]
  const db = new FakeDb()
  for (const reversal of reversals) {
    const refundId = reversal.metadata.external_refund_id
    db.evidence.set(refundId, {
      refund_id: refundId, order_id: db.ledger.order_id, charge_id: db.ledger.charge_id,
    })
    db.resolutions.set(refundId, {
      refund_id: refundId, order_id: db.ledger.order_id, state: 'completed',
      result: [{ ledger_id: db.ledger.id, reversal_id: reversal.id, actual_seller_reversal_cents: reversal.amount }],
    })
  }
  globalThis.__heldPayoutConnectTestState = {
    db,
    claimed: new Set(),
    calls: { claim: [], complete: [], reversalLists: [] },
    reversalPages: [
      { data: [reversals[0]], has_more: true },
      { data: [reversals[1]], has_more: false },
    ],
  }

  const event = makeEvent('evt_connect_reversal_runtime')
  const firstResponse = await postEvent(event)
  assert.equal(firstResponse.status, 200)
  assert.deepEqual(await firstResponse.json(), { received: true })
  assert.equal(globalThis.__heldPayoutConnectTestState.calls.reversalLists.length, 2)
  assert.equal(globalThis.__heldPayoutConnectTestState.calls.reversalLists[1].params.starting_after, reversals[0].id)
  assert.equal(globalThis.__heldPayoutConnectTestState.calls.complete.length, 1)
  assert.deepEqual(db.calls, [], 'an already allocated external refund reversal must not mutate chargeback state')

  const replayResponse = await postEvent(event)
  assert.equal(replayResponse.status, 200)
  assert.deepEqual(await replayResponse.json(), { received: true, duplicate: true })
  assert.equal(globalThis.__heldPayoutConnectTestState.calls.reversalLists.length, 2)
  assert.equal(globalThis.__heldPayoutConnectTestState.calls.complete.length, 1)
})

test('Connect reversal pagination fails closed when Stripe says more but returns an empty page', async () => {
  globalThis.__heldPayoutConnectTestState = {
    db: new FakeDb(), claimed: new Set(),
    calls: { claim: [], complete: [], reversalLists: [] },
    reversalPages: [{ data: [], has_more: true }],
  }

  const response = await postEvent(makeEvent('evt_connect_empty_page_runtime'))
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { error: 'Connect webhook handler failed' })
  assert.equal(globalThis.__heldPayoutConnectTestState.calls.complete.length, 0)
})

test('Connect dispute reversal records the order and ledger lock through one validated RPC', async () => {
  const db = new FakeDb()
  db.disputeSnapshots.push({
    dispute_id: 'dp_connect_runtime', ledger_id: db.ledger.id, charge_id: db.ledger.charge_id,
  })
  db.disputeEvents.push({
    stripe_event_id: 'evt_dispute_connect_runtime', dispute_id: 'dp_connect_runtime', charge_id: db.ledger.charge_id,
  })
  const reversal = connectDisputeReversal('trr_dispute_connect_runtime')
  globalThis.__heldPayoutConnectTestState = {
    db, claimed: new Set(),
    calls: { claim: [], complete: [], reversalLists: [] },
    reversalPages: [{ data: [reversal], has_more: false }],
  }

  const response = await postEvent(makeEvent('evt_connect_dispute_reversal_runtime'))
  assert.equal(response.status, 200)
  assert.deepEqual(db.calls, [{
    operation: 'rpc', name: 'record_held_connect_chargeback_reversal', args: {
      p_ledger_id: db.ledger.id,
      p_stripe_account_id: 'acct_connect_runtime',
      p_transfer_id: 'tr_connect_runtime',
      p_reversal_id: reversal.id,
      p_dispute_id: 'dp_connect_runtime',
      p_reversal_amount: 9_500,
    },
  }])
})

test('Connect dispute reversal refuses an amount that does not match the persisted remaining settlement', async () => {
  const db = new FakeDb()
  db.disputeSnapshots.push({
    dispute_id: 'dp_connect_runtime', ledger_id: db.ledger.id, charge_id: db.ledger.charge_id,
  })
  db.disputeEvents.push({
    stripe_event_id: 'evt_dispute_connect_runtime', dispute_id: 'dp_connect_runtime', charge_id: db.ledger.charge_id,
  })
  globalThis.__heldPayoutConnectTestState = {
    db, claimed: new Set(),
    calls: { claim: [], complete: [], reversalLists: [] },
    reversalPages: [{ data: [connectDisputeReversal('trr_dispute_wrong_amount', 9_499)], has_more: false }],
  }

  const response = await postEvent(makeEvent('evt_connect_dispute_wrong_amount_runtime'))
  assert.equal(response.status, 500)
  assert.deepEqual(db.calls, [])
  assert.equal(globalThis.__heldPayoutConnectTestState.calls.complete.length, 0)
})

test('Connect records a chargeback reversal after a partial external-refund reversal without reusing its generic ID', async () => {
  const db = new FakeDb()
  db.ledger.amount_cents = 8_500
  db.ledger.transfer_reversal_id = 'trr_external_partial_connect'
  db.disputeSnapshots.push({
    dispute_id: 'dp_connect_runtime', ledger_id: db.ledger.id, charge_id: db.ledger.charge_id,
  })
  db.disputeEvents.push({
    stripe_event_id: 'evt_dispute_connect_runtime', dispute_id: 'dp_connect_runtime', charge_id: db.ledger.charge_id,
  })
  const reversal = connectDisputeReversal('trr_dispute_after_external_partial', 8_500)
  globalThis.__heldPayoutConnectTestState = {
    db, claimed: new Set(),
    calls: { claim: [], complete: [], reversalLists: [] },
    reversalPages: [{ data: [reversal], has_more: false }],
  }

  const response = await postEvent(makeEvent('evt_connect_after_external_partial_runtime'))
  assert.equal(response.status, 200)
  assert.deepEqual(db.calls, [{
    operation: 'rpc', name: 'record_held_connect_chargeback_reversal', args: {
      p_ledger_id: db.ledger.id,
      p_stripe_account_id: 'acct_connect_runtime',
      p_transfer_id: 'tr_connect_runtime',
      p_reversal_id: reversal.id,
      p_dispute_id: 'dp_connect_runtime',
      p_reversal_amount: 8_500,
    },
  }])
  assert.equal(db.ledger.transfer_reversal_id, 'trr_external_partial_connect')
})
