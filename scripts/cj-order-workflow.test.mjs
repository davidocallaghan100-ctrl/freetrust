import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true }
    if (specifier.startsWith('@/')) {
      const target = fileURLToPath(new URL(`../${specifier.slice(2)}.ts`, import.meta.url))
      return nextResolve(target, context)
    }
    if (specifier.startsWith('.') && !/\.[^/]+$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  parseCjSupplierSnapshot,
  processClaimedCjSupplierOrder,
} = await import('../lib/fulfillment/cj-order-processor.ts')
const {
  isCjCatalogueSyncEnabled,
  isCjLiveOrderProcessingEnabled,
  isCjRefundAutomationEnabled,
  isPublicCjProduct,
  listPublicCjProducts,
  importCjProductAsDraft,
} = await import('../lib/fulfillment/cj-catalogue.ts')
const {
  buildCjStripeCheckoutDisclosure,
  CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE,
  CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE,
  CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE,
  CJ_NO_IOSS_DISCLOSURE,
  CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE,
  CJ_STRIPE_CHECKOUT_TEXT_MAX_CHARS,
  CJ_SELLER_IDENTITY_GATE_REASON,
  hasContradictoryCjReturnCopy,
  hasCjPublicSaleDisclosures,
  parseCjProductReturnsArrangementEvidence,
} = await import('../lib/fulfillment/cj-compliance.ts')
const { verifyCjSellerIdentity } = await import('../lib/fulfillment/cj-seller-identity.ts')
const {
  decryptCjRecipient,
  encryptCjRecipient,
  isCjRecipientEncryptionConfigured,
} = await import('../lib/fulfillment/cj-recipient-crypto.ts')
const { syncCjCatalogueEntry } = await import('../lib/fulfillment/cj-catalogue-sync.ts')
const {
  CJ_CHECKOUT_TYPE,
  recordCjCheckoutCompleted,
  recordCjCheckoutExpired,
} = await import('../lib/fulfillment/cj-webhook.ts')

const FIXED_NOW = new Date('2026-11-24T20:00:00.000Z')

const TEST_VERIFIED_SELLER_IDENTITY = await verifyCjSellerIdentity(async () => new Response(JSON.stringify({
  success: true,
  result: {
    total: 1,
    total_was_estimated: false,
    records: [{
      company_num: 772361,
      company_name: 'AIRPAL TECHNOLOGY LIMITED',
      company_status: 'Normal ',
      company_address_1: 'GURRANES',
      company_address_2: null,
      company_address_3: null,
      company_address_4: 'INNISHANNON,CORK',
      eircode: 'T12DN79',
    }],
  },
}), { status: 200, headers: { 'content-type': 'application/json' } }))
assert.ok(TEST_VERIFIED_SELLER_IDENTITY, 'mocked official CRO fixture should verify')

const TEST_RETURN_ARRANGEMENTS = {
  schemaVersion: 1,
  returnAddress: {
    recipient: 'FreeTrust Returns',
    addressLines: ['Unit 4', 'Dublin Road'],
    locality: 'Dublin',
    administrativeArea: 'Dublin',
    postalCode: 'D02 X285',
    countryCode: 'IE',
  },
  returnMethod: 'postal',
  normallyReturnableByPost: true,
  changeOfMindReturnCostPayer: 'consumer',
  nonPostalReturnCostEstimate: null,
  evidenceReferences: ['https://supplier.example.test/returns'],
  assessment: 'The supplier return instructions and destination were checked for this exact product variant.',
}

const TEST_PRODUCT_COMPLIANCE_EVIDENCE = {
  schemaVersion: 1,
  manufacturerName: 'Verified Manufacturer GmbH',
  manufacturerCountryCode: 'DE',
  manufacturerEvidenceReference: 'https://manufacturer.example.test/about',
  responsiblePersonRole: 'manufacturer',
  responsiblePersonName: 'Verified Manufacturer GmbH',
  responsiblePersonEvidenceReference: 'https://manufacturer.example.test/about',
  responsiblePersonNotApplicableReason: null,
  productEvidenceReferences: ['https://manufacturer.example.test/product'],
  categoryRuleReference: 'https://europa.eu/youreurope/business/product-rules-compliance/general-product-compliance/index_en.htm',
  categoryAssessment: 'Reviewed applicable product category rules and recorded the exact requirements for this item.',
  ceMarkingApplicability: 'not_required',
  ceEvidenceReference: null,
  ceNotRequiredReason: 'This product category does not require CE marking under the reviewed rules.',
  safetyInformationApplicability: 'not_required',
  safetyInformationLanguage: null,
  safetyInformationEvidenceReference: null,
  safetyInformationNotRequiredReason: 'No category-specific safety information is required for this item.',
  additionalRequirements: [],
}

function snapshot(overrides = {}) {
  return {
    snapshotVersion: 1,
    title: 'Verified product',
    variantLabel: 'Blue',
    imageUrl: 'https://cdn.example.test/product.jpg',
    retailPriceEurCents: 1000,
    logisticsName: 'DE to IE',
    shippingEstimate: '8–15 days',
    cjProductId: 'product-1',
    cjVariantId: 'variant-1',
    cjVariantSku: 'SKU-1',
    sourceCountryCode: 'DE',
    supplierUnitCostUsdCents: 500,
    shippingCostUsdCents: 200,
    landedCostEurCents: 630,
    fxUsdToEurRate: 0.9,
    maxSupplierPaymentUsdCents: 1200,
    customsPolicy: 'no_ioss_buyer_responsible',
    ...overrides,
  }
}

