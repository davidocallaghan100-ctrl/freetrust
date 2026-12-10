import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { CjDropshippingClient, normalizeCjProductId, verifiedStockByVariant } = await import('../lib/fulfillment/cj-client.ts')
const { sandboxPayableWithinApprovedMaximum } = await import('../lib/fulfillment/cj-pricing.ts')

function cjResponse(data) {
  return new Response(JSON.stringify({ code: 200, result: true, success: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function tokenResponse() {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  return cjResponse({ accessToken: `access-${Math.random()}`, accessTokenExpiryDate: future, refreshToken: 'refresh', refreshTokenExpiryDate: future })
}

function clientOptions(apiKey, fetchImpl) {
  return { apiKey, fetchImpl, sleep: async () => undefined }
}

test('stock summary includes only positive CJ-managed verified warehouse units', () => {
  const result = verifiedStockByVariant({ variantInventories: [
    { vid: 'variant-1', inventory: [
      { countryCode: 'DE', verifiedWarehouse: 1, cjInventory: '5', factoryInventory: '900' },
      { countryCode: 'CN', verifiedWarehouse: 0, cjInventory: '70' },
      { countryCode: 'US', verifiedWarehouse: 1, cjInventory: '0', factoryInventory: '12' },
    ] },
    { vid: 'variant-2', inventory: [{ countryCode: 'IE', verifiedWarehouse: 1, cjInventory: 0 }] },
  ] })
  assert.deepEqual(result, [{ variantId: 'variant-1', warehouses: [{ countryCode: 'DE', quantity: 5 }], totalVerifiedQuantity: 5 }])
})

test('CJ product identifiers normalize string and safe numeric response shapes without rounding', () => {
  assert.equal(normalizeCjProductId(' product-123 '), 'product-123')
  assert.equal(normalizeCjProductId(123456), '123456')
  assert.equal(normalizeCjProductId(Number.MAX_SAFE_INTEGER), String(Number.MAX_SAFE_INTEGER))
  assert.equal(normalizeCjProductId(Number.MAX_SAFE_INTEGER + 1), null)
  assert.equal(normalizeCjProductId(12.5), null)
  assert.equal(normalizeCjProductId('bad/id'), null)
  assert.equal(normalizeCjProductId(null), null)
})

test('sandbox simulated payment requires a positive payable within an explicit per-test maximum', () => {
  assert.equal(sandboxPayableWithinApprovedMaximum(1000, 1000), true)
  assert.equal(sandboxPayableWithinApprovedMaximum(999, 1000), true)
  assert.equal(sandboxPayableWithinApprovedMaximum(1001, 1000), false)
  assert.equal(sandboxPayableWithinApprovedMaximum(0, 1000), false)
  assert.equal(sandboxPayableWithinApprovedMaximum(1000, 0), false)
  assert.equal(sandboxPayableWithinApprovedMaximum(1000.5, 2000), false)
  assert.equal(sandboxPayableWithinApprovedMaximum(Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER), false)
  assert.equal(sandboxPayableWithinApprovedMaximum(null, 2000), false)
})

test('search is restricted to active CJ supplier products with verified inventory filters', async () => {
  let searchUrl = ''
  const client = new CjDropshippingClient(clientOptions('test-search-contract', async (input) => {
    const url = String(input)
    if (url.endsWith('/authentication/getAccessToken')) return tokenResponse()
    searchUrl = url
    return cjResponse({ pageNumber: 1, totalPages: 1, content: [{ productList: [{ id: 'product-1', nameEn: 'Real product' }] }] })
  }))
  const result = await client.searchProducts('storage', 1, 10)
  const params = new URL(searchUrl).searchParams
  assert.equal(params.get('productType'), '4')
  assert.equal(params.get('verifiedWarehouse'), '1')
  assert.equal(params.get('startWarehouseInventory'), '1')
  assert.equal(params.get('keyWord'), 'storage')
  assert.equal(params.get('countryCode'), null)
  assert.equal(result.products[0].id, 'product-1')
})

test('details lookup uses product/query and returns variant names, SKU, price and logistics fields', async () => {
  let detailsUrl = ''
  const client = new CjDropshippingClient(clientOptions('test-product-details', async (input) => {
    const url = String(input)
    if (url.endsWith('/authentication/getAccessToken')) return tokenResponse()
    detailsUrl = url
    return cjResponse({ pid: 'product-1', variants: [{ vid: 'variant-1', variantNameEn: 'Blue', variantSku: 'SKU-BLUE', variantSellPrice: 5.5, variantWeight: 100, variantVolume: 60000 }] })
  }))
  const details = await client.getProductDetails('product-1')
  assert.ok(detailsUrl.endsWith('/product/query?pid=product-1'))
  assert.equal(details.variants?.[0].variantNameEn, 'Blue')
  assert.equal(details.variants?.[0].variantSku, 'SKU-BLUE')
  assert.equal(details.variants?.[0].variantSellPrice, 5.5)
  assert.equal(details.variants?.[0].variantVolume, 60000)
})

test('access token is cached and refreshed before expiration', async () => {
  let now = Date.now()
  let accessCalls = 0
  let refreshCalls = 0
  const client = new CjDropshippingClient({
    ...clientOptions('test-token-refresh', async (input, init = {}) => {
      const url = String(input)
      if (url.endsWith('/authentication/getAccessToken')) {
        accessCalls += 1
        return cjResponse({ accessToken: 'initial-token', accessTokenExpiryDate: new Date(now + 120_000).toISOString(), refreshToken: 'refresh-token', refreshTokenExpiryDate: new Date(now + 600_000).toISOString() })
      }
      if (url.endsWith('/authentication/refreshAccessToken')) {
        refreshCalls += 1
        assert.equal(JSON.parse(String(init.body)).refreshToken, 'refresh-token')
        return cjResponse({ accessToken: 'refreshed-token', accessTokenExpiryDate: new Date(now + 120_000).toISOString(), refreshToken: 'rotated-token', refreshTokenExpiryDate: new Date(now + 600_000).toISOString() })
      }
      return cjResponse({ variantInventories: [] })
    }),
    now: () => now,
  })
  await client.getProductInventory('product-1')
  await client.getProductInventory('product-2')
  assert.equal(accessCalls, 1)
  now += 70_000
  await client.getProductInventory('product-3')
  assert.equal(accessCalls, 1)
  assert.equal(refreshCalls, 1)
})

test('Ireland freight uses exact CJ specs and supplier product type in the detailed quote contract', async () => {
  let freightUrl = ''
  let freightBody
  const client = new CjDropshippingClient(clientOptions('test-freight-contract', async (input, init = {}) => {
    const url = String(input)
    if (url.endsWith('/authentication/getAccessToken')) return tokenResponse()
    freightUrl = url
    freightBody = JSON.parse(String(init.body))
    return cjResponse([{ option: { enName: 'CJ Ireland service' }, wrapPostage: 4.25, arrivalTime: '8-15 days' }])
  }))
  const quotes = await client.calculateFreight({
    startCountryCode: 'DE', endCountryCode: 'IE', zip: 'D02 X285', variantId: 'variant-1', sku: 'SKU-BLUE',
    quantity: 2, weightGrams: 100, wrapWeightGrams: 120, volumeMm3: 60000, productProperties: ['COMMON'],
  })
  assert.ok(freightUrl.endsWith('/logistic/freightCalculateTip'))
  const [row] = freightBody.reqDTOS
  assert.equal(row.srcAreaCode, 'DE')
  assert.equal(row.destAreaCode, 'IE')
  assert.equal(row.zip, 'D02 X285')
  assert.equal(row.weight, 200)
  assert.equal(row.wrapWeight, 240)
  assert.equal(row.volume, 120)
  assert.deepEqual(row.productProp, ['COMMON'])
  assert.deepEqual(row.productTypes, ['4'])
  assert.deepEqual(row.skuList, ['SKU-BLUE'])
  assert.equal(row.freightTrialSkuList[0].vid, 'variant-1')
  assert.equal(row.freightTrialSkuList[0].skuQuantity, 2)
  assert.equal(row.freightTrialSkuList[0].skuWeight, 100)
  assert.equal(row.freightTrialSkuList[0].skuVolume, 60)
  assert.equal(quotes[0].wrapPostage, 4.25)
})

test('freight rejects missing CJ logistics properties before any API request', async () => {
  let calls = 0
  const client = new CjDropshippingClient(clientOptions('test-invalid-freight', async () => {
    calls += 1
    return tokenResponse()
  }))
  await assert.rejects(client.calculateFreight({
    startCountryCode: 'DE', endCountryCode: 'IE', variantId: 'variant-1', sku: 'SKU-1', quantity: 1,
    weightGrams: 100, wrapWeightGrams: 120, volumeMm3: 60000, productProperties: [],
  }), /logistics properties are required/i)
  assert.equal(calls, 0)
})

test('CJ supplier order endpoints enforce the create-cart-confirm-parent-payment sequence', async () => {
  const calls = []
  const client = new CjDropshippingClient(clientOptions('test-order-sequence', async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/authentication/getAccessToken')) return tokenResponse()
    const body = init.body ? JSON.parse(String(init.body)) : null
    calls.push({ path: url.pathname, query: url.searchParams.toString(), method: init.method, body })
    if (url.pathname.endsWith('/shopping/order/createOrderV3')) return cjResponse({ orderId: 'cj-order-1', orderNumber: 'FTCJ123' })
    if (url.pathname.endsWith('/shopping/order/addCart')) return cjResponse({ successCount: 1, addSuccessOrders: ['cj-order-1'] })
    if (url.pathname.endsWith('/shopping/order/addCartConfirm')) return cjResponse({ result: 0, submitSuccess: true, shipmentsId: 'shipment-1' })
    if (url.pathname.endsWith('/shopping/order/saveGenerateParentOrder')) {
      return cjResponse({ payId: 'pay-1', parentOrderId: 'parent-1', paymentInformation: { payableAmount: '10.25' } })
    }
    if (url.pathname.endsWith('/shopping/pay/payBalanceV2')) return cjResponse({ success: true })
    if (url.pathname.endsWith('/shopping/order/getOrderDetail')) {
      return cjResponse({ orderId: 'cj-order-1', orderNumber: 'FTCJ123', shipmentOrderId: 'shipment-1', orderStatus: 'PROCESSING' })
    }
    throw new Error(`Unexpected CJ endpoint: ${url.pathname}`)
  }))

  const created = await client.createOrderV3({
    orderNumber: 'FTCJ123', shippingZip: 'D02 X285', shippingCity: 'Dublin', shippingCounty: 'Dublin',
    shippingPhone: '+353871234567', shippingCustomerName: 'Test Recipient', shippingAddress: '1 Test Street',
    fromCountryCode: 'DE', logisticName: 'CJ Ireland service',
    variantId: 'variant-1', quantity: 1,
  })
  await client.addOrderToCart(created.orderId)
  const confirmed = await client.confirmOrderCart(created.orderId)
  const parent = await client.saveGenerateParentOrder(confirmed.shipmentsId)
  await client.payBalanceV2(confirmed.shipmentsId, parent.payId)
  const detail = await client.getOrderDetail('FTCJ123')

  assert.deepEqual(calls.map((call) => call.path.split('/').at(-1)?.split('?')[0]), [
    'createOrderV3', 'addCart', 'addCartConfirm', 'saveGenerateParentOrder', 'payBalanceV2', 'getOrderDetail',
  ])
  assert.equal(calls[0].body.iossType, 1)
  assert.equal('iossNumber' in calls[0].body, false)
  assert.equal('shopAmount' in calls[0].body, false)
  assert.equal(calls[0].body.shippingCountry, 'Ireland')
  assert.equal(calls[0].body.shippingCountryCode, 'IE')
  assert.equal(calls[0].body.isSandbox, 0)
  assert.deepEqual(calls[0].body.products, [{ vid: 'variant-1', quantity: 1, storeLineItemId: 'FTCJ123-1' }])
  assert.deepEqual(calls[1].body.cjOrderIdList, ['cj-order-1'])
  assert.deepEqual(calls[2].body.cjOrderIdList, ['cj-order-1'])
  assert.equal(calls[3].body.shipmentOrderId, 'shipment-1')
  assert.equal(calls[4].body.payId, 'pay-1')
  assert.equal(calls[5].query, 'orderId=FTCJ123')
  assert.equal(parent.payableAmountUsdCents, 1025)
  assert.equal(parent.parentOrderId, 'parent-1')
  assert.equal(detail.shipmentOrderId, 'shipment-1')
})

test('CJ order creation fixes the supplier request to no-IOSS even if legacy override fields are supplied', async () => {
  const calls = []
  const client = new CjDropshippingClient(clientOptions('test-order-no-ioss', async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/authentication/getAccessToken')) return tokenResponse()
    calls.push(JSON.parse(String(init.body)))
    return cjResponse({ orderId: 'cj-order-no-ioss' })
  }))
  await client.createOrderV3({
    orderNumber: 'FTCJ123', shippingCity: 'Dublin', shippingPhone: '+353871234567',
    shippingCustomerName: 'Test Recipient', shippingAddress: '1 Test Street', fromCountryCode: 'DE',
    logisticName: 'CJ Ireland service', variantId: 'variant-1', quantity: 1,
    iossType: 2, iossNumber: 'MUST-NOT-BE-SENT', shopAmountUsdCents: 1200,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].iossType, 1)
  assert.equal('iossNumber' in calls[0], false)
  assert.equal('shopAmount' in calls[0], false)
})

test('CJ sandbox order creation requires an explicit gate and sends isSandbox=1', async () => {
  const envKey = 'CJ_SANDBOX_TEST_ENABLED'
  const previous = process.env[envKey]
  const calls = []
  const client = new CjDropshippingClient(clientOptions('test-sandbox-order', async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/authentication/getAccessToken')) return tokenResponse()
    calls.push({ path: url.pathname, body: JSON.parse(String(init.body)) })
    return cjResponse({ orderId: 'sandbox-order-1', orderNumber: 'FTCJTEST123456' })
  }))
  const input = {
    orderNumber: 'FTCJTEST123456', shippingCity: 'Dublin', shippingPhone: '+353870000000',
    shippingCustomerName: 'FreeTrust CJ Sandbox Test', shippingAddress: '1 Sandbox Test Road',
    fromCountryCode: 'DE', logisticName: 'Test logistics', variantId: 'variant-1', quantity: 1,
  }

  try {
    delete process.env[envKey]
    await assert.rejects(client.createSandboxOrderV3(input), /sandbox order creation is not enabled/i)
    assert.equal(calls.length, 0)

    process.env[envKey] = 'true'
    const created = await client.createSandboxOrderV3(input)
    assert.equal(created.orderId, 'sandbox-order-1')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].path.endsWith('/shopping/order/createOrderV3'), true)
    assert.equal(calls[0].body.isSandbox, 1)
    assert.equal(calls[0].body.iossType, 1)
    assert.equal(calls[0].body.shippingCountryCode, 'IE')
  } finally {
    if (previous === undefined) delete process.env[envKey]
    else process.env[envKey] = previous
  }
})
