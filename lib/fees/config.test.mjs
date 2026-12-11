import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  allocateMarketplaceFeeCents,
  calculateFeeCentsAtRate,
  calculateMarketplaceFeeBreakdown,
  calculateProRataBuyerFeeRefundCents,
  calculateProRataSellerFeeReversalCents,
  MARKETPLACE_FEE_POLICY,
  readPersistedMarketplaceFeeSnapshot,
} from './config.ts'
import { calculateProductBasketTotals } from '../checkoutConfig.ts'
import { sellerEarningsCents, sellerFeeCents, sellerPayoutCents } from '../orders/amounts.ts'
import { buildCustomOrderTermsSnapshot, customOrderTermsMatch } from '../orders/custom-order-acceptance.ts'
import {
  isAllowedDirectPaymentIntentType,
  isDirectMarketplacePaymentIntentType,
} from '../checkout/payment-intent-policy.ts'

const feeSnapshotMigration = readFileSync(new URL('../../supabase/migrations/20261211180000_marketplace_fee_snapshots.sql', import.meta.url), 'utf8')
const basketCheckoutRoute = readFileSync(new URL('../../app/api/checkout/create-payment-intent/route.ts', import.meta.url), 'utf8')
const walletPaymentIntentRoute = readFileSync(new URL('../../app/api/stripe/payment-intent/route.ts', import.meta.url), 'utf8')
const productCheckoutRoute = readFileSync(new URL('../../app/api/checkout/product/route.ts', import.meta.url), 'utf8')
const serviceCheckoutRoute = readFileSync(new URL('../../app/api/checkout/service/route.ts', import.meta.url), 'utf8')
const productDetailPage = readFileSync(new URL('../../app/products/[id]/page.tsx', import.meta.url), 'utf8')
const serviceCheckoutPage = readFileSync(new URL('../../app/checkout/page.tsx', import.meta.url), 'utf8')
const sellerDashboardPage = readFileSync(new URL('../../app/gig-economy/page.tsx', import.meta.url), 'utf8')

test('uses a single flat 5% buyer and seller policy for both item types', () => {
  assert.deepEqual(MARKETPLACE_FEE_POLICY, {
    version: 'marketplace-fixed-5x5-v1',
    buyerRateBps: 500,
    sellerRateBps: 500,
  })
  assert.deepEqual(calculateMarketplaceFeeBreakdown(10_000), {
    feePolicyVersion: 'marketplace-fixed-5x5-v1',
    itemSubtotalCents: 10_000,
    buyerFeeRateBps: 500,
    buyerFeeCents: 500,
    sellerFeeRateBps: 500,
    sellerFeeCents: 500,
    platformFeeCents: 1_000,
    sellerPayoutCents: 9_500,
    buyerTotalCents: 10_500,
  })
})

test('settlement uses the shared 5% seller policy while accepted custom v1 and legacy orders retain their terms', () => {
  assert.equal(calculateFeeCentsAtRate(10_000, 500), 500)
  assert.equal(sellerFeeCents({ type: 'service', fee_policy_version: MARKETPLACE_FEE_POLICY.version }, 10_000), 500)
  assert.equal(sellerPayoutCents({ type: 'service', fee_policy_version: MARKETPLACE_FEE_POLICY.version }, 10_000), 9_500)
  assert.equal(sellerFeeCents({ type: 'service' }, 10_000), 800)
  assert.equal(sellerFeeCents({ type: 'custom', custom_order_terms_snapshot: { fee_rate_bps: 800 } }, 10_000), 800)
  assert.equal(sellerFeeCents({ type: 'product' }, 10_000), 500)
  assert.deepEqual(sellerEarningsCents({
    type: 'service',
    item_subtotal_cents: 10_000,
    buyer_fee_cents: 500,
    seller_fee_cents: 500,
    seller_payout_cents: 9_500,
    buyer_fee_rate_bps: 500,
    seller_fee_rate_bps: 500,
    fee_policy_version: MARKETPLACE_FEE_POLICY.version,
    payment_amount_cents: 10_500,
  }), { grossCents: 10_000, sellerFeeCents: 500, sellerPayoutCents: 9_500 })
  assert.deepEqual(sellerEarningsCents({ type: 'service', payment_amount_cents: 9_900 }), {
    grossCents: 9_900, sellerFeeCents: 792, sellerPayoutCents: 9_108,
  })
  assert.throws(() => sellerEarningsCents({
    type: 'service', item_subtotal_cents: 10_000, buyer_fee_cents: 500,
    seller_fee_cents: 1, seller_payout_cents: 9_999,
    buyer_fee_rate_bps: 500, seller_fee_rate_bps: 500,
    fee_policy_version: MARKETPLACE_FEE_POLICY.version, payment_amount_cents: 10_500,
  }), /fee policy/)
})