function order(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    buyer_id: '22222222-2222-4222-8222-222222222222',
    catalogue_id: '33333333-3333-4333-8333-333333333333',
    cj_order_number: 'FTCJ1234567890',
    stripe_session_id: 'cs_test_cj_1',
    stripe_payment_intent_id: 'pi_test_cj_1',
    amount_cents: 1000,
    currency: 'eur',
    status: 'processing',
    cj_step: 'ready_to_create',
    cj_claim_token: 'claim-token-1',
    cj_claim_attempts: 1,
    cj_order_id: null,
    cj_shipment_order_id: null,
    cj_parent_order_id: null,
    cj_pay_id: null,
    cj_supplier_payment_usd_cents: null,
    recipient_ciphertext: 'encrypted-recipient',
    paid_at: '2026-11-24T19:55:00.000Z',
    catalogue_snapshot: snapshot(),
    ...overrides,
  }
}

function recipient() {
  return {
    name: 'Test Recipient',
    address1: '1 Test Street',
    address2: '',
    city: 'Dublin',
    province: '',
    county: 'Dublin',
    postalCode: 'D02 X285',
    countryCode: 'IE',
    phone: '+353871234567',
    email: 'buyer@example.test',
  }
}

function fakeClient(overrides = {}) {
  const calls = { details: 0, inventory: 0, freight: 0, create: [], addCart: 0, confirm: 0, parent: 0, pay: [], detail: [] }
  const client = {
    async getProductDetails() {
      calls.details += 1
      return {
        pid: 'product-1',
        productNameEn: 'Verified product',
        saleStatus: 3,
        packingWeight: 120,
        productProEnSet: ['GENERAL'],
        variants: [{ vid: 'variant-1', variantSku: 'SKU-1', variantNameEn: 'Blue', variantSellPrice: 5, variantWeight: 100, variantVolume: 60000 }],
      }
    },
    async getProductInventory() {
      calls.inventory += 1
      return { variantInventories: [{ vid: 'variant-1', inventory: [{ countryCode: 'DE', verifiedWarehouse: 1, cjInventory: 7 }] }] }
    },
    async calculateFreight() {
      calls.freight += 1
      return [{ option: { enName: 'DE to IE' }, totalPostageFee: 2 }]
    },
    async createOrderV3(input) {
      calls.create.push(input)
      return { orderId: 'cj-order-1', orderNumber: input.orderNumber, orderStatus: 'CREATED' }
    },
    async addOrderToCart() {
      calls.addCart += 1
      return { successCount: 1 }
    },
    async confirmOrderCart() {
      calls.confirm += 1
      return { shipmentsId: 'shipment-1', submitSuccess: true }
    },
    async saveGenerateParentOrder() {
      calls.parent += 1
      return { payId: 'pay-1', parentOrderId: 'parent-1', payableAmountUsdCents: 700 }
    },
    async payBalanceV2(shipmentId, payId) {
      calls.pay.push({ shipmentId, payId })
    },
    async getOrderDetail(reference) {
      calls.detail.push(reference)
      return { orderId: 'cj-order-1', orderNumber: reference, shipmentOrderId: 'shipment-1', orderStatus: 'PROCESSING' }
    },
    calls,
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key === 'calls') continue
    if (typeof value === 'function') client[key] = value
    else client[key] = async (...args) => {
      calls[key] += 1
      return value
    }
  }
  return client
}

function processorDependencies(currentOrder, client, extra = {}) {
  const updates = []
  return {
    updates,
    deps: {
      client,
      liveEnabled: true,
      decryptRecipient: () => recipient(),
      now: () => FIXED_NOW,
      updateOrder: async (orderId, claimToken, update) => {
        assert.equal(orderId, currentOrder.id)
        assert.equal(claimToken, currentOrder.cj_claim_token)
        updates.push({ ...update })
        Object.assign(currentOrder, update)
      },
      ...extra,
    },
  }
}

test('CJ order snapshot parser rejects partial/malformed supplier facts', () => {
  assert.equal(parseCjSupplierSnapshot(snapshot())?.cjVariantId, 'variant-1')
  assert.equal(parseCjSupplierSnapshot(snapshot({ fxUsdToEurRate: 0 })), null)
  assert.equal(parseCjSupplierSnapshot(snapshot({ customsPolicy: 'ioss_declared_by_seller' })), null)
})

test('return-arrangement parser fails closed when route, payer, or a required non-postal estimate basis is missing', () => {
  assert.ok(parseCjProductReturnsArrangementEvidence(TEST_RETURN_ARRANGEMENTS))
  assert.equal(parseCjProductReturnsArrangementEvidence({ ...TEST_RETURN_ARRANGEMENTS, returnMethod: null }), null)
  assert.equal(parseCjProductReturnsArrangementEvidence({ ...TEST_RETURN_ARRANGEMENTS, changeOfMindReturnCostPayer: null }), null)

  const nonPostalConsumerReturn = {
    ...TEST_RETURN_ARRANGEMENTS,
    returnMethod: 'courier',
    normallyReturnableByPost: false,
    nonPostalReturnCostEstimate: { amountEurCents: 3900, basis: 'estimate' },
  }
  assert.deepEqual(
    parseCjProductReturnsArrangementEvidence(nonPostalConsumerReturn)?.nonPostalReturnCostEstimate,
    { amountEurCents: 3900, basis: 'estimate' },
  )
  assert.equal(parseCjProductReturnsArrangementEvidence({
    ...nonPostalConsumerReturn,
    nonPostalReturnCostEstimate: { amountEurCents: 3900 },
  }), null)
  assert.equal(parseCjProductReturnsArrangementEvidence({
    ...TEST_RETURN_ARRANGEMENTS,
    assessment: 'TBD — supplier has not confirmed the route yet.',
  }), null)
})

