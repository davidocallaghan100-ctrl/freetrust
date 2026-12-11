import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { resolveSettlementAlertRecipient } from '../lib/resend.ts'
import { buildCustomOrderTermsSnapshot, customOrderAmountCents, customOrderTermsMatch } from '../lib/orders/custom-order-acceptance.ts'
import { selectAppDisputeForSettlementLine } from '../lib/settlement/admin-dispute-scope.ts'
import { assertFullHeldRefundAmountCents, buildDisputeRestoreIdempotencyKey, buildExternalRefundReversalIdempotencyKey, buildHeldTransferIdempotencyKey, calculateDisputeReversalCents, calculateExternalRefundRecovery, calculateFullLineRefundAmountCents, calculateRefundAllocation, compareStripeDisputeEvents, computeMarketplaceFeeCents, computeReviewDeadline, createThenRecheckPayout, isHeldPayoutAppDisputeOutcomeAllowed, isHeldPayoutExtensionEventAllowed, isHeldPayoutExtensionProcessingContextAllowed, isHeldPayoutPolicyEventAllowed, isHeldPayoutProcessingEnvironmentSupported, isHeldPayoutProcessingIdentityAllowed, isStripeDisputeAdminActionableEvent, normalizeExternalRefundAllocations, parseHeldPayoutPilotMaxOrderCents, parseHeldPayoutPilotSellerIds, resolveHeldPayoutEligibility, resolveHeldPayoutExtensionEligibility, stripeDisputeAdminAction, stripeDisputeEventPriority, stripeTestModeReady } from '../lib/settlement/policy.ts'

const readSource = relativePath => readFileSync(new URL(relativePath, import.meta.url), 'utf8')
const externalRefundSource = readSource('../lib/settlement/external-refunds.ts')
const heldPayoutSource = readSource('../lib/settlement/held-payout.ts')
const stripeDisputeSource = readSource('../lib/settlement/stripe-disputes.ts')
const externalRefundMigration = readSource('../supabase/migrations/20261201122000_external_refund_reconciliation.sql')
const stripeWebhookSource = readSource('../app/api/webhooks/stripe/route.ts')
const connectWebhookSource = readSource('../app/api/webhooks/stripe/connect/route.ts')
const serviceCheckoutSource = readSource('../app/api/checkout/service/route.ts')
const basketCheckoutSource = readSource('../app/api/checkout/create-payment-intent/route.ts')
const settlementCronSource = readSource('../app/api/cron/marketplace-settlements/route.ts')
const customOrderAcceptSource = readSource('../app/api/orders/[id]/accept/route.ts')
const orderItemRouteSource = readSource('../app/api/order-items/[id]/route.ts')
const adminSettlementRouteSource = readSource('../app/api/admin/settlements/route.ts')
const adminSettlementPageSource = readSource('../app/admin/settlements/page.tsx')
const disputeResolveRouteSource = readSource('../app/api/disputes/[id]/resolve/route.ts')
const parentDisputeRouteSource = readSource('../app/api/disputes/route.ts')
const customOrderAcceptanceMigration = readSource('../supabase/migrations/20261204190000_held_payout_extensions.sql')

test('settlement alert recipient is trimmed and rejects missing or malformed configuration', () => {
  assert.equal(resolveSettlementAlertRecipient(' Hello@freetrust.co '), 'Hello@freetrust.co')
  for (const value of [undefined, '', 'not-an-email', 'missing@', 'a@b.c\nCc: attacker@example.com', 'a@example.com,b@example.com']) {
    assert.throws(() => resolveSettlementAlertRecipient(value), /FREETRUST_SETTLEMENT_ALERT_EMAIL/)
  }
})

test('held transfer idempotency key uses the required stable line and charge identity', () => {
  assert.equal(buildHeldTransferIdempotencyKey('line-123', 'ch_456'), 'order-line-line-123-ch_456')
  assert.throws(() => buildHeldTransferIdempotencyKey('', 'ch_456'), /requires a line and charge id/)
})

test('dispute seller restoration uses a stable dispute-scoped idempotency key', () => {
  assert.equal(buildDisputeRestoreIdempotencyKey('ledger-123', 'dp_456'), 'held-dispute-restore-ledger-123-dp_456')
  assert.throws(() => buildDisputeRestoreIdempotencyKey('', 'dp_456'), /requires a ledger and dispute id/)
})

test('external refund reversal idempotency is unique to the refund and settlement line', () => {
  assert.equal(buildExternalRefundReversalIdempotencyKey('re_456', 'ledger-123'), 'ext-refund-re_456-ledger-123')
  assert.throws(() => buildExternalRefundReversalIdempotencyKey('', 'ledger-123'), /requires a refund and ledger id/)
})

test('external refund allocations must use unique positive lines and exactly match the provider total', () => {
  const plan = normalizeExternalRefundAllocations([
    { ledger_id: 'line-a', amount_cents: 400 },
    { ledger_id: 'line-b', amount_cents: 600 },
  ], 1_000)
  assert.deepEqual(plan, [
    { ledger_id: 'line-a', amount_cents: 400 },
    { ledger_id: 'line-b', amount_cents: 600 },
  ])
  assert.throws(() => normalizeExternalRefundAllocations([{ ledger_id: 'line-a', amount_cents: 999 }], 1_000), /exactly match/)
  assert.throws(() => normalizeExternalRefundAllocations([
    { ledger_id: 'line-a', amount_cents: 500 },
    { ledger_id: 'line-a', amount_cents: 500 },
  ], 1_000), /allocated only once/)
  assert.throws(() => normalizeExternalRefundAllocations([{ ledger_id: 'line-a', amount_cents: 0 }]), /positive whole-cent/)
})

test('external refund recovery records partial seller shortfall and platform loss', () => {
  assert.deepEqual(calculateExternalRefundRecovery({
    action: 'recover_seller', refundCents: 10_000,
    expectedSellerReversalCents: 9_500, actualSellerReversalCents: 6_000,
  }), { sellerReversalShortfallCents: 3_500, platformLossCents: 4_000 })
  assert.deepEqual(calculateExternalRefundRecovery({
    action: 'recover_seller', refundCents: 10_000,
    expectedSellerReversalCents: 9_500, actualSellerReversalCents: 9_500,
  }), { sellerReversalShortfallCents: 0, platformLossCents: 500 })
  assert.deepEqual(calculateExternalRefundRecovery({
    action: 'absorb_platform_loss', refundCents: 10_000,
    expectedSellerReversalCents: 9_500, actualSellerReversalCents: 0,
  }), { sellerReversalShortfallCents: 0, platformLossCents: 10_000 })
  assert.throws(() => calculateExternalRefundRecovery({
    action: 'absorb_platform_loss', refundCents: 10_000,
    expectedSellerReversalCents: 9_500, actualSellerReversalCents: 1,
  }), /amounts are invalid/)
})

