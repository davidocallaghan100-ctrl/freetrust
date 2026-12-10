import assert from 'node:assert/strict'
import test from 'node:test'
import { expectedExistingSubscriptionOwnerContext } from '../lib/monetization/subscriptionOwnerContext.ts'
import {
  assertStripeEventLivemode,
  chargePaymentLookupKeys,
  checkoutSessionRetryDecision,
  closedDisputeOutcome,
  invoicePaymentLinkFields,
  invoicePaidEventAction,
  invoiceSubscriptionPaymentState,
  isMonetizationInvoiceEventType,
  isSubscriptionLifecycleEventType,
  latestChargeIdFromPaymentIntent,
  refundedChargeOutcome,
  shouldApplyStripeEventState,
} from '../lib/monetization/stripeEventState.ts'

const paymentStatePriority = {
  paid: 0,
  unpaid: 1,
  past_due: 2,
  requires_action: 3,
  refunded: 4,
  disputed: 5,
  revoked: 6,
}

const invoiceStatusPriority = {
  paid: 0,
  failed: 1,
  refunded: 2,
  disputed: 3,
  uncollectible: 4,
}

test('existing subscription ownership falls back safely when checkout-intent metadata is absent', () => {
  const metadataOwner = { ownerType: 'personal', ownerId: '123e4567-e89b-42d3-a456-426614174000' }
  const context = expectedExistingSubscriptionOwnerContext(metadataOwner, 'cus_freetrust_existing', null)

  assert.deepEqual(context, {
    expectedOwner: metadataOwner,
    expectedCustomerId: 'cus_freetrust_existing',
  })
})

test('existing subscription ownership prefers a present checkout intent for validation', () => {
  const metadataOwner = { ownerType: 'business', ownerId: '123e4567-e89b-42d3-a456-426614174001' }
  const intent = {
    owner: { ownerType: 'business', ownerId: metadataOwner.ownerId },
    customerId: 'cus_freetrust_intent',
  }

  assert.deepEqual(expectedExistingSubscriptionOwnerContext(metadataOwner, 'cus_freetrust_current', intent), {
    expectedOwner: intent.owner,
    expectedCustomerId: 'cus_freetrust_intent',
  })
})

test('invoice payment linking persists the PaymentIntent latest charge and supports dispute lookup by PaymentIntent', () => {
  const paymentIntent = { id: 'pi_freetrust_1', latest_charge: { id: 'ch_freetrust_1' } }
  const chargeId = latestChargeIdFromPaymentIntent(paymentIntent)

  assert.equal(chargeId, 'ch_freetrust_1')
  assert.deepEqual(invoicePaymentLinkFields(paymentIntent.id, chargeId), {
    stripe_payment_intent_id: 'pi_freetrust_1',
    stripe_charge_id: 'ch_freetrust_1',
  })
  assert.deepEqual(chargePaymentLookupKeys({
    id: 'ch_freetrust_1',
    payment_intent: { id: 'pi_freetrust_1' },
  }), {
    chargeId: 'ch_freetrust_1',
    paymentIntentId: 'pi_freetrust_1',
  })
  assert.equal(latestChargeIdFromPaymentIntent({ latest_charge: 'ch_freetrust_2' }), 'ch_freetrust_2')
  assert.deepEqual(invoicePaymentLinkFields(null, null), {})
  assert.equal(latestChargeIdFromPaymentIntent({ latest_charge: null }), null)
})

test('verified invoice outcomes map to subscription payment states without granting access on failures', () => {
  assert.equal(invoiceSubscriptionPaymentState('paid', 'succeeded'), 'paid')
  assert.equal(invoiceSubscriptionPaymentState('failed', 'requires_action'), 'requires_action')
  assert.equal(invoiceSubscriptionPaymentState('failed', 'requires_payment_method'), 'past_due')
  assert.equal(invoiceSubscriptionPaymentState('failed', null), 'past_due')
  assert.equal(invoiceSubscriptionPaymentState('uncollectible', 'succeeded'), 'revoked')
})

test('refund and dispute outcomes fail closed; only a won dispute without refunds restores paid state', () => {
  assert.deepEqual(refundedChargeOutcome(), { status: 'refunded', paymentState: 'refunded' })
  assert.deepEqual(closedDisputeOutcome('won', 0), { status: 'paid', paymentState: 'paid' })
  assert.deepEqual(closedDisputeOutcome('won', 1), { status: 'refunded', paymentState: 'refunded' })
  assert.deepEqual(closedDisputeOutcome('lost', 0), { status: 'uncollectible', paymentState: 'revoked' })
  assert.deepEqual(closedDisputeOutcome('warning_closed', 0), { status: 'uncollectible', paymentState: 'revoked' })
})

test('out-of-order and same-second Stripe events cannot overwrite a more restrictive payment state', () => {
  assert.equal(shouldApplyStripeEventState(101, 100, 'paid', 'disputed', paymentStatePriority), false)
  assert.equal(shouldApplyStripeEventState(101, 101, 'disputed', 'paid', paymentStatePriority), false)
  assert.equal(shouldApplyStripeEventState(101, 101, 'paid', 'disputed', paymentStatePriority), true)
  assert.equal(shouldApplyStripeEventState(101, 102, 'refunded', 'paid', paymentStatePriority), true)
  assert.equal(shouldApplyStripeEventState(101, 101, 'disputed', 'paid', invoiceStatusPriority), false)
})

test('event and stored Stripe objects must agree on livemode', () => {
  assert.doesNotThrow(() => assertStripeEventLivemode({ livemode: true }, true, 'test object'))
  assert.throws(() => assertStripeEventLivemode({ livemode: false }, true, 'test object'), /livemode does not match/)
  assert.throws(() => assertStripeEventLivemode({}, false, 'test object'), /livemode does not match/)
})

test('paused and resumed subscription lifecycle events are recognized for synchronization', () => {
  assert.equal(isSubscriptionLifecycleEventType('customer.subscription.paused'), true)
  assert.equal(isSubscriptionLifecycleEventType('customer.subscription.resumed'), true)
  assert.equal(isSubscriptionLifecycleEventType('customer.subscription.updated'), true)
  assert.equal(isSubscriptionLifecycleEventType('customer.updated'), false)
})

test('invoice.paid is the only authoritative successful-invoice event', () => {
  assert.equal(isMonetizationInvoiceEventType('invoice.paid'), true)
  assert.equal(isMonetizationInvoiceEventType('invoice.payment_succeeded'), true)
  assert.equal(invoicePaidEventAction('invoice.paid'), 'apply_paid')
  assert.equal(invoicePaidEventAction('invoice.payment_succeeded'), 'acknowledge_only')
})

test('a completed Checkout session remains retry-blocking until webhook reconciliation', () => {
  assert.deepEqual(checkoutSessionRetryDecision({ status: 'complete', url: null }), { kind: 'pending' })
  assert.deepEqual(checkoutSessionRetryDecision({ status: 'open', url: 'https://checkout.stripe.test/session' }), {
    kind: 'reuse',
    url: 'https://checkout.stripe.test/session',
  })
  assert.deepEqual(checkoutSessionRetryDecision({ status: 'open', url: null }), { kind: 'pending' })
  assert.deepEqual(checkoutSessionRetryDecision({ status: 'expired' }), { kind: 'expired' })
  assert.deepEqual(checkoutSessionRetryDecision({ status: 'unknown' }), { kind: 'pending' })
})