test('fixed Stripe pre-payment disclosure fits Checkout and includes seller, statutory rights, return facts and no-IOSS', () => {
  const arrangements = {
    ...TEST_RETURN_ARRANGEMENTS,
    returnMethod: 'courier',
    normallyReturnableByPost: false,
    nonPostalReturnCostEstimate: { amountEurCents: 3900, basis: 'estimate' },
  }
  const message = buildCjStripeCheckoutDisclosure(arrangements, TEST_VERIFIED_SELLER_IDENTITY)
  assert.ok(message, 'a complete, ordinary return arrangement must produce Checkout copy')
  assert.ok(message.length <= CJ_STRIPE_CHECKOUT_TEXT_MAX_CHARS)
  assert.match(message, /Airpal Technology Limited trading as FreeTrust/)
  assert.match(message, /registered office:/)
  assert.match(message, /No IOSS:/)
  assert.match(message, /14 days/)
  assert.match(message, /least-cost standard delivery/)
  assert.match(message, /qualifying 30-day termination/)
  assert.match(message, /email not exclusive/)
  assert.match(message, /Return to FreeTrust Returns, Unit 4, Dublin Road, Dublin, Dublin, D02 X285, IE via courier/)
  assert.match(message, /Not normally returnable by post/)
  assert.match(message, /Estimated direct non-postal return cost to you: €39\.00/)
  assert.match(message, /You pay direct change-of-mind return costs only if disclosed before contract/)

  assert.match(CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE, /14 days from the day you receive the goods/)
  assert.match(CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE, /direct change-of-mind return costs/)
  assert.match(CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE, /qualifying 30-day short-term right/)
  assert.match(CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE, /not the exclusive way/)
  assert.match(CJ_NO_IOSS_DISCLOSURE, /import VAT, customs duties/)
})

test('contradictory product copy is rejected before the 14-day disclosure can be used', () => {
  assert.equal(hasContradictoryCjReturnCopy({ title: 'No returns' }), true)
  assert.equal(hasContradictoryCjReturnCopy({ product_characteristics: 'All sales are final.' }), true)
  assert.equal(hasContradictoryCjReturnCopy({ delivery_disclosure: 'You must request a return within 7 days.' }), true)
  assert.equal(hasContradictoryCjReturnCopy({ product_characteristics: 'A blue ceramic storage jar.' }), false)
})

