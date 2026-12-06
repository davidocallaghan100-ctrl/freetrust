import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const routeSuffix = '/app/api/webhooks/stripe/route.ts'
const stubs = new Map([
  ['stripe', 'scripts/held-payout-stripe-webhook-stripe-stub.mjs'],
  ['next/server', 'scripts/held-payout-connect-next-server-stub.mjs'],
])
const sharedStub = pathToFileURL(resolve(projectRoot, 'scripts/held-payout-stripe-webhook-stubs.mjs')).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith(routeSuffix)) {
      if (stubs.has(specifier)) {
        return { url: pathToFileURL(resolve(projectRoot, stubs.get(specifier))).href, shortCircuit: true }
      }
      if (specifier.startsWith('@/')) return { url: sharedStub, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

process.env.STRIPE_SECRET_KEY = 'sk_test_stripe_webhook_runtime'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_stripe_webhook_runtime'

const { POST } = await import('../app/api/webhooks/stripe/route.ts')

async function postEvent(event) {
  return POST({
    text: async () => JSON.stringify(event),
    headers: new Headers({ 'stripe-signature': 'runtime-test-signature' }),
  })
}

test('main Stripe webhook dispatches charge.refunded and refund.updated to their reconciliation handlers', async () => {
  globalThis.__heldPayoutStripeWebhookTestState = {
    db: {},
    calls: { claimed: [], completed: [], identityLookups: [], chargeRefunds: [], refundUpdates: [] },
  }

  const chargeEvent = {
    id: 'evt_charge_refunded_runtime', type: 'charge.refunded', livemode: false,
    data: { object: { id: 'ch_runtime', object: 'charge', livemode: false } },
  }
  const refundEvent = {
    id: 'evt_refund_updated_dispatch_runtime', type: 'refund.updated', livemode: false,
    data: { object: { id: 're_runtime', object: 'refund', charge: 'ch_runtime', status: 'pending' } },
  }

  const chargeResponse = await postEvent(chargeEvent)
  const refundResponse = await postEvent(refundEvent)
  assert.equal(chargeResponse.status, 200)
  assert.equal(refundResponse.status, 200)
  assert.deepEqual(globalThis.__heldPayoutStripeWebhookTestState.calls.chargeRefunds, [chargeEvent.id])
  assert.deepEqual(globalThis.__heldPayoutStripeWebhookTestState.calls.refundUpdates, [refundEvent.id])
  assert.deepEqual(globalThis.__heldPayoutStripeWebhookTestState.calls.identityLookups, ['ch_runtime', 'ch_runtime'])
  assert.deepEqual(globalThis.__heldPayoutStripeWebhookTestState.calls.claimed, [chargeEvent.id, refundEvent.id])
  assert.deepEqual(globalThis.__heldPayoutStripeWebhookTestState.calls.completed, [
    { eventId: chargeEvent.id, status: 'processed' },
    { eventId: refundEvent.id, status: 'processed' },
  ])
})