test('release rechecks Stripe refunds and the database gate before creating a bank payout', () => {
  const releaseStart = heldPayoutSource.indexOf('export async function releaseHeldOrder')
  const releaseEnd = heldPayoutSource.indexOf('export async function refundHeldLedgerRow', releaseStart)
  const releaseSource = heldPayoutSource.slice(releaseStart, releaseEnd)
  const preflightIndex = releaseSource.indexOf('preflightHeldRefundsBeforeRelease')
  const databaseGateIndex = releaseSource.indexOf("rpc('assert_held_order_release_allowed'")
  const payoutCreateIndex = releaseSource.indexOf('input.stripe.payouts.create')

  assert.ok(releaseStart >= 0 && releaseEnd > releaseStart)
  assert.ok(preflightIndex >= 0 && preflightIndex < databaseGateIndex)
  assert.ok(databaseGateIndex < payoutCreateIndex)
  assert.match(releaseSource, /createThenRecheckPayout\(/)
  assert.match(releaseSource, /recheckRefunds:\s*recheckRefundsAndGate/)
})

test('refund appearing between preflight and payout is quarantined by the post-payout recheck', async () => {
  const providerRefunds = []
  const settlementRefundIds = new Set()
  const quarantined = []
  const alerts = []
  const calls = []
  let orderRefundStatus = 'none'
  let payoutCreated = false

  const preflight = async () => {
    calls.push('preflight')
    for (const refund of providerRefunds) {
      if (refund.status === 'succeeded' && !settlementRefundIds.has(refund.id) && !quarantined.includes(refund.id)) {
        quarantined.push(refund.id)
        orderRefundStatus = 'reconciliation_required'
        alerts.push(refund.id)
      }
    }
    if (orderRefundStatus === 'reconciliation_required') {
      throw new Error('unallocated external refund blocks payout')
    }
  }

  await preflight()
  await assert.rejects(() => createThenRecheckPayout({
    createAndPersist: async () => {
      calls.push('payout-created-and-persisted')
      payoutCreated = true
      // Simulate the dashboard refund landing after the preflight read but
      // before the payout call returns.
      providerRefunds.push({ id: 're-race-1', status: 'succeeded' })
      return { id: 'po-race-1' }
    },
    recheckRefunds: preflight,
  }), /unallocated external refund blocks payout/)

  assert.deepEqual(calls, ['preflight', 'payout-created-and-persisted', 'preflight'])
  assert.equal(payoutCreated, true)
  assert.deepEqual(quarantined, ['re-race-1'])
  assert.deepEqual(alerts, ['re-race-1'])
  assert.equal(orderRefundStatus, 'reconciliation_required')
})

test('pending external refunds are recorded as settlement locks before succeeded-refund evidence', () => {
  assert.match(externalRefundSource, /provider_status', \['pending', 'requires_action'\]/)
  assert.match(externalRefundSource, /rpc\('observe_pending_held_external_refund'/)
  assert.match(externalRefundSource, /rpc\('close_pending_held_external_refund'/)
  assert.match(externalRefundSource, /rpc\('complete_pending_held_external_refund'/)
  assert.match(externalRefundSource, /p_provider_created_at: new Date\(refund\.created \* 1000\)\.toISOString\(\)/)
  assert.doesNotMatch(externalRefundSource, /p_refund_created_at:/)
  assert.match(externalRefundSource, /refund\.status === 'pending' \|\| refund\.status === 'requires_action'/)
  assert.match(externalRefundSource, /refund\.status === 'failed' \|\| refund\.status === 'canceled'/)
  assert.match(externalRefundSource, /Could not lock pending external Stripe refund/)
  assert.match(externalRefundSource, /eventCharge\.livemode !== event\.livemode/)
  assert.match(externalRefundSource, /isHeldPayoutEventAllowed\(charge\.livemode, identities\)/)
})

test('external refund migration privileges match its nine-argument RPC signature', () => {
  const signature = 'public.record_unallocated_held_refund(text, text, uuid, integer, text, timestamptz, text, jsonb, text)'

  assert.ok(externalRefundMigration.includes(`revoke all on function ${signature} from public, anon, authenticated;`))
  assert.ok(externalRefundMigration.includes(`grant execute on function ${signature} to service_role;`))
  assert.match(externalRefundMigration, /when v_evidence\.refund_status_before = 'pending' then 'none'/)
  assert.match(externalRefundMigration, /v_refund_status in \('pending', 'reconciliation_required', 'refunded'\)/)
})

test('dispute reversal is limited to the unreversed Stripe transfer balance', () => {
  assert.equal(calculateDisputeReversalCents(10_000, 2_500), 7_500)
  assert.equal(calculateDisputeReversalCents(10_000, 10_000), 0)
  assert.throws(() => calculateDisputeReversalCents(10_000, 10_001), /amounts are invalid/)
  assert.throws(() => calculateDisputeReversalCents(0, 0), /amounts are invalid/)
})

test('final Stripe non-chargeback outcomes restore sellers; customer losses confirm chargeback', () => {
  assert.equal(stripeDisputeAdminAction('won'), 'restore_seller')
  assert.equal(stripeDisputeAdminAction('warning_closed'), 'restore_seller')
  assert.equal(stripeDisputeAdminAction('prevented'), 'restore_seller')
  assert.equal(stripeDisputeAdminAction('lost'), 'confirm_chargeback')
  assert.equal(stripeDisputeAdminAction('under_review'), null)
  assert.equal(stripeDisputeAdminAction('warning_needs_response'), null)
})

test('only documented terminal Stripe dispute events are actionable', () => {
  assert.equal(isStripeDisputeAdminActionableEvent('charge.dispute.closed', 'won'), true)
  assert.equal(isStripeDisputeAdminActionableEvent('charge.dispute.closed', 'warning_closed'), true)
  assert.equal(isStripeDisputeAdminActionableEvent('charge.dispute.closed', 'lost'), true)
  assert.equal(isStripeDisputeAdminActionableEvent('charge.dispute.updated', 'prevented'), true)
  assert.equal(isStripeDisputeAdminActionableEvent('charge.dispute.closed', 'prevented'), false)
  assert.equal(isStripeDisputeAdminActionableEvent('charge.dispute.updated', 'warning_closed'), false)
  assert.equal(isStripeDisputeAdminActionableEvent('charge.dispute.updated', 'under_review'), false)
  assert.match(adminSettlementRouteSource, /isStripeDisputeAdminActionableEvent\(event\.event_type, event\.status\)/)
  assert.match(stripeDisputeSource, /isStripeDisputeAdminActionableEvent\(closeEvent\.event_type, closeEvent\.status\)/)
  assert.match(adminSettlementPageSource, /stripeDispute\.event_type === 'charge\.dispute\.updated' && stripeDispute\.status === 'prevented'/)
})

test('Stripe close events outrank same-second out-of-order open updates', () => {
  assert.ok(stripeDisputeEventPriority('charge.dispute.closed', 'won') > stripeDisputeEventPriority('charge.dispute.updated', 'under_review'))
  assert.ok(stripeDisputeEventPriority('charge.dispute.updated', 'lost') > stripeDisputeEventPriority('charge.dispute.created', 'needs_response'))
  assert.ok(stripeDisputeEventPriority('charge.dispute.updated', 'prevented') > stripeDisputeEventPriority('charge.dispute.created', 'needs_response'))
})

test('latest Stripe dispute event uses a stable event-id tie-break matching the database', () => {
  const common = {
    dispute_id: 'dp_tie', charge_id: 'ch_tie', event_type: 'charge.dispute.updated',
    status: 'under_review', event_created_at: '2026-12-06T12:00:00.000Z',
    created_at: '2026-12-06T12:00:01.000Z',
  }
  const ordered = [
    { ...common, stripe_event_id: 'evt_A' },
    { ...common, stripe_event_id: 'evt_B' },
  ].sort(compareStripeDisputeEvents)
  assert.equal(ordered[0]?.stripe_event_id, 'evt_B')
})

test('held payout test mode is disabled in production deployments', () => {
  const previousKey = process.env.STRIPE_SECRET_KEY
  const previousVercelEnv = process.env.VERCEL_ENV
  try {
    process.env.STRIPE_SECRET_KEY = 'sk_test_example'
    process.env.VERCEL_ENV = 'preview'
    assert.equal(stripeTestModeReady(), true)
    process.env.VERCEL_ENV = 'production'
    assert.equal(stripeTestModeReady(), false)
    process.env.STRIPE_SECRET_KEY = 'sk_live_example'
    process.env.VERCEL_ENV = 'preview'
    assert.equal(stripeTestModeReady(), false)
  } finally {
    if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY
    else process.env.STRIPE_SECRET_KEY = previousKey
    if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV
    else process.env.VERCEL_ENV = previousVercelEnv
  }
})

test('marketplace commission uses the approved product and service rates', () => {
  assert.equal(computeMarketplaceFeeCents(10_000, 'product'), 500)
  assert.equal(computeMarketplaceFeeCents(10_000, 'service'), 500)
  assert.throws(() => computeMarketplaceFeeCents(0, 'product'), /Invalid marketplace gross amount/)
})

test('review windows are 3 UTC days for services and 14 for shipped goods', () => {
  const delivered = new Date('2026-12-01T18:30:00.000Z')
  assert.equal(computeReviewDeadline(delivered, 'service').toISOString(), '2026-12-04T18:30:00.000Z')
  assert.equal(computeReviewDeadline(delivered, 'shipped').toISOString(), '2026-12-15T18:30:00.000Z')
  assert.throws(() => computeReviewDeadline(new Date(Number.NaN), 'service'), /Invalid delivery timestamp/)
})

test('basket pilot refund amount is exactly one untouched line total including buyer fee', () => {
  assert.equal(calculateFullLineRefundAmountCents({
    grossAmountCents: 10_000, buyerFeeCents: 500, buyerRefundedCents: 0, grossRefundedCents: 0,
  }), 10_500)
  assert.throws(() => calculateFullLineRefundAmountCents({
    grossAmountCents: 10_000, buyerFeeCents: 500, buyerRefundedCents: 1, grossRefundedCents: 1,
  }), /prior refund/)
  assert.throws(() => calculateFullLineRefundAmountCents({
    grossAmountCents: Number.MAX_SAFE_INTEGER, buyerFeeCents: 1, buyerRefundedCents: 0, grossRefundedCents: 0,
  }), /safe integer range/)
  assert.throws(() => calculateFullLineRefundAmountCents({
    grossAmountCents: 10_000, buyerFeeCents: -1, buyerRefundedCents: 0, grossRefundedCents: 0,
  }), /invalid cents/)
})

test('single-item held refunds must be full amount including buyer fee and have no prior refund', () => {
  const untouchedLine = {
    grossAmountCents: 10_000,
    buyerFeeCents: 500,
    buyerRefundedCents: 0,
    grossRefundedCents: 0,
  }

  assert.equal(assertFullHeldRefundAmountCents(untouchedLine, 10_500), 10_500)
  assert.throws(() => assertFullHeldRefundAmountCents(untouchedLine, 10_499), /full amount/)
  assert.throws(() => assertFullHeldRefundAmountCents(untouchedLine, 5_000), /full amount/)
  assert.throws(() => assertFullHeldRefundAmountCents({ ...untouchedLine, grossRefundedCents: 1 }, 10_500), /prior refund/)
  assert.throws(() => assertFullHeldRefundAmountCents({ ...untouchedLine, buyerRefundedCents: 1 }, 10_500), /prior refund/)
})

test('held app-dispute outcomes allow only seller releases and buyer refunds', () => {
  assert.equal(isHeldPayoutAppDisputeOutcomeAllowed('release', 'seller'), true)
  assert.equal(isHeldPayoutAppDisputeOutcomeAllowed('release', 'buyer'), false)
  assert.equal(isHeldPayoutAppDisputeOutcomeAllowed('release', 'split'), false)
  assert.equal(isHeldPayoutAppDisputeOutcomeAllowed('release', null), false)
  assert.equal(isHeldPayoutAppDisputeOutcomeAllowed('refund', 'buyer'), true)
  assert.equal(isHeldPayoutAppDisputeOutcomeAllowed('refund', 'seller'), false)
  assert.equal(isHeldPayoutAppDisputeOutcomeAllowed('refund', 'split'), false)
  assert.equal(isHeldPayoutAppDisputeOutcomeAllowed('refund', null), false)
})

test('partial refunds reverse seller funds proportionally, including a buyer fee', () => {
  const first = calculateRefundAllocation({
    refundCents: 5_500,
    grossAmountCents: 10_000,
    buyerFeeCents: 1_000,
    buyerRefundedCents: 0,
    originalSellerAmountCents: 9_500,
    sellerReversedCents: 0,
  })
  assert.equal(first.remainingBuyerCents, 11_000)
  assert.equal(first.sellerReversalCents, 4_750)

  const second = calculateRefundAllocation({
    refundCents: 5_500,
    grossAmountCents: 10_000,
    buyerFeeCents: 1_000,
    buyerRefundedCents: 5_500,
    originalSellerAmountCents: 9_500,
    sellerReversedCents: 4_750,
  })
  assert.equal(second.remainingBuyerCents, 5_500)
  assert.equal(second.sellerReversalCents, 4_750)
  assert.equal(second.totalSellerReversedCents, 9_500)
})

test('refund allocation rejects over-refunds and corrupted prior allocation', () => {
  const base = {
    grossAmountCents: 10_000,
    buyerFeeCents: 500,
    buyerRefundedCents: 0,
    originalSellerAmountCents: 9_500,
    sellerReversedCents: 0,
  }
  assert.throws(() => calculateRefundAllocation({ ...base, refundCents: 10_501 }), /exceeds the unrefunded line total/)
  assert.throws(() => calculateRefundAllocation({ ...base, buyerRefundedCents: 10_501, refundCents: 1 }), /Existing refund allocation exceeds/)
})

test('live-pilot seller allowlist trims and normalizes UUIDs and ignores malformed entries', () => {
  const allowed = parseHeldPayoutPilotSellerIds('  11111111-1111-4111-8111-111111111111 ,not-a-uuid,22222222-2222-4222-8222-222222222222  ')
  assert.deepEqual([...allowed], [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  ])
  assert.deepEqual([...parseHeldPayoutPilotSellerIds(' , nope, ')], [])
})

test('live-pilot order cap defaults to €20 and accepts only positive EUR values with at most two decimals', () => {
  assert.equal(parseHeldPayoutPilotMaxOrderCents(undefined), 2_000)
  assert.equal(parseHeldPayoutPilotMaxOrderCents('20'), 2_000)
  assert.equal(parseHeldPayoutPilotMaxOrderCents('20.00'), 2_000)
  assert.equal(parseHeldPayoutPilotMaxOrderCents('0.50'), 50)
  for (const invalid of ['', '0', '-1', '20.001', '1e3', 'NaN', '  ']) {
    assert.equal(parseHeldPayoutPilotMaxOrderCents(invalid), null, `expected ${JSON.stringify(invalid)} to fail closed`)
  }
})

test('live held-payout eligibility requires both flags, production live key, allowlisted seller, and cap', () => {
  const sellerId = '11111111-1111-4111-8111-111111111111'
  const liveConfig = {
    marketplaceEnabled: true,
    livePilotEnabled: true,
    stripeSecretKey: 'sk_live_example',
    vercelEnv: 'production',
    sellerIds: sellerId,
  }
  assert.deepEqual(resolveHeldPayoutEligibility({ config: liveConfig, sellerId, amountCents: 2_000 }), {
    enabled: true, mode: 'live', blockLegacyFallback: false, reason: 'live_pilot',
  })
  assert.equal(resolveHeldPayoutEligibility({ config: liveConfig, sellerId, amountCents: 2_001 }).blockLegacyFallback, true)
  assert.equal(resolveHeldPayoutEligibility({ config: liveConfig, sellerId: '22222222-2222-4222-8222-222222222222', amountCents: 1_000 }).reason, 'seller_not_allowlisted')
  assert.equal(resolveHeldPayoutEligibility({ config: { ...liveConfig, livePilotEnabled: false }, sellerId, amountCents: 1_000 }).enabled, false)
  assert.equal(resolveHeldPayoutEligibility({ config: { ...liveConfig, marketplaceEnabled: false }, sellerId, amountCents: 1_000 }).enabled, false)
  assert.equal(resolveHeldPayoutEligibility({ config: { ...liveConfig, stripeSecretKey: 'sk_test_example' }, sellerId, amountCents: 1_000 }).enabled, false)
  assert.equal(resolveHeldPayoutEligibility({ config: { ...liveConfig, vercelEnv: 'preview' }, sellerId, amountCents: 1_000 }).enabled, false)
  assert.equal(resolveHeldPayoutEligibility({ config: { ...liveConfig, sellerIds: 'bad-id' }, sellerId, amountCents: 1_000 }).enabled, false)
  const invalidCap = resolveHeldPayoutEligibility({ config: { ...liveConfig, maxOrderEur: '20.999' }, sellerId, amountCents: 1_000 })
  assert.equal(invalidCap.enabled, false)
  assert.equal(invalidCap.blockLegacyFallback, true)
})

test('test-mode held payouts retain prior behavior without the live-pilot allowlist or €20 cap', () => {
  const eligibility = resolveHeldPayoutEligibility({
    config: {
      marketplaceEnabled: true,
      livePilotEnabled: false,
      stripeSecretKey: 'sk_test_example',
      vercelEnv: 'preview',
      sellerIds: '',
      maxOrderEur: 'invalid',
    },
    sellerId: '22222222-2222-4222-8222-222222222222',
    amountCents: 25_000,
  })
  assert.deepEqual(eligibility, { enabled: true, mode: 'test', blockLegacyFallback: false, reason: 'test_mode' })
})

test('basket/custom test extensions require every seller allowlisted and the aggregate charge under the cap', () => {
  const firstSeller = '11111111-1111-4111-8111-111111111111'
  const secondSeller = '22222222-2222-4222-8222-222222222222'
  const config = {
    marketplaceEnabled: true,
    livePilotEnabled: false,
    stripeSecretKey: 'sk_test_example',
    vercelEnv: 'development',
    sellerIds: `${firstSeller},${secondSeller}`,
    maxOrderEur: '10.00',
  }

  assert.deepEqual(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller, secondSeller], totalAmountCents: 1_000,
  }), { enabled: true, mode: 'test', blockLegacyFallback: false, reason: 'eligible' })
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller, '33333333-3333-4333-8333-333333333333'], totalAmountCents: 500,
  }).reason, 'seller_not_allowlisted')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller, '33333333-3333-4333-8333-333333333333'], totalAmountCents: 500,
  }).blockLegacyFallback, true)
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller, secondSeller], totalAmountCents: 1_001,
  }).reason, 'order_over_cap')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller, secondSeller], totalAmountCents: 1_001,
  }).blockLegacyFallback, true)
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, sellerIds: '' }, sellerIds: [firstSeller], totalAmountCents: 500,
  }).reason, 'invalid_live_pilot_config')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, stripeSecretKey: 'sk_live_example', livePilotEnabled: true },
    sellerIds: [firstSeller], totalAmountCents: 500,
  }).reason, 'unsupported_stripe_environment')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, vercelEnv: 'production' }, sellerIds: [firstSeller], totalAmountCents: 500,
  }).reason, 'unsupported_stripe_environment')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, marketplaceEnabled: false }, sellerIds: [firstSeller], totalAmountCents: 500,
  }).blockLegacyFallback, false)
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, marketplaceEnabled: false, livePilotEnabled: true }, sellerIds: [firstSeller], totalAmountCents: 500,
  }).blockLegacyFallback, true)
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, marketplaceEnabled: false, livePilotEnabled: false, stripeSecretKey: 'sk_live_example', vercelEnv: 'production' },
    sellerIds: [firstSeller], totalAmountCents: 500,
  }).blockLegacyFallback, true)
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, maxOrderEur: '10.001' }, sellerIds: [firstSeller], totalAmountCents: 500,
  }).reason, 'invalid_live_pilot_config')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [], totalAmountCents: 500,
  }).reason, 'seller_not_allowlisted')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller], totalAmountCents: 0,
  }).reason, 'invalid_order_amount')
})