test('public-sale disclosure gate requires reviewed return facts and rejects missing fields or conflicting product claims', () => {
  const fields = {
    legal_product_category: 'Home goods',
    product_characteristics: 'A household storage container with documented materials.',
    title: 'Verified product',
    variant_label: 'Blue',
    category: 'Home goods',
    seller_legal_name: TEST_VERIFIED_SELLER_IDENTITY.legalName,
    seller_display_name: TEST_VERIFIED_SELLER_IDENTITY.displayName,
    seller_registered_address: TEST_VERIFIED_SELLER_IDENTITY.registeredAddress,
    seller_contact_email: 'hello@freetrust.co',
    delivery_disclosure: 'Delivery is available in Ireland using the stated supplier route.',
    price_and_charges_disclosure: 'EUR total shown; disclosed import charges may apply.',
    withdrawal_period_days: 14,
    shipping_estimate: '8–15 days (supplier estimate; not guaranteed)',
    returns_arrangements_evidence: TEST_RETURN_ARRANGEMENTS,
    returns_arrangements_verified_at: FIXED_NOW.toISOString(),
    returns_arrangements_verified_by: '22222222-2222-4222-8222-222222222222',
  }

  assert.equal(hasCjPublicSaleDisclosures(fields, TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), true)
  assert.equal(hasCjPublicSaleDisclosures({
    ...fields,
    returns_arrangements_evidence: { ...TEST_RETURN_ARRANGEMENTS, returnMethod: null },
  }, TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
  assert.equal(hasCjPublicSaleDisclosures({
    ...fields,
    returns_arrangements_evidence: { ...TEST_RETURN_ARRANGEMENTS, changeOfMindReturnCostPayer: null },
  }, TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
  assert.equal(hasCjPublicSaleDisclosures({
    ...fields,
    returns_arrangements_verified_by: null,
  }, TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
  assert.equal(hasCjPublicSaleDisclosures({
    ...fields,
    title: 'No returns',
  }, TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
})

test('live CJ processing stays disabled unless refund automation and all other operational gates are configured', () => {
  const keys = [
    'CJ_LIVE_SALE_ENABLED', 'CJ_LIVE_ORDER_SUBMISSION_ENABLED', 'CJ_API_KEY',
    'CJ_REFUND_AUTOMATION_ENABLED', 'CJ_CATALOGUE_SYNC_ENABLED', 'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET', 'CRON_SECRET', 'CJ_RECIPIENT_ENCRYPTION_KEY',
  ]
  const previous = new Map(keys.map((key) => [key, process.env[key]]))
  try {
    for (const key of keys) process.env[key] = 'test-value'
    process.env.CJ_LIVE_SALE_ENABLED = 'true'
    process.env.CJ_LIVE_ORDER_SUBMISSION_ENABLED = 'true'
    process.env.CJ_RECIPIENT_ENCRYPTION_KEY = 'not-a-usable-key'
    process.env.CJ_REFUND_AUTOMATION_ENABLED = 'false'
    process.env.CJ_CATALOGUE_SYNC_ENABLED = 'false'
    assert.equal(isCjRecipientEncryptionConfigured(), false)
    assert.equal(isCjRefundAutomationEnabled(), false)
    assert.equal(isCjCatalogueSyncEnabled(), false)
    assert.equal(isCjLiveOrderProcessingEnabled(), false)

    process.env.CJ_RECIPIENT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
    process.env.CJ_REFUND_AUTOMATION_ENABLED = 'true'
    assert.equal(isCjRecipientEncryptionConfigured(), true)
    assert.equal(isCjRefundAutomationEnabled(), true)
    assert.equal(isCjLiveOrderProcessingEnabled(), true)
    process.env.CJ_CATALOGUE_SYNC_ENABLED = 'true'
    assert.equal(isCjCatalogueSyncEnabled(), true)
    process.env.CRON_SECRET = ''
    assert.equal(isCjLiveOrderProcessingEnabled(), false)
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('CJ recipient addresses are encrypted at rest and restricted to Ireland', () => {
  const key = 'CJ_RECIPIENT_ENCRYPTION_KEY'
  const previous = process.env[key]
  process.env[key] = Buffer.alloc(32, 13).toString('base64')
  try {
    const encrypted = encryptCjRecipient(recipient())
    assert.equal(encrypted.includes('1 Test Street'), false)
    assert.deepEqual(decryptCjRecipient(encrypted), recipient())
    assert.throws(() => encryptCjRecipient({ ...recipient(), countryCode: 'GB' }), /destination must be Ireland/i)
  } finally {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
})

test('disabled live-order gate prevents every CJ call and database update', async () => {
  const currentOrder = order()
  const client = fakeClient()
  const { deps, updates } = processorDependencies(currentOrder, client, { liveEnabled: false })
  const result = await processClaimedCjSupplierOrder(currentOrder, deps)
  assert.equal(result.status, 'skipped')
  assert.equal(client.calls.details, 0)
  assert.equal(client.calls.create.length, 0)
  assert.equal(updates.length, 0)
})

test('under-margin paid snapshot is quarantined before any CJ supplier call', async () => {
  const currentOrder = order({
    amount_cents: 780,
    catalogue_snapshot: snapshot({ retailPriceEurCents: 780 }),
  })
  const client = fakeClient()
  const { deps } = processorDependencies(currentOrder, client)

  const result = await processClaimedCjSupplierOrder(currentOrder, deps)

  assert.equal(result.status, 'refund_required')
  assert.equal(result.reason, 'paid_order_margin_invalid')
  assert.equal(currentOrder.last_error_code, 'paid_order_margin_invalid')
  assert.equal(client.calls.details, 0)
  assert.equal(client.calls.create.length, 0)
  assert.equal(client.calls.pay.length, 0)
})

test('paid CJ order is revalidated against exact product, verified variant stock, and Ireland freight before create', async () => {
  const currentOrder = order()
  const client = fakeClient()
  const { deps, updates } = processorDependencies(currentOrder, client)
  const result = await processClaimedCjSupplierOrder(currentOrder, deps)
  assert.deepEqual(result, { orderId: currentOrder.id, status: 'paid', step: 'order_created' })
  assert.equal(client.calls.details, 1)
  assert.equal(client.calls.inventory, 1)
  assert.equal(client.calls.freight, 1)
  assert.equal(client.calls.create.length, 1)
  assert.equal(client.calls.create[0].shippingCustomerName, 'Test Recipient')
  assert.equal(client.calls.create[0].fromCountryCode, 'DE')
  assert.deepEqual(updates.map((update) => update.cj_step), ['create_started', 'order_created'])
  assert.equal(updates[0].status, undefined)
})

test('out-of-stock CJ order is marked refund-required without supplier order creation', async () => {
  const currentOrder = order()
  const client = fakeClient({
    async getProductInventory() {
      this.calls.inventory += 1
      return { variantInventories: [{ vid: 'variant-1', inventory: [{ countryCode: 'DE', verifiedWarehouse: 1, cjInventory: 0 }] }] }
    },
  })
  const { deps } = processorDependencies(currentOrder, client)
  const result = await processClaimedCjSupplierOrder(currentOrder, deps)
  assert.equal(result.status, 'refund_required')
  assert.equal(result.reason, 'supplier_stock_or_variant_changed')
  assert.equal(currentOrder.last_error_code, 'supplier_stock_or_variant_changed')
  assert.equal(client.calls.create.length, 0)
  assert.equal(client.calls.freight, 0)
})

test('uncertain CJ create retry reconciles by order number and never submits a duplicate', async () => {
  const currentOrder = order({ cj_step: 'create_started' })
  const client = fakeClient()
  const { deps } = processorDependencies(currentOrder, client)
  const result = await processClaimedCjSupplierOrder(currentOrder, deps)
  assert.equal(result.status, 'paid')
  assert.equal(result.step, 'order_created')
  assert.deepEqual(client.calls.detail, [currentOrder.cj_order_number])
  assert.equal(client.calls.create.length, 0)
  assert.equal(currentOrder.cj_order_id, 'cj-order-1')
})

test('ambiguous supplier cart state is reconciled instead of repeating Add Cart', async () => {
  const currentOrder = order({ cj_step: 'cart_started', cj_order_id: 'cj-order-1' })
  const client = fakeClient()
  const { deps } = processorDependencies(currentOrder, client)
  const result = await processClaimedCjSupplierOrder(currentOrder, deps)
  assert.equal(result.status, 'reconciliation_required')
  assert.equal(client.calls.addCart, 0)
  assert.equal(currentOrder.last_error_code, 'supplier_cart_reconciliation_required')
})

test('supplier payment exceeding either approved cap never calls the CJ balance debit endpoint', async () => {
  const currentOrder = order({
    cj_step: 'parent_generated',
    cj_shipment_order_id: 'shipment-1',
    cj_pay_id: 'pay-1',
    cj_supplier_payment_usd_cents: 1201,
  })
  const client = fakeClient()
  const { deps } = processorDependencies(currentOrder, client)
  const result = await processClaimedCjSupplierOrder(currentOrder, deps)
  assert.equal(result.status, 'refund_required')
  assert.equal(client.calls.pay.length, 0)
  assert.equal(currentOrder.last_error_code, 'supplier_payment_exceeds_approved_cap')
})

test('successful supplier payment uses the persisted shipment/pay ID once and completes the CJ-only order', async () => {
  const currentOrder = order({
    cj_step: 'parent_generated',
    cj_shipment_order_id: 'shipment-1',
    cj_pay_id: 'pay-1',
    cj_supplier_payment_usd_cents: 700,
  })
  const client = fakeClient()
  const { deps, updates } = processorDependencies(currentOrder, client)
  const result = await processClaimedCjSupplierOrder(currentOrder, deps)
  assert.equal(result.status, 'fulfilled')
  assert.equal(result.step, 'submitted')
  assert.deepEqual(client.calls.pay, [{ shipmentId: 'shipment-1', payId: 'pay-1' }])
  assert.deepEqual(updates.map((update) => update.cj_step), ['payment_started', 'submitted'])
  assert.equal(currentOrder.status, 'fulfilled')
  assert.equal(currentOrder.cj_claim_token, null)
})

test('a retry at payment_started never pays CJ again', async () => {
  const currentOrder = order({ cj_step: 'payment_started', cj_shipment_order_id: 'shipment-1', cj_pay_id: 'pay-1' })
  const client = fakeClient()
  const { deps } = processorDependencies(currentOrder, client)
  const result = await processClaimedCjSupplierOrder(currentOrder, deps)
  assert.equal(result.status, 'reconciliation_required')
  assert.equal(client.calls.pay.length, 0)
})

function syncRow(overrides = {}) {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    cj_product_id: 'product-1',
    cj_variant_id: 'variant-1',
    cj_variant_sku: 'SKU-1',
    title: 'Verified product',
    variant_label: 'Blue',
    image_url: 'https://cdn.example.test/product.jpg',
    category: null,
    supplier_unit_cost_usd_cents: 500,
    shipping_cost_usd_cents: 200,
    landed_cost_eur_cents: 630,
    retail_price_eur_cents: 700,
    verified_stock: 7,
    source_country_code: 'DE',
    destination_country_code: 'IE',
    logistics_name: 'DE to IE',
    inventory_checked_at: '2026-11-24T19:00:00.000Z',
    shipping_checked_at: '2026-11-24T19:00:00.000Z',
    tax_policy_approved: true,
    compliance_approved: true,
    returns_policy_approved: true,
    pricing_approved: true,
    status: 'active',
    is_public: true,
    supplier_snapshot: {},
    fx_usd_to_eur_rate: 0.9,
    max_supplier_payment_usd_cents: 900,
    stock_auto_restore_eligible: false,
    shipping_estimate: '8–15 days',
    ...overrides,
  }
}

function completePublicSaleRow(overrides = {}) {
  return syncRow({
    category: 'Home goods',
    retail_price_eur_cents: 800,
    legal_product_category: 'Home goods',
    product_characteristics: 'A household storage container with documented materials.',
    seller_legal_name: TEST_VERIFIED_SELLER_IDENTITY.legalName,
    seller_display_name: TEST_VERIFIED_SELLER_IDENTITY.displayName,
    seller_registered_address: TEST_VERIFIED_SELLER_IDENTITY.registeredAddress,
    seller_contact_email: 'hello@freetrust.co',
    delivery_disclosure: 'Delivery is available in Ireland using the stated supplier route.',
    price_and_charges_disclosure: 'EUR total shown; disclosed import charges may apply.',
    withdrawal_period_days: 14,
    returns_arrangements_evidence: TEST_RETURN_ARRANGEMENTS,
    returns_arrangements_verified_at: FIXED_NOW.toISOString(),
    returns_arrangements_verified_by: '22222222-2222-4222-8222-222222222222',
    product_compliance_evidence: TEST_PRODUCT_COMPLIANCE_EVIDENCE,
    product_evidence_verified_at: FIXED_NOW.toISOString(),
    product_evidence_verified_by: '22222222-2222-4222-8222-222222222222',
    ...overrides,
  })
}

test('public CJ catalogue paginates all currently eligible products', async () => {
  const keys = [
    'CJ_LIVE_SALE_ENABLED', 'CJ_LIVE_ORDER_SUBMISSION_ENABLED', 'CJ_REFUND_AUTOMATION_ENABLED',
    'CJ_API_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'CRON_SECRET', 'CJ_RECIPIENT_ENCRYPTION_KEY',
  ]
  const previous = new Map(keys.map((key) => [key, process.env[key]]))
  for (const key of keys) process.env[key] = 'test-value'
  process.env.CJ_LIVE_SALE_ENABLED = 'true'
  process.env.CJ_LIVE_ORDER_SUBMISSION_ENABLED = 'true'
  process.env.CJ_REFUND_AUTOMATION_ENABLED = 'true'
  process.env.CJ_RECIPIENT_ENCRYPTION_KEY = Buffer.alloc(32, 21).toString('base64')

  const rows = Array.from({ length: 260 }, (_, index) => completePublicSaleRow({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  }))
  const ranges = []
  const admin = {
    from(table) {
      assert.equal(table, 'cj_supplier_catalogue')
      const query = {
        select() { return this },
        eq() { return this },
        gt() { return this },
        gte() { return this },
        order() { return this },
        range(from, to) {
          ranges.push([from, to])
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null })
        },
      }
      return query
    },
  }

  try {
    const products = await listPublicCjProducts(admin, FIXED_NOW.getTime(), async () => TEST_VERIFIED_SELLER_IDENTITY)
    assert.equal(products.length, 260)
    assert.deepEqual(ranges, [[0, 249], [250, 499]])
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('public product gate accepts only complete evidence with a Checkout disclosure under Stripe limits', () => {
  assert.equal(isPublicCjProduct(completePublicSaleRow(), TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), true)
  assert.equal(isPublicCjProduct(completePublicSaleRow({ returns_arrangements_evidence: null }), TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
  assert.equal(isPublicCjProduct(completePublicSaleRow({ returns_arrangements_verified_by: null }), TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)

  const oversizedAddress = {
    ...TEST_RETURN_ARRANGEMENTS,
    returnAddress: {
      ...TEST_RETURN_ARRANGEMENTS.returnAddress,
      recipient: 'R'.repeat(200),
      addressLines: ['A'.repeat(200), 'B'.repeat(200), 'C'.repeat(200)],
      locality: 'L'.repeat(120),
      administrativeArea: 'A'.repeat(120),
      postalCode: 'P'.repeat(32),
    },
  }
  assert.equal(isPublicCjProduct(completePublicSaleRow({ returns_arrangements_evidence: oversizedAddress }), TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
})

test('public CJ listing stays closed when database claims and URLs do not match a live verified CRO identity', () => {
  const previousIossNumber = process.env.CJ_IOSS_NUMBER
  try {
    delete process.env.CJ_IOSS_NUMBER
    const claimedIdentity = syncRow({
      seller_legal_name: 'Airpal Technology Limited',
      seller_display_name: 'FreeTrust',
      seller_registered_address: '1 Claimed Street, Dublin, Ireland',
      seller_contact_email: 'hello@freetrust.co',
      seller_identity_evidence_reference: 'https://example.test/identity-proof',
      seller_relationship_evidence_reference: 'https://example.test/relationship-proof',
      seller_identity_verified_at: FIXED_NOW.toISOString(),
      seller_identity_verified_by: '22222222-2222-4222-8222-222222222222',
      seller_identity_api_verified: true,
      seller_identity_api_source: 'official_registry',
      seller_identity_api_response_url: 'https://example.test/api/response',
    })
    assert.equal(hasCjPublicSaleDisclosures(claimedIdentity, null, FIXED_NOW.getTime()), false)
    assert.equal(hasCjPublicSaleDisclosures(claimedIdentity, TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
    assert.equal(isPublicCjProduct(claimedIdentity, null, FIXED_NOW.getTime()), false)
    assert.equal(isPublicCjProduct(claimedIdentity, TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
    assert.equal(isPublicCjProduct(syncRow(), TEST_VERIFIED_SELLER_IDENTITY, FIXED_NOW.getTime()), false)
    assert.equal(isPublicCjProduct(syncRow({ tax_policy_approved: false }), TEST_VERIFIED_SELLER_IDENTITY), false)
    assert.equal(isPublicCjProduct(syncRow({ source_country_code: 'ie' }), TEST_VERIFIED_SELLER_IDENTITY), false)
  } finally {
    if (previousIossNumber !== undefined) process.env.CJ_IOSS_NUMBER = previousIossNumber
  }
})

function syncClient(overrides = {}) {
  const calls = { freight: 0 }
  return {
    calls,
    async getProductDetails() {
      return {
        pid: 'product-1', productNameEn: 'Verified product', saleStatus: 3, packingWeight: 120,
        productProEnSet: ['GENERAL'],
        productImageSet: ['https://cdn.example.test/product.jpg'],
        variants: [{ vid: 'variant-1', variantSku: 'SKU-1', variantNameEn: 'Blue', variantSellPrice: 5.5, variantWeight: 100, variantVolume: 60000 }],
      }
    },
    async getProductInventory() {
      return { variantInventories: [{ vid: 'variant-1', inventory: [{ countryCode: 'DE', verifiedWarehouse: 1, cjInventory: 7 }] }] }
    },
    async calculateFreight() {
      calls.freight += 1
      return [{ option: { enName: 'DE to IE' }, totalPostageFee: 2 }]
    },
    ...overrides,
  }
}

test('private draft import keeps tax and all other independent approvals false', async () => {
  let saved
  const admin = {
    from(table) {
      assert.equal(table, 'cj_supplier_catalogue')
      return {
        insert(payload) {
          saved = payload
          return {
            select() {
              return {
                async single() {
                  return { data: { id: '44444444-4444-4444-8444-444444444444', title: payload.title, variant_label: payload.variant_label, verified_stock: payload.verified_stock, status: payload.status, is_public: payload.is_public }, error: null }
                },
              }
            },
          }
        },
      }
    },
  }
  const draft = await importCjProductAsDraft(admin, syncClient(), {
    productId: 'product-1',
    variantId: 'variant-1',
    originCountryCode: 'DE',
    logisticsName: 'DE to IE',
  }, FIXED_NOW)

  assert.equal(saved.tax_policy_approved, false)
  assert.equal(saved.pricing_approved, false)
  assert.equal(saved.compliance_approved, false)
  assert.equal(saved.returns_policy_approved, false)
  assert.equal(saved.status, 'draft')
  assert.equal(saved.is_public, false)
  assert.equal(draft.isPublic, false)
})

test('private draft import never overwrites an existing catalogue variant', async () => {
  const admin = {
    from(table) {
      assert.equal(table, 'cj_supplier_catalogue')
      return {
        insert() {
          return {
            select() {
              return {
                async single() {
                  return { data: null, error: { code: '23505' } }
                },
              }
            },
          }
        },
      }
    },
  }

  await assert.rejects(
    () => importCjProductAsDraft(admin, syncClient(), {
      productId: 'product-1',
      variantId: 'variant-1',
      originCountryCode: 'DE',
      logisticsName: 'DE to IE',
    }, FIXED_NOW),
    /already exists in the supplier catalogue/,
  )
})

test('catalogue sync pauses and withdraws an active listing when verified stock reaches zero', async () => {
  const row = syncRow()
  const client = syncClient({
    async getProductInventory() {
      return { variantInventories: [{ vid: 'variant-1', inventory: [{ countryCode: 'DE', verifiedWarehouse: 1, cjInventory: 0 }] }] }
    },
  })
  let update
  const result = await syncCjCatalogueEntry(row, client, async (value) => { update = value }, FIXED_NOW, async () => TEST_VERIFIED_SELLER_IDENTITY)
  assert.equal(result.outcome, 'paused')
  assert.equal(update.status, 'paused')
  assert.equal(update.is_public, false)
  assert.equal(update.verified_stock, 0)
  assert.equal(client.calls.freight, 0)
})

test('catalogue sync withdraws a public listing after an unavailable supplier refresh without recording unknown stock as zero', async () => {
  const row = completePublicSaleRow({
    inventory_checked_at: '2026-11-24T19:00:00.000Z',
    shipping_checked_at: '2026-11-24T19:00:00.000Z',
  })
  const client = syncClient({
    async getProductDetails() {
      throw new Error('simulated supplier timeout')
    },
  })
  let update
  const result = await syncCjCatalogueEntry(row, client, async (value) => {
    update = value
    Object.assign(row, value)
  }, FIXED_NOW, async () => TEST_VERIFIED_SELLER_IDENTITY)

  assert.equal(result.outcome, 'paused')
  assert.equal(result.errorCode, 'supplier_sync_unavailable')
  assert.equal(result.verifiedStock, null)
  assert.equal(update.status, 'paused')
  assert.equal(update.is_public, false)
  assert.equal(update.stock_auto_restore_eligible, false)
  assert.equal(update.verified_stock, undefined)
  assert.equal(update.inventory_checked_at, undefined)
  assert.equal(update.shipping_checked_at, undefined)
  assert.equal(row.verified_stock, 7)
  assert.equal(row.inventory_checked_at, '2026-11-24T19:00:00.000Z')
  assert.equal(row.shipping_checked_at, '2026-11-24T19:00:00.000Z')
  assert.equal(client.calls.freight, 0)
})

test('fresh positive stock never republishes a previously stock-paused product', async () => {
  const row = completePublicSaleRow({ status: 'paused', is_public: false, stock_auto_restore_eligible: true })
  let update
  const result = await syncCjCatalogueEntry(row, syncClient(), async (value) => { update = value }, FIXED_NOW, async () => TEST_VERIFIED_SELLER_IDENTITY)

  assert.equal(result.outcome, 'synced')
  assert.equal(update.status, undefined)
  assert.equal(update.is_public, undefined)
  assert.equal(update.stock_auto_restore_eligible, false)
  assert.equal(row.status, 'paused')
  assert.equal(row.is_public, false)
})

test('catalogue sync never silently changes a human-approved retail price when landed-cost margin fails', async () => {
  const row = completePublicSaleRow({ retail_price_eur_cents: 800 })
  let update
  const result = await syncCjCatalogueEntry(row, syncClient(), async (value) => {
    update = value
    Object.assign(row, value)
  }, FIXED_NOW, async () => TEST_VERIFIED_SELLER_IDENTITY)

  assert.equal(result.outcome, 'paused')
  assert.equal(result.errorCode, 'minimum_margin_invalid')
  assert.equal(update.status, 'paused')
  assert.equal(update.is_public, false)
  assert.equal(update.landed_cost_eur_cents, 675)
  assert.equal(update.retail_price_eur_cents, undefined)
  assert.equal(row.retail_price_eur_cents, 800)
  assert.equal(result.retailPriceEurCents, 800)
})

test('catalogue sync pauses an active listing without a fresh CRO seller-identity match', async () => {
  const row = syncRow()
  let update
  const client = syncClient()
  const result = await syncCjCatalogueEntry(row, client, async (value) => { update = value }, FIXED_NOW, async () => null)
  assert.equal(result.outcome, 'paused')
  assert.equal(result.errorCode, CJ_SELLER_IDENTITY_GATE_REASON)
  assert.equal(update.status, 'paused')
  assert.equal(update.is_public, false)
  assert.equal(update.last_sync_error_code, CJ_SELLER_IDENTITY_GATE_REASON)
  assert.equal(update.inventory_checked_at, undefined)
  assert.equal(client.calls.freight, 0)
})

test('catalogue sync pauses a public listing when projected CJ spend exceeds its approved cap', async () => {
  const row = syncRow({ max_supplier_payment_usd_cents: 700 })
  let update
  const result = await syncCjCatalogueEntry(row, syncClient(), async (value) => { update = value }, FIXED_NOW, async () => TEST_VERIFIED_SELLER_IDENTITY)
  assert.equal(result.outcome, 'paused')
  assert.equal(result.errorCode, 'supplier_payment_exceeds_cap')
  assert.equal(update.status, 'paused')
  assert.equal(update.is_public, false)
})

class MemoryQuery {
  constructor(admin) {
    this.admin = admin
    this.action = 'select'
    this.filters = []
    this.patch = null
    this.returning = false
  }

  select() { this.returning = true; return this }
  update(patch) { this.action = 'update'; this.patch = patch; return this }
  eq(key, value) { this.filters.push((row) => row[key] === value); return this }
  in(key, values) { this.filters.push((row) => values.includes(row[key])); return this }

  async maybeSingle() {
    const row = this.admin.row
    if (!row || !this.filters.every((filter) => filter(row))) return { data: null, error: null }
    if (this.action === 'update') {
      Object.assign(row, this.patch)
      return { data: this.returning ? { id: row.id } : null, error: null }
    }
    return { data: row, error: null }
  }
}

class MemoryAdmin {
  constructor(row) { this.row = row; this.tables = [] }
  from(table) {
    this.tables.push(table)
    assert.equal(table, 'cj_supplier_orders')
    return new MemoryQuery(this)
  }
}

function stripeSession(overrides = {}) {
  return {
    id: 'cs_test_cj_1',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 1000,
    currency: 'eur',
    payment_intent: 'pi_test_cj_1',
    customer_email: 'buyer@example.test',
    customer_details: { email: 'buyer@example.test', phone: '+353871234567' },
    shipping_details: {
      name: 'Test Recipient',
      address: { line1: '1 Test Street', line2: null, city: 'Dublin', state: 'Dublin', postal_code: 'D02 X285', country: 'IE' },
    },
    metadata: {
      type: CJ_CHECKOUT_TYPE,
      cj_supplier_order_id: '11111111-1111-4111-8111-111111111111',
      buyer_id: '22222222-2222-4222-8222-222222222222',
      catalogue_id: '33333333-3333-4333-8333-333333333333',
    },
    ...overrides,
  }
}

function webhookRow(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    buyer_id: '22222222-2222-4222-8222-222222222222',
    catalogue_id: '33333333-3333-4333-8333-333333333333',
    cj_order_number: 'FTCJ1234567890',
    stripe_session_id: 'cs_test_cj_1',
    stripe_payment_intent_id: null,
    amount_cents: 1000,
    currency: 'eur',
    status: 'checkout_pending',
    cj_step: 'awaiting_payment',
    ...overrides,
  }
}

test('Stripe CJ checkout webhook records paid status, encrypted recipient and idempotent replay only in CJ table', async () => {
  const admin = new MemoryAdmin(webhookRow())
  let encryptCalls = 0
  const result = await recordCjCheckoutCompleted(admin, stripeSession(), {
    now: () => FIXED_NOW,
    encryptRecipient: (value) => {
      encryptCalls += 1
      assert.equal(value.countryCode, 'IE')
      assert.equal(value.address1, '1 Test Street')
      assert.equal(value.phone, '+353871234567')
      return 'ciphertext-only'
    },
  })
  assert.equal(result, 'paid')
  assert.equal(admin.row.status, 'paid')
  assert.equal(admin.row.cj_step, 'ready_to_create')
  assert.equal(admin.row.stripe_payment_intent_id, 'pi_test_cj_1')
  assert.equal(admin.row.recipient_ciphertext, 'ciphertext-only')
  assert.equal(admin.row.paid_at, FIXED_NOW.toISOString())
  assert.equal(encryptCalls, 1)
  assert.deepEqual(admin.tables, ['cj_supplier_orders', 'cj_supplier_orders'])

  const replay = await recordCjCheckoutCompleted(admin, stripeSession(), {
    encryptRecipient: () => { throw new Error('replay must not re-encrypt') },
  })
  assert.equal(replay, 'already_recorded')
  assert.equal(encryptCalls, 1)
})

test('Stripe CJ webhook reads the current collected_information.shipping_details shape', async () => {
  const admin = new MemoryAdmin(webhookRow())
  let encryptedRecipient
  const result = await recordCjCheckoutCompleted(admin, stripeSession({
    shipping_details: undefined,
    collected_information: {
      shipping_details: {
        name: 'Modern Recipient',
        address: { line1: '2 Current API Road', line2: null, city: 'Cork', state: 'Cork', postal_code: 'T12 AB34', country: 'IE' },
      },
    },
  }), {
    now: () => FIXED_NOW,
    encryptRecipient: (value) => {
      encryptedRecipient = value
      return 'current-schema-ciphertext'
    },
  })

  assert.equal(result, 'paid')
  assert.equal(encryptedRecipient.name, 'Modern Recipient')
  assert.equal(encryptedRecipient.address1, '2 Current API Road')
  assert.equal(encryptedRecipient.city, 'Cork')
  assert.equal(encryptedRecipient.countryCode, 'IE')
})

test('paid Stripe amount mismatch is quarantined for refund review without CJ submission', async () => {
  const admin = new MemoryAdmin(webhookRow())
  const result = await recordCjCheckoutCompleted(admin, stripeSession({ amount_total: 1100 }), {
    now: () => FIXED_NOW,
    encryptRecipient: () => { throw new Error('mismatch must not encrypt') },
  })
  assert.equal(result, 'refund_required')
  assert.equal(admin.row.status, 'refund_required')
  assert.equal(admin.row.cj_step, 'reconciliation_required')
  assert.equal(admin.row.last_error_code, 'paid_session_order_mismatch')
  assert.equal(admin.row.recipient_ciphertext, undefined)
})

test('expired CJ session cancels only its pending CJ supplier order', async () => {
  const admin = new MemoryAdmin(webhookRow())
  const session = stripeSession({ status: 'expired', payment_status: 'unpaid', payment_intent: null })
  const result = await recordCjCheckoutExpired(admin, session, { now: () => FIXED_NOW })
  assert.equal(result, 'cancelled')
  assert.equal(admin.row.status, 'cancelled')
  assert.deepEqual(admin.tables, ['cj_supplier_orders', 'cj_supplier_orders'])
})

test('non-CJ Stripe Checkout sessions are ignored by the CJ handler without database access', async () => {
  const admin = new MemoryAdmin(webhookRow())
  const result = await recordCjCheckoutCompleted(admin, stripeSession({ metadata: { type: 'product_basket' } }))
  assert.equal(result, 'ignored')
  assert.deepEqual(admin.tables, [])
})