test('persisted fee snapshots are complete and reconcile to the charged amount', () => {
  const snapshot = {
    item_subtotal_cents: 10_000,
    buyer_fee_cents: 500,
    seller_fee_cents: 500,
    seller_payout_cents: 9_500,
    buyer_fee_rate_bps: 500,
    seller_fee_rate_bps: 500,
    fee_policy_version: MARKETPLACE_FEE_POLICY.version,
    payment_amount_cents: 10_500,
  }
  assert.equal(readPersistedMarketplaceFeeSnapshot(snapshot)?.buyerTotalCents, 10_500)
  assert.equal(readPersistedMarketplaceFeeSnapshot({ payment_amount_cents: 10_500 }), null)
  assert.throws(() => readPersistedMarketplaceFeeSnapshot({ ...snapshot, payment_amount_cents: 10_499 }), /does not match/)
  assert.throws(() => readPersistedMarketplaceFeeSnapshot({ ...snapshot, seller_payout_cents: 9_499 }), /incomplete or invalid/)
  assert.throws(() => readPersistedMarketplaceFeeSnapshot({ ...snapshot, seller_fee_cents: 1, seller_payout_cents: 9_999 }), /fee policy/)
  assert.throws(() => readPersistedMarketplaceFeeSnapshot({ ...snapshot, buyer_fee_rate_bps: 400 }), /unsupported policy or rate/)
  assert.throws(() => readPersistedMarketplaceFeeSnapshot({ ...snapshot, fee_policy_version: 'unknown-v2' }), /unsupported policy or rate/)

  // Basket seller fees are rounded per line, so their aggregate may differ
  // from rounding the combined subtotal once (3 × €0.10: €0.03 vs €0.02).
  assert.equal(readPersistedMarketplaceFeeSnapshot({
    ...snapshot,
    type: 'product_basket',
    item_subtotal_cents: 30,
    buyer_fee_cents: 2,
    seller_fee_cents: 3,
    seller_payout_cents: 27,
    payment_amount_cents: 32,
  })?.sellerFeeCents, 3)
})

test('new custom orders snapshot v2 fees while accepted v1 proposals retain 8% seller-only terms', () => {
  const order = {
    id: 'order-123',
    buyer_id: 'buyer-123',
    seller_id: 'seller-456',
    title: 'Custom service',
    notes: 'Agreed scope',
    amount: 100,
    currency: 'EUR',
  }
  const acceptedAt = '2026-12-11T12:00:00.000Z'
  const fees = calculateMarketplaceFeeBreakdown(10_000)
  assert.ok(fees)

  const v2 = buildCustomOrderTermsSnapshot(order, 10_000, acceptedAt, fees)
  assert.deepEqual(v2, {
    order_id: 'order-123',
    buyer_id: 'buyer-123',
    seller_id: 'seller-456',
    title: 'Custom service',
    description: 'Agreed scope',
    amount_cents: 10_000,
    currency: 'EUR',
    fulfilment_type: 'service',
    settlement_terms: v2.settlement_terms,
    accepted_at: acceptedAt,
    version: 2,
    item_subtotal_cents: 10_000,
    buyer_fee_cents: 500,
    seller_fee_cents: 500,
    seller_payout_cents: 9_500,
    buyer_fee_rate_bps: 500,
    seller_fee_rate_bps: 500,
    buyer_total_cents: 10_500,
    fee_policy_version: MARKETPLACE_FEE_POLICY.version,
  })
  assert.equal(customOrderTermsMatch(v2, order, 10_000, acceptedAt), true)
  assert.equal(customOrderTermsMatch({ ...v2, buyer_total_cents: 10_499 }, order, 10_000, acceptedAt), false)

  const v1 = buildCustomOrderTermsSnapshot(order, 10_000, acceptedAt)
  assert.equal(v1.version, 1)
  assert.equal(v1.fee_rate_bps, 800)
  assert.equal(customOrderTermsMatch(v1, order, 10_000, acceptedAt), true)
})

