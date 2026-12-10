import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const source = async (path) => readFile(new URL(path, import.meta.url), 'utf8')

const [
  directProductCheckout,
  genericSellerCheckout,
  productBasketCheckout,
  stripeWebhook,
  externalRetailerClick,
  cjCompliance,
  cjCatalogue,
  cjSellerIdentity,
  cjPublicProductApi,
  cjCheckout,
  cjProductDetail,
  cjTerms,
  cjPrivacy,
  cjWorkflowMigration,
  cjRefundHelper,
  cjRefundWorker,
  cjRefundCron,
  cjFulfillmentCron,
  cjCatalogueSyncCron,
  vercelConfig,
] = await Promise.all([
  source('../app/api/checkout/product/route.ts'),
  source('../app/api/checkout/route.ts'),
  source('../app/api/checkout/create-payment-intent/route.ts'),
  source('../app/api/webhooks/stripe/route.ts'),
  source('../app/api/external-products/click/route.ts'),
  source('../lib/fulfillment/cj-compliance.ts'),
  source('../lib/fulfillment/cj-catalogue.ts'),
  source('../lib/fulfillment/cj-seller-identity.ts'),
  source('../app/api/products/cj/route.ts'),
  source('../app/api/checkout/cj/route.ts'),
  source('../components/marketplace/CjProductDetail.tsx'),
  source('../app/terms/page.tsx'),
  source('../app/privacy/page.tsx'),
  source('../supabase/migrations/20261124195000_cj_supplier_live_sale_workflow.sql'),
  source('../lib/fulfillment/cj-refunds.ts'),
  source('../lib/fulfillment/cj-refund-worker.ts'),
  source('../app/api/cron/cj-order-refunds/route.ts'),
  source('../app/api/cron/cj-order-fulfillment/route.ts'),
  source('../app/api/cron/cj-catalogue-sync/route.ts'),
  source('../vercel.json'),
])

function sectionBetween(text, start, end) {
  const startIndex = text.indexOf(start)
  assert.notEqual(startIndex, -1, `Missing source section: ${start}`)
  const endIndex = text.indexOf(end, startIndex + start.length)
  assert.notEqual(endIndex, -1, `Missing end of source section: ${end}`)
  return text.slice(startIndex, endIndex)
}

test('seller direct-product checkout preserves manual escrow and the existing 5% fee', () => {
  assert.match(directProductCheckout, /const PRODUCT_FEE_RATE\s*=\s*0\.05/)
  assert.match(directProductCheckout, /status:\s*'pending_escrow'/)
  assert.match(directProductCheckout, /capture_method:\s*'manual'/)
  assert.match(directProductCheckout, /application_fee_amount:\s*feePence/)
  assert.doesNotMatch(directProductCheckout, /CJ_CHECKOUT_TYPE|cj_supplier_product/)
})