test('basket/custom live pilot requires both flags, every seller allowlisted, and aggregate charge under cap', () => {
  const firstSeller = '11111111-1111-4111-8111-111111111111'
  const secondSeller = '22222222-2222-4222-8222-222222222222'
  const config = {
    marketplaceEnabled: true,
    livePilotEnabled: true,
    stripeSecretKey: 'sk_live_example',
    vercelEnv: 'production',
    sellerIds: `${firstSeller},${secondSeller}`,
    maxOrderEur: '10.00',
  }

  assert.deepEqual(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller, secondSeller], totalAmountCents: 1_000,
  }), { enabled: true, mode: 'live', blockLegacyFallback: false, reason: 'eligible' })
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller, '33333333-3333-4333-8333-333333333333'], totalAmountCents: 500,
  }).reason, 'seller_not_allowlisted')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config, sellerIds: [firstSeller, secondSeller], totalAmountCents: 1_001,
  }).reason, 'order_over_cap')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, livePilotEnabled: false }, sellerIds: [firstSeller], totalAmountCents: 500,
  }).reason, 'live_pilot_disabled')
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, livePilotEnabled: false }, sellerIds: [firstSeller], totalAmountCents: 500,
  }).blockLegacyFallback, true)
  assert.equal(resolveHeldPayoutExtensionEligibility({
    config: { ...config, marketplaceEnabled: false }, sellerIds: [firstSeller], totalAmountCents: 500,
  }).blockLegacyFallback, true)
})