test('basket totals add only the buyer fee to the charge and keep seller proceeds net of seller fee', () => {
  assert.deepEqual(calculateProductBasketTotals(10_000), {
    subtotalCents: 10_000,
    buyerFeeCents: 500,
    sellerFeeCents: 500,
    platformFeeCents: 1_000,
    sellerPayoutCents: 9_500,
    feePolicyVersion: 'marketplace-fixed-5x5-v1',
    totalCents: 10_500,
  })
  assert.throws(() => calculateProductBasketTotals(Number.MAX_SAFE_INTEGER), /Invalid marketplace basket subtotal/)
})

test('product checkout sets the required order type and seller gross excludes the buyer fee', () => {
  assert.match(productCheckoutRoute, /title: product\.title,\s*type: 'product',\s*amount: amountPence,\s*currency: 'EUR'/)
  assert.match(serviceCheckoutRoute, /type: 'service',\s*amount: amountPence,\s*gross_amount: amountPence,\s*currency: 'EUR'/)
  assert.ok(sellerDashboardPage.indexOf('if (order.item_subtotal_cents != null)')
    < sellerDashboardPage.indexOf('if (order.payment_amount_cents != null)'))
})

test('rounds independently on discounted item subtotal and rejects unsafe values', () => {
  assert.equal(calculateMarketplaceFeeBreakdown(199)?.buyerFeeCents, 10)
  assert.equal(calculateMarketplaceFeeBreakdown(199)?.sellerFeeCents, 10)
  assert.equal(calculateMarketplaceFeeBreakdown(10_000)?.sellerFeeCents, 500)
  assert.equal(calculateMarketplaceFeeBreakdown(10_000)?.buyerFeeCents, 500)
  assert.equal(calculateMarketplaceFeeBreakdown(-1), null)
  assert.equal(calculateMarketplaceFeeBreakdown(1.5), null)
  assert.equal(calculateMarketplaceFeeBreakdown(Number.MAX_SAFE_INTEGER), null)
})

test('allocates buyer fees across basket lines exactly and deterministically', () => {
  assert.deepEqual(allocateMarketplaceFeeCents(2, [1, 1, 1]), [1, 1, 0])
  assert.deepEqual(allocateMarketplaceFeeCents(5, [1_000, 2_000]), [2, 3])
  assert.equal(allocateMarketplaceFeeCents(1, [Number.MAX_SAFE_INTEGER, 1]), null)
})

test('refunds the buyer fee pro-rata with half-up integer-cent rounding', () => {
  assert.equal(calculateProRataBuyerFeeRefundCents(500, 10_000, 2_500), 125)
  assert.equal(calculateProRataBuyerFeeRefundCents(1, 3, 1), 0)
  assert.equal(calculateProRataBuyerFeeRefundCents(1, 2, 1), 1)
  assert.equal(calculateProRataBuyerFeeRefundCents(500, 10_000, 20_000), 500)
  assert.equal(calculateProRataBuyerFeeRefundCents(-1, 100, 1), null)
})