test('generic seller checkout preserves manual escrow and configured seller fees', () => {
  assert.match(genericSellerCheckout, /service:\s*0\.08/)
  assert.match(genericSellerCheckout, /product:\s*0\.05/)
  assert.match(genericSellerCheckout, /capture_method:\s*"manual"/)
  assert.match(genericSellerCheckout, /application_fee_amount:\s*platformFeeAmount/)
  assert.doesNotMatch(genericSellerCheckout, /transfer_data:\s*\{/)
})

test('multi-seller basket checkout retains its own fee calculation and immediate-payment path', () => {
  assert.match(productBasketCheckout, /calculateProductBasketTotals\(subtotalCents\)/)
  assert.match(productBasketCheckout, /type:\s*'product_basket'/)
  assert.match(productBasketCheckout, /payment_gateway:\s*gateway/)
  assert.match(productBasketCheckout, /from\('order_items'\)\.insert/)
  assert.match(productBasketCheckout, /automatic_payment_methods:\s*\{\s*enabled:\s*true\s*\}/)
})

test('CJ webhook guards return before existing seller and basket settlement handlers', () => {
  const checkoutCompleted = sectionBetween(
    stripeWebhook,
    'async function handleCheckoutCompleted',
    'async function handleCheckoutExpired',
  )
  const checkoutExpired = sectionBetween(
    stripeWebhook,
    'async function handleCheckoutExpired',
    'async function handlePaymentIntentSucceeded',
  )
  const paymentIntentSucceeded = sectionBetween(
    stripeWebhook,
    'async function handlePaymentIntentSucceeded',
    'async function handlePaymentIntentFailed',
  )
  const paymentIntentFailed = sectionBetween(
    stripeWebhook,
    'async function handlePaymentIntentFailed',
    'async function handleAccountUpdated',
  )

  assert.match(checkoutCompleted, /if \(type === CJ_CHECKOUT_TYPE\)[\s\S]*?return;/)
  assert.ok(checkoutCompleted.indexOf('if (type === CJ_CHECKOUT_TYPE)') < checkoutCompleted.indexOf("type === 'founder_investment'"))
  assert.match(checkoutExpired, /if \(session\.metadata\?\.type === CJ_CHECKOUT_TYPE\)[\s\S]*?return;/)
  assert.match(paymentIntentSucceeded, /if \(type === CJ_CHECKOUT_TYPE\) return;/)
  assert.ok(paymentIntentSucceeded.indexOf('if (type === CJ_CHECKOUT_TYPE)') < paymentIntentSucceeded.indexOf("type === 'product_basket'"))
  assert.match(paymentIntentSucceeded, /stripe\.transfers\.create\(/)
  assert.match(paymentIntentFailed, /if \(paymentIntent\.metadata\?\.type === CJ_CHECKOUT_TYPE\) return\b/)
  assert.ok(paymentIntentFailed.indexOf('if (paymentIntent.metadata?.type === CJ_CHECKOUT_TYPE)') < paymentIntentFailed.indexOf(".from('orders')"))
})

test('external retailer click tracking and FreeTrust referral stripping remain intact', () => {
  assert.match(externalRetailerClick, /stripFreetrustReferralParams\(/)
  assert.match(externalRetailerClick, /from\('external_product_listings'\)/)
  assert.match(externalRetailerClick, /from\('external_product_clicks'\)/)
})

test('CJ consumer-rights, no-IOSS and product-specific return facts precede the payment CTA and are snapshotted', () => {
  const rightsSection = cjProductDetail.indexOf('aria-label="Returns, withdrawal and statutory consumer rights"')
  const paymentCta = cjProductDetail.indexOf('Order with obligation to pay')
  assert.ok(rightsSection >= 0 && paymentCta > rightsSection, 'the fixed rights and return section must appear before the pay CTA')
  assert.match(cjProductDetail, /CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE/)
  assert.match(cjProductDetail, /CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE/)
  assert.match(cjProductDetail, /product\.noIossDisclosure/)
  assert.match(cjProductDetail, /formatCjReturnAddress\(product\.returnAddress\)/)
  assert.match(cjProductDetail, /product\.returnMethod/)
  assert.match(cjProductDetail, /product\.nonPostalReturnCostEstimate/)
  assert.match(cjCheckout, /buildCjStripeCheckoutDisclosure\(returnArrangements, verifiedSellerIdentity\)/)
  assert.match(cjCheckout, /custom_text:[\s\S]*?message:\s*stripeCheckoutDisclosure/)
  assert.match(cjCheckout, /returnArrangements:\s*\{/)
  assert.match(cjCheckout, /stripeCheckoutDisclosure,/)
  assert.doesNotMatch(cjCheckout, /returns_conditions|returns_procedure|return_costs|defect_remedy_terms/)
  for (const disclosure of [
    'CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE',
    'CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE',
    'CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE',
    'CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE',
  ]) assert.ok(cjTerms.includes(disclosure), `Terms must reuse fixed disclosure ${disclosure}`)
  assert.match(cjTerms, /you may exercise a right by any clear statement/)
  assert.match(cjTerms, /any required estimate for goods that cannot normally be returned by post/)
})

test('database return-arrangement gate explicitly rejects missing route, payer, and required estimate basis', () => {
  const returnsFunction = sectionBetween(
    cjWorkflowMigration,
    'create or replace function public.cj_product_returns_arrangements_complete(p_evidence jsonb)',
    'revoke all on function public.cj_product_returns_arrangements_complete(jsonb)',
  )
  assert.match(returnsFunction, /coalesce\(p_evidence->>'returnMethod',\s*''\)\s+not in\s*\('postal', 'courier', 'collection'\)/)
  assert.match(returnsFunction, /coalesce\(v_cost_payer,\s*''\)\s+not in\s*\('consumer', 'trader'\)/)
  assert.match(returnsFunction, /coalesce\(v_estimate->>'basis',\s*''\)\s+not in\s*\('estimate', 'maximum'\)/)
  assert.match(cjWorkflowMigration, /withdrawal_period_days is not null\s+and withdrawal_period_days = 14/)
})

test('CRO seller identity is verified live for both public catalogue reads and checkout', () => {
  assert.match(cjSellerIdentity, /https:\/\/opendata\.cro\.ie\/api\/3\/action\/datastore_search/)
  assert.match(cjSellerIdentity, /3fef41bc-b8f4-4b10-8434-ce51c29b1bba/)
  assert.match(cjSellerIdentity, /company_num/)
  assert.match(cjSellerIdentity, /company_status/)
  assert.match(cjSellerIdentity, /company_address_1[\s\S]*company_address_4[\s\S]*eircode/)
  assert.match(cjSellerIdentity, /total_was_estimated !== false/)
  assert.match(cjSellerIdentity, /cache:\s*'no-store'/)
  assert.doesNotMatch(cjSellerIdentity, /Gurranes|Innishannon|T12DN79/i, 'the registered address must come from the live CRO response')
  assert.match(cjCatalogue, /await verifyCjSellerIdentity\(\)/)
  assert.match(cjCatalogue, /sellerRegisteredAddress:\s*verifiedSellerIdentity\.registeredAddress/)
  assert.match(cjPublicProductApi, /listPublicCjProducts/)
  assert.match(cjCheckout, /await verifyCjSellerIdentity\(\)/)
  assert.match(cjCheckout, /isPublicCjProduct\(product, verifiedSellerIdentity\)/)
  assert.match(cjCheckout, /registeredAddress:\s*verifiedSellerIdentity\.registeredAddress/)
  assert.match(cjTerms, /Airpal Technology Limited trading as FreeTrust/)
  assert.match(cjPrivacy, /Airpal Technology Limited trading as FreeTrust/)
  assert.match(cjTerms, /verifyCjSellerIdentity\(\)/)
  assert.match(cjPrivacy, /verifyCjSellerIdentity\(\)/)
  assert.doesNotMatch(cjWorkflowMigration, /\band false\b/)
  assert.doesNotMatch(cjWorkflowMigration, /seller_identity_evidence_reference|seller_relationship_evidence_reference|seller_identity_verified_at|seller_identity_verified_by/i)
})

test('CJ refunds have a bounded CJ-only worker/notice cron and exact-true runtime gate', () => {
  assert.match(cjRefundCron, /CJ_REFUND_AUTOMATION_ENABLED !== 'true'/)
  assert.ok(cjRefundCron.indexOf("CJ_REFUND_AUTOMATION_ENABLED !== 'true'") < cjRefundCron.indexOf('createAdminClient()'))
  assert.match(cjRefundCron, /claim_cj_supplier_refunds/)
  assert.match(cjRefundCron, /claim_cj_supplier_refund_notices/)
  assert.match(cjRefundCron, /from\('cj_supplier_orders'\)/)
  assert.doesNotMatch(cjRefundCron, /from\('orders'\)/)
  assert.match(cjRefundWorker, /cjRefundRetryDelayMs/)
  assert.match(cjRefundWorker, /status:\s*'reconciliation_required'/)
  assert.match(cjRefundWorker, /refund_notice_status:\s*'sent'/)
  assert.match(cjRefundHelper, /idempotencyKey:\s*`cj-supplier-full-refund-\$\{order\.id\}`/)
  assert.match(cjRefundHelper, /refunds\.retrieve\(order\.stripe_refund_id\)/)
  assert.match(cjWorkflowMigration, /refund_attempts between 0 and 4/)
  assert.match(cjWorkflowMigration, /refund_notice_attempts between 0 and 4/)
})

test('CJ catalogue sync cron is exact-true opt-in and cannot mutate rows while disabled', () => {
  assert.match(cjCatalogueSyncCron, /isCjCatalogueSyncEnabled\(\)/)
  assert.match(cjCatalogueSyncCron, /cj_catalogue_sync_disabled/)
  assert.ok(cjCatalogueSyncCron.indexOf('isCjCatalogueSyncEnabled()') < cjCatalogueSyncCron.indexOf('createAdminClient()'))
  assert.match(cjCatalogue, /CJ_REFUND_AUTOMATION_ENABLED === 'true'/)
  assert.match(cjCatalogue, /CJ_CATALOGUE_SYNC_ENABLED === 'true'/)
})

test('CJ fulfillment cron requires the live-order gates before database access', () => {
  assert.match(cjFulfillmentCron, /isCjLiveOrderProcessingEnabled\(\)/)
  assert.ok(cjFulfillmentCron.indexOf('if (!isCjLiveOrderProcessingEnabled())') < cjFulfillmentCron.indexOf('createAdminClient()'))
})

test('CJ automation routes remain unscheduled in Vercel until explicit approval', () => {
  assert.doesNotMatch(vercelConfig, /"path":\s*"\/api\/cron\/cj-(?:order-fulfillment|order-refunds|catalogue-sync)"/)
})

test('CJ automation handlers require the configured CRON_SECRET bearer token', () => {
  for (const route of [cjFulfillmentCron, cjRefundCron, cjCatalogueSyncCron]) {
    assert.ok(route.includes('const secret = process.env.CRON_SECRET'))
    assert.ok(route.includes("if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`)"))
  }
})