test('basket/custom held webhooks process persisted orders despite admission flags changing', () => {
  const sellerId = '11111111-1111-4111-8111-111111111111'
  const config = {
    marketplaceEnabled: false,
    livePilotEnabled: false,
    stripeSecretKey: 'sk_live_example',
    vercelEnv: 'production',
    sellerIds: sellerId,
    maxOrderEur: '10.00',
  }
  const input = { config, sellerIds: [sellerId], totalAmountCents: 1_000 }
  assert.equal(isHeldPayoutExtensionEventAllowed({ ...input, livemode: true }), true)
  assert.equal(isHeldPayoutExtensionEventAllowed({ ...input, livemode: false }), false)
  assert.equal(isHeldPayoutExtensionEventAllowed({ ...input, totalAmountCents: 1_001, livemode: true }), true)
  assert.equal(isHeldPayoutExtensionEventAllowed({ ...input, sellerIds: ['bad-id'], livemode: true }), false)
  assert.equal(isHeldPayoutExtensionProcessingContextAllowed(
    { ...config, livePilotEnabled: false, marketplaceEnabled: false, sellerIds: '', maxOrderEur: 'invalid' },
    [sellerId], 50_000,
  ), true)
})

test('held refund API and every settlement helper reject partial or previously-refunded single-item amounts', () => {
  assert.match(adminSettlementRouteSource, /assertFullHeldRefundAmountCents\(/)
  assert.equal((heldPayoutSource.match(/assertFullHeldRefundAmountCents\(/g) ?? []).length, 2)
  const refundStart = heldPayoutSource.indexOf('export async function refundHeldLedgerRow(')
  const reconcileStart = heldPayoutSource.indexOf('export async function reconcileHeldRefund(', refundStart)
  const retryStart = heldPayoutSource.indexOf('export async function retryFailedHeldPayout(', reconcileStart)
  const refundHelper = heldPayoutSource.slice(refundStart, reconcileStart)
  const reconcileHelper = heldPayoutSource.slice(reconcileStart, retryStart)
  assert.ok(refundStart >= 0 && reconcileStart > refundStart && retryStart > reconcileStart)
  assert.match(refundHelper, /assertFullHeldRefundAmountCents\(/)
  assert.match(reconcileHelper, /assertFullHeldRefundAmountCents\(/)
})

test('all settlement entry points fail closed on unresolved or action-mismatched app disputes', () => {
  const singleDisputeStart = heldPayoutSource.indexOf('async function assertHeldAppDisputeAllowsSettlement(')
  const basketDisputeStart = heldPayoutSource.indexOf('async function assertHeldBasketLineAppDisputeAllowsSettlement(', singleDisputeStart)
  const basketDisputeEnd = heldPayoutSource.indexOf('\n}\n', basketDisputeStart) + 3
  const singleDisputeHelper = heldPayoutSource.slice(singleDisputeStart, basketDisputeStart)
  const basketDisputeHelper = heldPayoutSource.slice(basketDisputeStart, basketDisputeEnd)

  assert.ok(singleDisputeStart >= 0 && basketDisputeStart > singleDisputeStart && basketDisputeEnd > basketDisputeStart)
  assert.match(singleDisputeHelper, /if \(error \|\| !activeDisputes\)/)
  assert.match(singleDisputeHelper, /activeDisputes\.some\(/)
  assert.match(singleDisputeHelper, /isHeldPayoutAppDisputeOutcomeAllowed\(input\.action/)
  assert.match(singleDisputeHelper, /\.is\('closed_at', null\)/)
  const activeDisputeQueryStart = singleDisputeHelper.indexOf('const { data: activeDisputes')
  const activeDisputeQueryEnd = singleDisputeHelper.indexOf('\n  if (error || !activeDisputes)', activeDisputeQueryStart)
  assert.ok(activeDisputeQueryStart >= 0 && activeDisputeQueryEnd > activeDisputeQueryStart)
  assert.doesNotMatch(singleDisputeHelper.slice(activeDisputeQueryStart, activeDisputeQueryEnd), /\.limit\(/)
  assert.match(basketDisputeHelper, /if \(error \|\| !disputes\)/)
  assert.match(basketDisputeHelper, /relevantDisputes\.some\(/)
  assert.match(basketDisputeHelper, /An open or split app dispute keeps this basket item held against refund/)
  assert.doesNotMatch(basketDisputeHelper, /\.limit\(/)
  assert.equal((heldPayoutSource.match(/await assertHeldAppDisputeAllowsSettlement\(/g) ?? []).length, 4)
  assert.equal((heldPayoutSource.match(/await assertHeldBasketLineAppDisputeAllowsSettlement\(/g) ?? []).length, 4)
  assert.match(adminSettlementRouteSource, /if \(error \|\| !disputes\)/)
  assert.match(adminSettlementRouteSource, /disputes\.some\(dispute => dispute\.status !== 'reviewing'/)
  assert.match(adminSettlementRouteSource, /appDisputeBlocksRelease: relevantActiveDisputes\.some/)
  assert.match(adminSettlementRouteSource, /appDisputeBlocksRefund: relevantActiveDisputes\.some/)
  assert.match(adminSettlementPageSource, /!row\.appDisputeBlocksRelease/)
  assert.match(adminSettlementPageSource, /!row\.appDisputeBlocksRefund/)
})

test('held-payout webhook policy processes valid persisted identities with admission flags off', () => {
  const sellerId = '11111111-1111-4111-8111-111111111111'
  const config = {
    marketplaceEnabled: false,
    livePilotEnabled: false,
    stripeSecretKey: 'sk_live_example',
    vercelEnv: 'production',
    sellerIds: '',
  }
  assert.equal(isHeldPayoutPolicyEventAllowed({ config, livemode: true, identities: [{ sellerId, amountCents: 2_000 }] }), true)
  assert.equal(isHeldPayoutPolicyEventAllowed({ config, livemode: true, identities: [{ sellerId, amountCents: 2_001 }] }), true)
  assert.equal(isHeldPayoutPolicyEventAllowed({ config, livemode: true, identities: [{ sellerId: '22222222-2222-4222-8222-222222222222', amountCents: 1_000 }] }), true)
  assert.equal(isHeldPayoutPolicyEventAllowed({ config, livemode: false, identities: [{ sellerId, amountCents: 1_000 }] }), false)
  assert.equal(isHeldPayoutPolicyEventAllowed({ config: { ...config, stripeSecretKey: 'sk_test_example', livePilotEnabled: false, vercelEnv: 'preview' }, livemode: false, identities: [] }), true)
  assert.equal(isHeldPayoutPolicyEventAllowed({ config: { ...config, stripeSecretKey: 'sk_test_example', livePilotEnabled: false, vercelEnv: 'preview' }, livemode: true, identities: [{ sellerId, amountCents: 1_000 }] }), false)
  assert.equal(isHeldPayoutPolicyEventAllowed({ config, livemode: true, identities: [] }), false)
  assert.equal(resolveHeldPayoutEligibility({ config, sellerId, amountCents: 2_000 }).enabled, false)
  assert.equal(isHeldPayoutProcessingEnvironmentSupported({ ...config, marketplaceEnabled: false, livePilotEnabled: false }), true)
  assert.equal(isHeldPayoutProcessingIdentityAllowed({ ...config, sellerIds: '', maxOrderEur: 'invalid' }, { sellerId, amountCents: 25_000 }), true)
  assert.equal(isHeldPayoutProcessingIdentityAllowed(config, { sellerId: null, amountCents: 1_000 }), false)
})

test('chargeback handling locks persisted state before provider reversal and records Connect reversal atomically', () => {
  const disputeHandlerStart = stripeDisputeSource.indexOf('async function lockChargeForDispute(')
  const disputeHandlerEnd = stripeDisputeSource.indexOf('async function ensureAndRecordDisputeTransferReversal(', disputeHandlerStart)
  const disputeHandler = stripeDisputeSource.slice(disputeHandlerStart, disputeHandlerEnd)
  const connectHandlerStart = connectWebhookSource.indexOf('async function handleTransferReversal(')
  const connectHandlerEnd = connectWebhookSource.indexOf('async function listAllTransferReversals(', connectHandlerStart)
  const connectHandler = connectWebhookSource.slice(connectHandlerStart, connectHandlerEnd)

  assert.ok(disputeHandlerStart >= 0 && disputeHandlerEnd > disputeHandlerStart)
  assert.ok(disputeHandler.indexOf("rpc('lock_held_charge_for_dispute'") < disputeHandler.indexOf('ensureAndRecordDisputeTransferReversal('))
  assert.match(connectHandler, /rpc\('record_held_connect_chargeback_reversal'/)
  assert.doesNotMatch(connectHandler, /\.update\(\{ state: 'chargeback'/)
  assert.match(connectHandler, /reversal\.amount !== Number\(ledger\.amount_cents\)/)
  assert.match(readSource('../supabase/migrations/20261206230000_held_payout_chargeback_lock.sql'), /p_reversal_amount IS DISTINCT FROM v_ledger\.amount_cents/)
  const confirmStart = stripeDisputeSource.indexOf("if (input.action === 'confirm_chargeback')")
  const confirmEnd = stripeDisputeSource.indexOf('\n    } else {', confirmStart)
  const confirmSource = stripeDisputeSource.slice(confirmStart, confirmEnd)
  assert.ok(confirmStart >= 0 && confirmEnd > confirmStart)
  assert.match(confirmSource, /ensureAndRecordDisputeTransferReversal\(/)
  assert.doesNotMatch(confirmSource, /transfers\.createReversal\(/)
})

test('Stripe webhook entry points resolve persisted pilot seller identities before live processing', () => {
  assert.match(stripeWebhookSource, /resolveHeldOrderPilotIdentity\(/)
  assert.match(stripeWebhookSource, /getHeldSettlementPilotIdentitiesForCharge\(/)
  assert.match(stripeWebhookSource, /isHeldPayoutEventAllowed\(event\.livemode, heldEventIdentities\)/)
  assert.match(connectWebhookSource, /eq\('stripe_account_id', accountId\)/)
  assert.match(connectWebhookSource, /eq\('seller_id', profile\.id\)/)
  assert.match(connectWebhookSource, /isHeldPayoutEventAllowed\(event\.livemode, identities\)/)
  assert.match(connectWebhookSource, /eq\('transfer_id', transfer\.id\)/)
  assert.match(connectWebhookSource, /if \(!event\.account\)/)
  assert.match(connectWebhookSource, /handleTransferReversal\(db, accountId, transfer\.id, reversal\)/)
  const reversalStart = connectWebhookSource.indexOf('async function handleTransferReversal(')
  const reversalHandler = connectWebhookSource.slice(reversalStart)
  assert.match(reversalHandler, /\.eq\('transfer_id', transferId\)\s*\.eq\('stripe_account_id', accountId\)/)
  assert.match(reversalHandler, /rpc\('record_held_connect_chargeback_reversal'/)
  assert.match(reversalHandler, /p_stripe_account_id: accountId/)
  assert.match(reversalHandler, /p_transfer_id: transferId/)
})

test('basket/custom checkout and held webhooks share the test/live extension eligibility gate', () => {
  assert.match(basketCheckoutSource, /getHeldPayoutExtensionEligibility\(sellerIds, totalCents\)/)
  assert.match(basketCheckoutSource, /heldEligibility\.blockLegacyFallback/)
  assert.match(basketCheckoutSource, /gateway === 'paypal' && \(heldEligibility\.enabled \|\| heldEligibility\.blockLegacyFallback\)/)
  assert.doesNotMatch(basketCheckoutSource, /MARKETPLACE_BASKET_ENABLED|PAYPAL_MARKETPLACE_ENABLED/)
  assert.doesNotMatch(basketCheckoutSource, /single-item held-payout pilot is enabled/)
  assert.doesNotMatch(serviceCheckoutSource, /PAYPAL_MARKETPLACE_ENABLED/)
  assert.doesNotMatch(readSource('../app/api/orders/[id]/route.ts'), /PAYPAL_MARKETPLACE_ENABLED/)
  assert.match(stripeWebhookSource, /resolveHeldPayoutExtensionOrderContext\(/)
  assert.match(stripeWebhookSource, /isHeldPayoutExtensionEventAllowed\(event\.livemode, heldExtensionOrder\.sellerIds, heldExtensionOrder\.totalAmountCents\)/)
  assert.match(stripeWebhookSource, /Custom-order payment is not backed by an accepted immutable terms snapshot/)
})

test('held extension Checkout expiry uses aggregate seller eligibility instead of the single-seller resolver', () => {
  const expiryStart = stripeWebhookSource.indexOf('async function handleCheckoutExpired(')
  const expiryEnd = stripeWebhookSource.indexOf('async function handleFitPlanTopup(', expiryStart)
  const expirySource = stripeWebhookSource.slice(expiryStart, expiryEnd)

  assert.ok(expiryStart >= 0 && expiryEnd > expiryStart)
  assert.match(expirySource, /resolveHeldPayoutExtensionOrderContext\(supabase, orderId\)/)
  assert.match(expirySource, /isHeldPayoutExtensionEventAllowed\(eventLivemode, extensionOrder\.sellerIds, extensionOrder\.totalAmountCents\)/)
  assert.match(expirySource, /resolveHeldOrderPilotIdentity\(supabase, orderId\)/)
  assert.ok(
    expirySource.indexOf('isHeldPayoutExtensionEventAllowed') < expirySource.indexOf('resolveHeldOrderPilotIdentity'),
    'extension orders must be checked with aggregate eligibility before the legacy single-seller path',
  )
})

test('custom order acceptance snapshots the exact proposal terms before an idempotent held checkout', () => {
  const order = {
    id: 'order-1', buyer_id: 'buyer-1', seller_id: 'seller-1', title: 'Garden design',
    notes: 'Design a small courtyard garden. Delivery timeframe: 7 days', amount: 125, currency: 'EUR',
  }
  const acceptedAt = '2026-12-04T20:00:00.000Z'
  const snapshot = buildCustomOrderTermsSnapshot(order, 12_500, acceptedAt)
  assert.equal(snapshot.amount_cents, 12_500)
  assert.equal(snapshot.fee_rate_bps, 800)
  assert.equal(snapshot.accepted_at, acceptedAt)
  assert.equal(customOrderAmountCents('125.00', 'EUR'), 12_500)
  assert.equal(customOrderAmountCents('125.001', 'EUR'), null)
  assert.equal(customOrderAmountCents('125.00', 'USD'), null)
  assert.equal(customOrderTermsMatch(snapshot, order, 12_500, acceptedAt), true)
  assert.equal(customOrderTermsMatch(snapshot, { ...order, title: 'Changed proposal' }, 12_500, acceptedAt), false)
  assert.equal(customOrderTermsMatch(snapshot, { ...order, amount: 126 }, 12_500, acceptedAt), false)
  assert.equal(customOrderTermsMatch(snapshot, { ...order, currency: 'USD' }, 12_500, acceptedAt), false)
  assert.equal(customOrderTermsMatch(snapshot, order, 12_501, acceptedAt), false)
  assert.throws(() => buildCustomOrderTermsSnapshot({ ...order, seller_id: null }, 12_500, acceptedAt))
  assert.match(customOrderAcceptSource, /getHeldPayoutExtensionEligibility\(\[order\.seller_id\], buyerTotalCents\)/)
  assert.match(customOrderAcceptSource, /\.eq\('buyer_id', user\.id\)/)
  assert.match(customOrderAcceptSource, /\.eq\('amount', order\.amount\)/)
  assert.match(customOrderAcceptSource, /\.eq\('title', order\.title\)/)
  assert.match(customOrderAcceptSource, /at least €0\.50/)
  assert.match(customOrderAcceptSource, /\.is\('stripe_session_id', null\)/)
  assert.match(customOrderAcceptSource, /custom_order_terms_snapshot: termsSnapshot/)
  assert.match(customOrderAcceptSource, /idempotencyKey: `held-custom-/)
  assert.match(customOrderAcceptSource, /flow: 'held_payout'/)
  assert.match(customOrderAcceptSource, /verifyManualPayoutSchedule\(stripe, seller\.stripe_account_id\)/)
  assert.match(customOrderAcceptanceMigration, /custom_order_accepted_at timestamptz/)
  assert.match(customOrderAcceptanceMigration, /custom_order_terms_snapshot jsonb/)
  assert.match(customOrderAcceptanceMigration, /custom_order_accepted_terms_are_immutable/)
  assert.match(customOrderAcceptanceMigration, /custom_order_acceptance_snapshot_does_not_match_proposal/)
  assert.match(customOrderAcceptanceMigration, /NEW\.amount IS DISTINCT FROM OLD\.amount/)
  assert.match(customOrderAcceptanceMigration, /NEW\.notes IS DISTINCT FROM OLD\.notes/)
  assert.match(stripeWebhookSource, /customOrderTermsMatch\(/)
  assert.match(stripeWebhookSource, /PaymentIntent buyer, seller, or currency does not match the persisted order/)
  assert.match(stripeWebhookSource, /metadataSellerId && !heldExtensionOrder\.sellerIds\.includes\(metadataSellerId\)/)
  assert.doesNotMatch(stripeWebhookSource, /heldExtensionOrder\.sellerIds\.some\(sellerId => sellerId !== metadataSellerId\)/)
  assert.doesNotMatch(customOrderAcceptanceMigration, /\b(?:DROP|DELETE|TRUNCATE)\s+(?:TABLE|COLUMN|FROM)/i)
})

test('held basket item disputes use the line-scoped RPC and do not freeze the parent basket', () => {
  const reportProblemStart = orderItemRouteSource.indexOf("if (body.action === 'report_problem')")
  const reportProblemEnd = orderItemRouteSource.indexOf("if (body.action !== 'update_fulfillment')", reportProblemStart)
  const reportProblemRoute = orderItemRouteSource.slice(reportProblemStart, reportProblemEnd)
  const basketRpcIndex = reportProblemRoute.indexOf("rpc('raise_held_basket_item_dispute'")
  const legacyParentUpdateIndex = reportProblemRoute.indexOf(".update({\n        status: 'disputed'")

  assert.ok(reportProblemStart >= 0 && reportProblemEnd > reportProblemStart)
  assert.match(reportProblemRoute, /const heldBasket = order\.type === 'product_basket'/)
  assert.match(reportProblemRoute, /\['paid_held', 'release_pending'\]/)
  assert.ok(basketRpcIndex >= 0, 'held basket dispute must use the service-role item RPC')
  assert.ok(legacyParentUpdateIndex > basketRpcIndex, 'held-basket branch must return before the legacy parent-order update')
  assert.match(reportProblemRoute, /p_order_item_id: item\.id/)
  assert.match(reportProblemRoute, /p_buyer_id: user\.id/)
  assert.match(reportProblemRoute, /heldBasket && \(!item\.review_deadline_at \|\| new Date\(item\.review_deadline_at\)\.getTime\(\) <= Date\.now\(\)\)/)
  assert.match(customOrderAcceptanceMigration, /v_item\.review_deadline_at IS NULL OR v_item\.review_deadline_at <= v_now/)
})

test('generic parent dispute endpoint rejects baskets and review extension stops on chargeback', () => {
  assert.match(parentDisputeRouteSource, /\.select\('buyer_id, seller_id, type, status, fulfilment_type, dispute_window_ends, created_at'\)/)
  assert.match(parentDisputeRouteSource, /if \(order\.type === 'product_basket'\)[\s\S]*?Basket disputes must be raised against the affected item/)
  assert.match(orderItemRouteSource, /\['disputed', 'chargeback_open'\]\.includes\(order\.status\)/)
})

test('legacy non-held PaymentIntent failure preserves the Production baseline handler', () => {
  const failureStart = stripeWebhookSource.indexOf('async function handlePaymentIntentFailed(')
  const failureEnd = stripeWebhookSource.indexOf('async function handleTransferCreated(', failureStart)
  const failureSource = stripeWebhookSource.slice(failureStart, failureEnd)
  const legacyBranchStart = failureSource.indexOf("if (paymentIntent.metadata?.flow !== 'held_payout')")
  const legacyBranchEnd = failureSource.indexOf('\n\n  try {', legacyBranchStart)
  const legacyBranch = failureSource.slice(legacyBranchStart, legacyBranchEnd)

  assert.ok(failureStart >= 0 && failureEnd > failureStart && legacyBranchEnd > legacyBranchStart)
  assert.match(legacyBranch, /\.update\(\{ status: 'refunded', updated_at: new Date\(\)\.toISOString\(\) \}\)/)
  assert.match(legacyBranch, /Stripe PaymentIntent failed before escrow capture/)
  assert.match(legacyBranch, /reverse_service_discount/)
  assert.match(legacyBranch, /\breturn\s*;?\s*}\s*$/)
})

test('basket due-release cron only pages actionable unsettled ledger lines', () => {
  assert.match(settlementCronSource, /select\('id, order_id, settlement_ledger!inner\(id, state, payout_id\)'\)/)
  assert.match(settlementCronSource, /\.in\('settlement_ledger\.state', \['held', 'release_pending'\]\)/)
  assert.match(settlementCronSource, /\.is\('settlement_ledger\.payout_id', null\)/)
  assert.match(settlementCronSource, /const actionableBasketItems = Array\.from\(new Map\(/)
  assert.match(settlementCronSource, /for \(const item of actionableBasketItems\)/)
})

test('basket payout release revalidates aggregate eligibility and provider identity before claiming', () => {
  const basketStart = heldPayoutSource.indexOf('async function releaseHeldBasketLine(')
  const eligibilityStart = heldPayoutSource.indexOf('async function assertHeldBasketExtensionEligible(')
  const basketRelease = heldPayoutSource.slice(basketStart, eligibilityStart)
  const eligibility = heldPayoutSource.slice(eligibilityStart)
  const eligibilityCall = basketRelease.indexOf('assertHeldBasketExtensionEligible(input.db, input.orderId, orderState)')
  const scheduleCheck = basketRelease.indexOf('verifyManualPayoutSchedule(input.stripe, row.stripe_account_id)')
  const payoutLookup = basketRelease.indexOf('input.stripe.payouts.list(')
  const refundPreflight = basketRelease.indexOf('await recheckRefundsAndGate()')
  const claim = basketRelease.indexOf("rpc('claim_held_order_line_release'")
  const payoutCreate = basketRelease.indexOf('input.stripe.payouts.create(')

  assert.ok(basketStart >= 0 && eligibilityStart > basketStart)
  assert.ok(eligibilityCall >= 0 && eligibilityCall < scheduleCheck && scheduleCheck < payoutLookup)
  assert.ok(payoutLookup < refundPreflight && refundPreflight < claim && claim < payoutCreate)
  assert.match(basketRelease, /existingPayout\.metadata\?\.order_line_id !== input\.orderLineId/)
  assert.match(basketRelease, /Number\(claimed\.amount_cents\) !== amount/)
  assert.match(eligibility, /isHeldPayoutExtensionProcessingContextAllowed\(/)
  assert.match(eligibility, /basketTotalCents !== chargedAmountCents/)
  assert.match(eligibility, /Number\.isSafeInteger\(subtotalCents\)/)
})

test('basket payout retry requires a true refund gate result before resetting failed rows', () => {
  const retryStart = heldPayoutSource.indexOf('export async function retryFailedHeldPayout(')
  const retrySource = heldPayoutSource.slice(retryStart)
  const refundGate = retrySource.indexOf("rpc('assert_held_order_release_allowed'")
  const reset = retrySource.indexOf("update({\n      state: 'held'")

  assert.ok(retryStart >= 0 && refundGate >= 0 && reset > refundGate)
  assert.match(retrySource, /refundGateAllowed !== true/)
  assert.match(retrySource, /await assertHeldBasketExtensionEligible\(input\.db, input\.orderId, order\)/)
  assert.match(retrySource, /data\.length !== 1 \|\| data\[0\]\.order_line_id !== input\.orderLineId/)
})

test('basket admin refunds require a full untouched line, item identity, and provider reconciliation gates', () => {
  const refundStart = heldPayoutSource.indexOf('export async function refundHeldLedgerRow')
  const refundEnd = heldPayoutSource.indexOf('export async function reconcileHeldRefund', refundStart)
  const refundSource = heldPayoutSource.slice(refundStart, refundEnd)
  const basketGuard = refundSource.indexOf("if (order.type === 'product_basket')")
  const basketHelperStart = heldPayoutSource.indexOf('async function refundHeldBasketLine(')
  const basketHelperEnd = heldPayoutSource.indexOf('export async function refundHeldLedgerRow', basketHelperStart)
  const basketHelper = heldPayoutSource.slice(basketHelperStart, basketHelperEnd)

  assert.ok(refundStart >= 0 && refundEnd > refundStart)
  assert.ok(basketGuard >= 0 && basketGuard < refundSource.indexOf('return refundHeldBasketLine('))
  assert.match(refundSource, /\.select\('type, status, refund_status'\)/)
  assert.match(basketHelper, /calculateFullLineRefundAmountCents\(/)
  assert.match(basketHelper, /rpc\('claim_held_basket_line_refund'/)
  assert.match(basketHelper, /assertHeldBasketLineRefundAllowed\(/)
  assert.match(basketHelper, /finalizeSettlementRefund\(/)
  assert.match(basketHelper, /preflightHeldRefundsBeforeRelease\(input\.db, input\.stripe, \[input\.row\.charge_id\]\)/)
  assert.match(basketHelper, /order_line_id: input\.row\.order_line_id/)
  assert.match(heldPayoutSource, /async function findHeldRefundTransferReversal\([\s\S]*?reversal\.amount !== expectedAmountCents[\s\S]*?page\.has_more/)
  assert.match(basketHelper, /providerMutationAttempted = true\s+const existingReversal = await findHeldRefundTransferReversal/)
  assert.match(heldPayoutSource, /assertHeldStripeRefundMatchesRequest\([\s\S]*?input\.refund\.amount !== input\.amountCents/)
  assert.match(adminSettlementRouteSource, /ledger\.order_line_id !== orderLineId/)
  assert.match(adminSettlementPageSource, /Refund full item/)
})

test('single-item refunds recheck reversal history, race gates, and exact Stripe refund evidence', () => {
  const refundStart = heldPayoutSource.indexOf('export async function refundHeldLedgerRow(')
  const refundEnd = heldPayoutSource.indexOf('export async function reconcileHeldRefund(', refundStart)
  const refundSource = heldPayoutSource.slice(refundStart, refundEnd)
  const reversalLookup = refundSource.indexOf('findHeldRefundTransferReversal(')
  const preflight = refundSource.indexOf('preflightHeldRefundsBeforeRelease(input.db, input.stripe, [row.charge_id])', reversalLookup)
  const providerGate = refundSource.indexOf("rpc('assert_held_single_item_refund_allowed'")
  const refundCreate = refundSource.indexOf('input.stripe.refunds.create(')

  assert.ok(refundStart >= 0 && refundEnd > refundStart)
  assert.ok(reversalLookup >= 0 && preflight > reversalLookup && providerGate > preflight && refundCreate > providerGate)
  assert.match(refundSource, /findHeldRefundTransferReversal\([\s\S]*?sellerReversalAmount\)/)
  assert.match(heldPayoutSource, /async function findHeldRefundTransferReversal\([\s\S]*?page\.has_more/)
  assert.match(heldPayoutSource, /async function findHeldStripeRefundForRequest\([\s\S]*?page\.has_more/)
  assert.match(refundSource, /assertHeldStripeRefundMatchesRequest\([\s\S]*?amountCents: input\.amountCents/)

  const reconcileStart = refundEnd
  const reconcileEnd = heldPayoutSource.indexOf('export async function finalizeSettlementRefund(', reconcileStart)
  const reconcileSource = heldPayoutSource.slice(reconcileStart, reconcileEnd)
  assert.match(reconcileSource, /findHeldStripeRefundForRequest\(input\.stripe, row\.charge_id, refundRequest\.id, providerAttempt\)/)
  assert.match(reconcileSource, /assert_held_single_item_refund_allowed/)
  assert.match(reconcileSource, /assertHeldStripeRefundMatchesRequest\(/)
})

test('admin settlement disputes map to the matching basket line and preserve legacy order-wide cases', () => {
  const disputes = [
    { id: 'line-a-closed', order_id: 'basket-1', order_item_id: 'line-a', status: 'resolved', resolved_in_favour_of: 'seller', resolved_at: '2026-12-01T00:00:00.000Z', closed_at: '2026-12-01T00:01:00.000Z', created_at: '2026-11-30T00:00:00.000Z' },
    { id: 'line-a-open', order_id: 'basket-1', order_item_id: 'line-a', status: 'open', resolved_in_favour_of: null, resolved_at: null, closed_at: null, created_at: '2026-12-02T00:00:00.000Z' },
    { id: 'line-b-open', order_id: 'basket-1', order_item_id: 'line-b', status: 'open', resolved_in_favour_of: null, resolved_at: null, closed_at: null, created_at: '2026-12-02T00:00:00.000Z' },
    { id: 'other-order', order_id: 'basket-2', order_item_id: 'line-a', status: 'open', resolved_in_favour_of: null, resolved_at: null, closed_at: null, created_at: '2026-12-03T00:00:00.000Z' },
  ]

  assert.equal(selectAppDisputeForSettlementLine({ order_id: 'basket-1', order_line_id: 'line-a' }, disputes)?.id, 'line-a-open')
  assert.equal(selectAppDisputeForSettlementLine({ order_id: 'basket-1', order_line_id: 'line-b' }, disputes)?.id, 'line-b-open')
  assert.equal(selectAppDisputeForSettlementLine({ order_id: 'basket-1', order_line_id: 'line-c' }, disputes), null)

  const legacyOrderDispute = {
    id: 'order-wide-open', order_id: 'basket-1', order_item_id: null, status: 'open',
    resolved_in_favour_of: null, resolved_at: null, closed_at: null, created_at: '2026-12-03T00:00:00.000Z',
  }
  assert.equal(selectAppDisputeForSettlementLine({ order_id: 'basket-1', order_line_id: 'line-a' }, [...disputes, legacyOrderDispute])?.id, 'order-wide-open')
  assert.equal(selectAppDisputeForSettlementLine({ order_id: 'basket-1', order_line_id: null }, [...disputes, legacyOrderDispute])?.id, 'order-wide-open')
  assert.match(adminSettlementPageSource, /dispute\.order_item_id \? `item /)
  assert.match(adminSettlementPageSource, /const canRefund = !row\.appDisputeBlocksRefund && row\.state === 'held' && !row\.payout_id && !hasPriorRefund/)
  assert.match(adminSettlementPageSource, /Boolean\(row\.order_line_id\)[\s\S]*?&& !row\.hasActiveAppDispute/)
  assert.match(adminSettlementPageSource, /row\.state === 'payout_failed' && !alreadyRetriedBefore/)
  assert.match(adminSettlementPageSource, /row\.order_item\?\.delivery_status === 'disputed'\s*\?\s*basketSellerDecision/)
  assert.match(adminSettlementRouteSource, /item\.delivery_status === 'disputed' && !sellerDecision/)
})

test('live-pilot sellers cannot bypass held payout through PayPal or an over-cap legacy checkout', () => {
  assert.match(serviceCheckoutSource, /const heldEligibility = getHeldPayoutEligibility\(sellerId, buyerTotalCents\)/)
  assert.match(serviceCheckoutSource, /if \(heldEligibility\.blockLegacyFallback\)/)
  assert.match(serviceCheckoutSource, /gateway === 'paypal' && heldEligibility\.enabled && heldEligibility\.mode === 'live'/)
  assert.match(serviceCheckoutSource, /const heldFlow = gateway === 'stripe' && heldEligibility\.enabled/)
})