test('reverses seller fees only as seller funds are recovered, cumulatively and with caps', () => {
  assert.equal(calculateProRataSellerFeeReversalCents(500, 9_500, 0, 0), 0)
  assert.equal(calculateProRataSellerFeeReversalCents(500, 9_500, 2_500, 0), 132)
  assert.equal(calculateProRataSellerFeeReversalCents(500, 9_500, 5_000, 132), 131)
  assert.equal(calculateProRataSellerFeeReversalCents(500, 9_500, 9_500, 499), 1)
  assert.equal(calculateProRataSellerFeeReversalCents(500, 9_500, 12_000, 0), 500)
  assert.equal(calculateProRataSellerFeeReversalCents(500, 400, 100, 0), null)
  assert.equal(calculateProRataSellerFeeReversalCents(500, 9_500, 100, 501), null)
  assert.equal(calculateProRataSellerFeeReversalCents(500, 9_500, -1, 0), null)
})

test('fee snapshot migration adds nullable order and basket-line snapshots without rewriting legacy rows', () => {
  for (const column of [
    'item_subtotal_cents', 'buyer_fee_cents', 'seller_fee_cents', 'seller_payout_cents',
    'buyer_fee_rate_bps', 'seller_fee_rate_bps', 'fee_policy_version',
  ]) assert.match(feeSnapshotMigration, new RegExp(`add column if not exists ${column}`, 'i'))
  assert.match(feeSnapshotMigration, /orders_marketplace_fee_snapshot_check/)
  assert.match(feeSnapshotMigration, /order_items_marketplace_fee_snapshot_check/)
  assert.match(feeSnapshotMigration, /fee_policy_version is not null and fee_policy_version = 'marketplace-fixed-5x5-v1'/i)
  assert.match(feeSnapshotMigration, /buyer_fee_rate_bps is not null and buyer_fee_rate_bps = 500/i)
  assert.match(feeSnapshotMigration, /payment_amount_cents::bigint = item_subtotal_cents::bigint \+ buyer_fee_cents::bigint/i)
  assert.doesNotMatch(feeSnapshotMigration, /UPDATE\s+public\.(orders|order_items)/i)
})

test('basket PaymentIntent reports the line-rounded seller fee snapshot', () => {
  assert.match(basketCheckoutRoute, /seller_fee_cents:\s*String\(sellerFeeCents\)/)
  assert.match(basketCheckoutRoute, /seller_fee_cents:\s*sellerFeeCents/)
  assert.doesNotMatch(basketCheckoutRoute, /seller_fee_cents:\s*String\(basketFees\.sellerFeeCents\)/)
})

test('legacy direct-wallet marketplace intents fail closed while wallet and event intents remain supported', () => {
  assert.equal(isDirectMarketplacePaymentIntentType('product_purchase'), true)
  assert.equal(isDirectMarketplacePaymentIntentType('service_purchase'), true)
  assert.equal(isDirectMarketplacePaymentIntentType('cart_checkout'), true)
  assert.equal(isDirectMarketplacePaymentIntentType('product_basket'), true)
  assert.equal(isDirectMarketplacePaymentIntentType('custom'), true)
  assert.equal(isDirectMarketplacePaymentIntentType('event_ticket'), false)
  assert.equal(isDirectMarketplacePaymentIntentType('wallet_topup'), false)
  assert.equal(isAllowedDirectPaymentIntentType('event_ticket'), true)
  assert.equal(isAllowedDirectPaymentIntentType('wallet_topup'), true)
  assert.equal(isAllowedDirectPaymentIntentType('unknown_type'), false)
  assert.match(walletPaymentIntentRoute, /isDirectMarketplacePaymentIntentType\(type\)/)
  assert.match(walletPaymentIntentRoute, /marketplace_checkout_required/)
  assert.match(walletPaymentIntentRoute, /isAllowedDirectPaymentIntentType\(type\)/)
  assert.match(walletPaymentIntentRoute, /user_id: user\.id/)
  assert.doesNotMatch(walletPaymentIntentRoute, /user_id: user\.id,\s*\.\.\.metadata/)
  assert.match(walletPaymentIntentRoute, /safeMetadata/)
  assert.doesNotMatch(productDetailPage, /AppleGooglePayButton/)
  assert.doesNotMatch(serviceCheckoutPage, /AppleGooglePayButton/)
})
