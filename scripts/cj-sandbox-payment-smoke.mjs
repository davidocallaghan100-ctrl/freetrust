import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true }
    if (specifier.startsWith('.') && !/\.[^/]+$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
})

const { CjDropshippingClient, normalizeCjProductId, verifiedStockByVariant } = await import('../lib/fulfillment/cj-client.ts')
const { sandboxPayableWithinApprovedMaximum } = await import('../lib/fulfillment/cj-pricing.ts')

function required(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function productProperties(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  }
  if (typeof value !== 'string' || !value.trim()) return []
  try {
    const parsed = JSON.parse(value)
    if (Array.isArray(parsed)) {
      return parsed.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    }
  } catch {
    // CJ may return the English logistics property as a plain string.
  }
  return [value.trim()]
}

function positiveNumber(value, name) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number <= 0) throw new Error(`CJ ${name} is unavailable`)
  return number
}

async function main() {
  if (process.env.CJ_SANDBOX_TEST_ENABLED !== 'true'
    || process.env.CJ_SANDBOX_TEST_CONFIRM !== 'I_UNDERSTAND_CJ_SANDBOX_ONLY') {
    throw new Error('Set both explicit CJ sandbox confirmation variables; this script never creates a normal order')
  }

  const productId = required('CJ_SANDBOX_TEST_PRODUCT_ID')
  const variantId = required('CJ_SANDBOX_TEST_VARIANT_ID')
  const originCountryCode = required('CJ_SANDBOX_TEST_ORIGIN_COUNTRY').toUpperCase()
  const logisticsName = required('CJ_SANDBOX_TEST_LOGISTICS_NAME')
  const maximumPayableRaw = required('CJ_SANDBOX_MAX_PAYABLE_USD_CENTS')
  if (!/^\d{1,12}$/.test(maximumPayableRaw)) {
    throw new Error('CJ_SANDBOX_MAX_PAYABLE_USD_CENTS must be a positive integer amount in USD cents')
  }
  const maximumPayableUsdCents = Number(maximumPayableRaw)
  if (!Number.isSafeInteger(maximumPayableUsdCents) || maximumPayableUsdCents <= 0) {
    throw new Error('CJ_SANDBOX_MAX_PAYABLE_USD_CENTS must be a positive safe integer amount in USD cents')
  }
  if (normalizeCjProductId(productId) !== productId || !/^[A-Za-z0-9-]{1,64}$/.test(variantId)
    || !/^[A-Z]{2}$/.test(originCountryCode) || logisticsName.length > 50) {
    throw new Error('CJ sandbox product, variant, origin country, or logistics service is invalid')
  }

  const client = new CjDropshippingClient()
  const [details, inventory] = await Promise.all([
    client.getProductDetails(productId),
    client.getProductInventory(productId),
  ])
  if (details.pid !== productId || String(details.saleStatus ?? details.status) !== '3') {
    throw new Error('The selected CJ product is not currently on sale')
  }
  const variant = (Array.isArray(details.variants) ? details.variants : [])
    .find((item) => item?.vid === variantId)
  const warehouse = verifiedStockByVariant(inventory)
    .find((item) => item.variantId === variantId)?.warehouses
    .find((item) => item.countryCode?.toUpperCase() === originCountryCode)
  if (!variant?.variantSku || !warehouse || warehouse.quantity < 1) {
    throw new Error('The exact CJ variant lacks positive verified stock at the selected origin')
  }

  const weightGrams = positiveNumber(variant.variantWeight, 'variant weight')
  const wrapWeightGrams = positiveNumber(details.packingWeight, 'packed weight')
  const volumeMm3 = positiveNumber(variant.variantVolume, 'variant volume')
  const properties = productProperties(details.productProEnSet)
  if (!properties.length) throw new Error('CJ logistics properties are missing')
  const quotes = await client.calculateFreight({
    startCountryCode: originCountryCode,
    endCountryCode: 'IE',
    zip: 'D02 X285',
    variantId,
    sku: variant.variantSku,
    quantity: 1,
    weightGrams,
    wrapWeightGrams,
    volumeMm3,
    productProperties: properties,
  })
  const quote = quotes.find((item) => (item.option?.enName ?? item.channel?.enName) === logisticsName)
  if (!quote || quote.errorEn) throw new Error('The selected CJ Ireland freight option is unavailable')

  // This is a synthetic recipient. CJ documents that isSandbox=1 orders have
  // no real logistics or fulfilment; never substitute a real customer's data.
  const orderNumber = `FTCJ${randomUUID().replaceAll('-', '')}`
  let createdOrderId = ''
  try {
    const created = await client.createSandboxOrderV3({
      orderNumber,
      shippingZip: 'D02 X285',
      shippingCity: 'Dublin',
      shippingCounty: 'Dublin',
      shippingPhone: '+353870000000',
      shippingCustomerName: 'FreeTrust CJ Sandbox Test',
      shippingAddress: '1 CJ Sandbox Test Road',
      fromCountryCode: originCountryCode,
      logisticName: logisticsName,
      variantId,
      quantity: 1,
    })
    if (typeof created.orderId !== 'string' || !created.orderId.trim()) {
      throw new Error('CJ sandbox creation returned no order ID')
    }
    createdOrderId = created.orderId

    // Verify CJ persisted the sandbox marker before any payment endpoint call.
    const beforePayment = await client.getOrderDetail(orderNumber)
    const beforePaymentOrderNumber = beforePayment.orderNumber ?? beforePayment.orderNum
    if (Number(beforePayment.isSandbox) !== 1
      || beforePaymentOrderNumber !== orderNumber) {
      throw new Error('CJ did not confirm this order is sandbox; payment was not attempted')
    }

    await client.addOrderToCart(createdOrderId)
    const confirmed = await client.confirmOrderCart(createdOrderId)
    const parent = await client.saveGenerateParentOrder(confirmed.shipmentsId)
    if (!parent.payId || parent.payableAmountUsdCents === null || parent.payableAmountUsdCents <= 0) {
      throw new Error('CJ sandbox parent order has no verified payable amount; payment was not attempted')
    }
    if (!sandboxPayableWithinApprovedMaximum(parent.payableAmountUsdCents, maximumPayableUsdCents)) {
      throw new Error('CJ sandbox payable exceeds the explicitly approved per-test maximum; payment was not attempted')
    }

    // payBalanceV2 is CJ's actual balance-debit operation. CJ documents that
    // when every child order is sandbox, this call simulates payment with no
    // real balance deduction. This one-item test creates no mixed parent.
    await client.payBalanceV2(confirmed.shipmentsId, parent.payId)
    const afterPayment = await client.getOrderDetail(orderNumber)
    const afterPaymentOrderNumber = afterPayment.orderNumber ?? afterPayment.orderNum
    const status = String(afterPayment.orderStatus ?? '').toUpperCase()
    const paidStatus = status === 'PENDING' || status === 'PROCESSING' || status === 'UNSHIPPED'
      || (/^3\d\d$/.test(status) && Number(status) >= 300 && Number(status) < 400)
    if (Number(afterPayment.isSandbox) !== 1 || afterPaymentOrderNumber !== orderNumber || !paidStatus) {
      throw new Error('CJ did not return a confirmed paid sandbox order status')
    }

    console.log(JSON.stringify({
      mode: 'sandbox_simulated_payment',
      verifiedSandbox: true,
      orderNumber,
      cjOrderId: createdOrderId,
      shipmentOrderId: confirmed.shipmentsId,
      orderStatus: status,
      payableAmountUsdCents: parent.payableAmountUsdCents,
      realCustomerCharge: false,
      realSupplierBalanceDebit: false,
      realLogisticsOrFulfilment: false,
    }, null, 2))
  } catch (error) {
    if (createdOrderId) {
      console.error(`Sandbox order ${orderNumber} was created. Inspect that CJ sandbox order before rerunning this script.`)
    }
    throw error
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : 'CJ sandbox smoke test failed'
  console.error(`CJ sandbox smoke test stopped safely: ${message}`)
  process.exitCode = 1
})
