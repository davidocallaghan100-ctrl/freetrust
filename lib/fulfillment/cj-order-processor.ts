import 'server-only'
import {
  type CjCreateOrderInput,
  type CjDropshippingClient,
  type CjProductDetails,
  type CjProductInventory,
  type CjProductVariant,
  verifiedStockByVariant,
} from './cj-client'
import { isCjLiveOrderProcessingEnabled, selectedFreightTotalUsdCents } from './cj-catalogue'
import { decryptCjRecipient, type CjShippingRecipient } from './cj-recipient-crypto'
import { meetsCjMinimumMargin, supplierPaymentWithinCap, usdToCents } from './cj-pricing'

const MAX_SAFE_PREFLIGHT_RETRIES = 10

export type CjSupplierSnapshot = {
  title: string
  variantLabel: string | null
  imageUrl: string | null
  retailPriceEurCents: number
  logisticsName: string
  shippingEstimate: string | null
  cjProductId: string
  cjVariantId: string
  cjVariantSku: string
  sourceCountryCode: string
  supplierUnitCostUsdCents: number
  shippingCostUsdCents: number
  landedCostEurCents: number
  fxUsdToEurRate: number
  maxSupplierPaymentUsdCents: number
  customsPolicy: 'no_ioss_buyer_responsible'
}

export type ClaimedCjSupplierOrder = {
  id: string
  buyer_id: string
  catalogue_id: string
  cj_order_number: string
  stripe_session_id: string | null
  stripe_payment_intent_id: string | null
  amount_cents: number
  currency: string
  status: string
  cj_step: string
  cj_claim_token: string | null
  cj_claim_attempts: number
  cj_order_id: string | null
  cj_shipment_order_id: string | null
  cj_parent_order_id: string | null
  cj_pay_id: string | null
  cj_supplier_payment_usd_cents: number | null
  recipient_ciphertext: string | null
  paid_at: string | null
  catalogue_snapshot: unknown
}

export type CjOrderUpdate = Record<string, unknown>

export type CjOrderProcessorDependencies = {
  client: Pick<CjDropshippingClient,
    | 'getProductDetails'
    | 'getProductInventory'
    | 'calculateFreight'
    | 'createOrderV3'
    | 'addOrderToCart'
    | 'confirmOrderCart'
    | 'saveGenerateParentOrder'
    | 'payBalanceV2'
    | 'getOrderDetail'
  >
  updateOrder: (orderId: string, claimToken: string, update: CjOrderUpdate) => Promise<void>
  decryptRecipient?: (ciphertext: string) => CjShippingRecipient
  liveEnabled?: boolean
  now?: () => Date
}

export type CjOrderProcessorResult = {
  orderId: string
  status: 'skipped' | 'paid' | 'fulfilled' | 'refund_required' | 'reconciliation_required'
  step: string
  reason?: string
}

class CjPreflightMismatch extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.code = code
    this.name = 'CjPreflightMismatch'
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function safeInteger(value: unknown, min = 0): number | null {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : null
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.trim()
  return cleaned.length > 0 && cleaned.length <= max ? cleaned : null
}

export function parseCjSupplierSnapshot(value: unknown): CjSupplierSnapshot | null {
  const input = record(value)
  if (!input) return null

  const title = boundedText(input.title, 240)
  const logisticsName = boundedText(input.logisticsName, 50)
  const cjProductId = boundedText(input.cjProductId, 64)
  const cjVariantId = boundedText(input.cjVariantId, 64)
  const cjVariantSku = boundedText(input.cjVariantSku, 100)
  const sourceCountryCode = boundedText(input.sourceCountryCode, 2)?.toUpperCase() ?? null
  const retailPriceEurCents = safeInteger(input.retailPriceEurCents, 1)
  const supplierUnitCostUsdCents = safeInteger(input.supplierUnitCostUsdCents, 1)
  const shippingCostUsdCents = safeInteger(input.shippingCostUsdCents)
  const landedCostEurCents = safeInteger(input.landedCostEurCents, 1)
  const maxSupplierPaymentUsdCents = safeInteger(input.maxSupplierPaymentUsdCents, 1)
  const fxUsdToEurRate = typeof input.fxUsdToEurRate === 'number' ? input.fxUsdToEurRate : Number(input.fxUsdToEurRate)
  const customsPolicy = input.customsPolicy

  if (!title || !logisticsName || !cjProductId || !cjVariantId || !cjVariantSku
    || !sourceCountryCode || !/^[A-Z]{2}$/.test(sourceCountryCode)
    || retailPriceEurCents === null || supplierUnitCostUsdCents === null || shippingCostUsdCents === null
    || landedCostEurCents === null || maxSupplierPaymentUsdCents === null
    || !Number.isFinite(fxUsdToEurRate) || fxUsdToEurRate <= 0
    || customsPolicy !== 'no_ioss_buyer_responsible') {
    return null
  }

  return {
    title,
    variantLabel: boundedText(input.variantLabel, 240),
    imageUrl: typeof input.imageUrl === 'string' && input.imageUrl.startsWith('https://') ? input.imageUrl : null,
    retailPriceEurCents,
    logisticsName,
    shippingEstimate: boundedText(input.shippingEstimate, 120),
    cjProductId,
    cjVariantId,
    cjVariantSku,
    sourceCountryCode,
    supplierUnitCostUsdCents,
    shippingCostUsdCents,
    landedCostEurCents,
    fxUsdToEurRate,
    maxSupplierPaymentUsdCents,
    customsPolicy: 'no_ioss_buyer_responsible',
  }
}

function productProperties(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  }
  if (typeof value !== 'string' || !value.trim()) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  } catch {
    // CJ occasionally returns the logistics property as a plain string.
  }
  return [value.trim()]
}

async function verifySupplierSnapshot(
  client: CjOrderProcessorDependencies['client'],
  snapshot: CjSupplierSnapshot,
): Promise<CjProductVariant> {
  let details: CjProductDetails
  let inventory: CjProductInventory
  try {
    ;[details, inventory] = await Promise.all([
      client.getProductDetails(snapshot.cjProductId),
      client.getProductInventory(snapshot.cjProductId),
    ])
  } catch {
    throw new Error('supplier_preflight_unavailable')
  }

  if (details.pid !== snapshot.cjProductId || String(details.saleStatus ?? details.status) !== '3') {
    throw new CjPreflightMismatch('supplier_product_unavailable')
  }
  const variant = (Array.isArray(details.variants) ? details.variants : [])
    .find((candidate) => candidate?.vid === snapshot.cjVariantId)
  const stock = verifiedStockByVariant(inventory).find((item) => item.variantId === snapshot.cjVariantId)
  const warehouse = stock?.warehouses.find((item) => item.countryCode === snapshot.sourceCountryCode)
  if (!variant || variant.variantSku !== snapshot.cjVariantSku || !warehouse || warehouse.quantity < 1) {
    throw new CjPreflightMismatch('supplier_stock_or_variant_changed')
  }

  const supplierPrice = usdToCents(variant.variantSellPrice)
  if (supplierPrice === null || supplierPrice !== snapshot.supplierUnitCostUsdCents) {
    throw new CjPreflightMismatch('supplier_cost_changed')
  }

  const weightGrams = Number(variant.variantWeight)
  const wrapWeightGrams = Number(details.packingWeight)
  const volumeMm3 = Number(variant.variantVolume)
  const properties = productProperties(details.productProEnSet)
  if (!Number.isFinite(weightGrams) || weightGrams <= 0
    || !Number.isFinite(wrapWeightGrams) || wrapWeightGrams <= 0
    || !Number.isFinite(volumeMm3) || volumeMm3 <= 0 || !properties.length) {
    throw new CjPreflightMismatch('supplier_shipping_specs_changed')
  }

  let quotes
  try {
    quotes = await client.calculateFreight({
      startCountryCode: snapshot.sourceCountryCode,
      endCountryCode: 'IE',
      variantId: snapshot.cjVariantId,
      sku: snapshot.cjVariantSku,
      quantity: 1,
      weightGrams,
      wrapWeightGrams,
      volumeMm3,
      productProperties: properties,
    })
  } catch {
    throw new Error('supplier_preflight_unavailable')
  }
  const quote = quotes.find((item) => (item.option?.enName ?? item.channel?.enName) === snapshot.logisticsName)
  const shippingCost = quote && !quote.errorEn ? selectedFreightTotalUsdCents(quote) : null
  if (shippingCost === null || shippingCost !== snapshot.shippingCostUsdCents) {
    throw new CjPreflightMismatch('supplier_shipping_cost_changed')
  }
  return variant
}

export async function processClaimedCjSupplierOrder(
  order: ClaimedCjSupplierOrder,
  dependencies: CjOrderProcessorDependencies,
): Promise<CjOrderProcessorResult> {
  const liveEnabled = dependencies.liveEnabled ?? isCjLiveOrderProcessingEnabled()
  if (!liveEnabled) return { orderId: order.id, status: 'skipped', step: order.cj_step, reason: 'live_processing_disabled' }
  if (order.status !== 'processing' || !order.cj_claim_token) {
    return { orderId: order.id, status: 'skipped', step: order.cj_step, reason: 'claim_missing' }
  }

  const now = dependencies.now ?? (() => new Date())
  const release = async (
    update: CjOrderUpdate,
    status: CjOrderProcessorResult['status'] = 'paid',
    reason?: string,
  ) => {
    await dependencies.updateOrder(order.id, order.cj_claim_token!, {
      ...update,
      status,
      cj_claim_token: null,
      cj_claim_expires_at: null,
      updated_at: now().toISOString(),
    })
    const step = typeof update.cj_step === 'string' ? update.cj_step : order.cj_step
    return {
      orderId: order.id,
      status,
      step,
      ...(reason ? { reason } : {}),
    } as CjOrderProcessorResult
  }
  const reconcile = async (reason: string) => release({
    cj_step: 'reconciliation_required',
    last_error_code: reason,
  }, 'reconciliation_required', reason)
  const requireRefund = async (reason: string, extra: CjOrderUpdate = {}) => release({
    ...extra,
    cj_step: 'reconciliation_required',
    last_error_code: reason,
  }, 'refund_required', reason)
  const markStageStarted = async (step: string) => dependencies.updateOrder(order.id, order.cj_claim_token!, {
    cj_step: step,
    last_error_code: null,
    updated_at: now().toISOString(),
  })

  const snapshot = parseCjSupplierSnapshot(order.catalogue_snapshot)
  if (!snapshot || order.currency.toLowerCase() !== 'eur' || !Number.isSafeInteger(order.amount_cents)
    || order.amount_cents !== snapshot.retailPriceEurCents || !order.stripe_payment_intent_id || !order.paid_at) {
    return requireRefund('paid_order_snapshot_invalid')
  }
  if (!meetsCjMinimumMargin(snapshot.landedCostEurCents, snapshot.retailPriceEurCents)) {
    return requireRefund('paid_order_margin_invalid')
  }

  const client = dependencies.client

  if (order.cj_step === 'ready_to_create') {
    let recipient: CjShippingRecipient
    let variant: CjProductVariant
    try {
      if (!order.recipient_ciphertext) throw new Error('recipient_missing')
      recipient = (dependencies.decryptRecipient ?? decryptCjRecipient)(order.recipient_ciphertext)
    } catch {
      return requireRefund('recipient_unavailable')
    }

    try {
      variant = await verifySupplierSnapshot(client, snapshot)
    } catch (error) {
      if (error instanceof CjPreflightMismatch) return requireRefund(error.code)
      if (order.cj_claim_attempts >= MAX_SAFE_PREFLIGHT_RETRIES) return requireRefund('supplier_preflight_retry_limit')
      return release({ last_error_code: 'supplier_preflight_unavailable' }, 'paid', 'supplier_preflight_unavailable')
    }

    const createInput: CjCreateOrderInput = {
      orderNumber: order.cj_order_number,
      shippingZip: recipient.postalCode,
      shippingProvince: recipient.province,
      shippingCity: recipient.city,
      shippingCounty: recipient.county,
      shippingPhone: recipient.phone,
      shippingCustomerName: recipient.name,
      shippingAddress: recipient.address1,
      shippingAddress2: recipient.address2,
      email: recipient.email,
      fromCountryCode: snapshot.sourceCountryCode,
      logisticName: snapshot.logisticsName,
      variantId: snapshot.cjVariantId,
      quantity: 1,
    }

    await markStageStarted('create_started')
    try {
      const created = await client.createOrderV3(createInput)
      if (!created.orderId) return reconcile('supplier_create_response_incomplete')
      return release({
        cj_step: 'order_created',
        cj_order_id: created.orderId,
        cj_status: created.orderStatus ?? null,
        last_error_code: null,
      }, 'paid')
    } catch {
      return reconcile('supplier_create_uncertain')
    }
  }

  if (order.cj_step === 'create_started') {
    try {
      const detail = await client.getOrderDetail(order.cj_order_number)
      const returnedNumber = detail.orderNumber ?? detail.orderNum
      const cjOrderId = detail.orderId ?? detail.cjOrderId
      if (cjOrderId && (!returnedNumber || returnedNumber === order.cj_order_number)) {
        return release({
          cj_step: 'order_created',
          cj_order_id: cjOrderId,
          cj_shipment_order_id: detail.shipmentOrderId ?? null,
          cj_status: detail.orderStatus ?? null,
          last_error_code: null,
        }, 'paid')
      }
    } catch {
      // Provider lookup errors are ambiguous; never submit a second create call.
    }
    return reconcile('supplier_create_reconciliation_required')
  }

  if (order.cj_step === 'order_created') {
    if (!order.cj_order_id) return reconcile('supplier_order_id_missing')
    await markStageStarted('cart_started')
    try {
      await client.addOrderToCart(order.cj_order_id)
      return release({ cj_step: 'cart_added', last_error_code: null }, 'paid')
    } catch {
      return reconcile('supplier_cart_uncertain')
    }
  }

  if (order.cj_step === 'cart_started') {
    // CJ's cart status is not authoritative enough to safely repeat Add Cart.
    return reconcile('supplier_cart_reconciliation_required')
  }

  if (order.cj_step === 'cart_added') {
    if (!order.cj_order_id) return reconcile('supplier_order_id_missing')
    await markStageStarted('confirm_started')
    try {
      const confirmed = await client.confirmOrderCart(order.cj_order_id)
      return release({
        cj_step: 'cart_confirmed',
        cj_shipment_order_id: confirmed.shipmentsId,
        last_error_code: null,
      }, 'paid')
    } catch {
      return reconcile('supplier_confirm_uncertain')
    }
  }

  if (order.cj_step === 'confirm_started') {
    try {
      const detail = await client.getOrderDetail(order.cj_order_number)
      if (detail.shipmentOrderId) {
        return release({
          cj_step: 'cart_confirmed',
          cj_shipment_order_id: detail.shipmentOrderId,
          cj_status: detail.orderStatus ?? null,
          last_error_code: null,
        }, 'paid')
      }
    } catch {
      // No duplicate confirm call after an ambiguous result.
    }
    return reconcile('supplier_confirm_reconciliation_required')
  }

  if (order.cj_step === 'cart_confirmed') {
    if (!order.cj_shipment_order_id) return reconcile('supplier_shipment_id_missing')
    await markStageStarted('parent_started')
    try {
      const parent = await client.saveGenerateParentOrder(order.cj_shipment_order_id)
      const paymentCents = parent.payableAmountUsdCents
      if (paymentCents === null || !Number.isSafeInteger(paymentCents) || paymentCents <= 0) {
        return requireRefund('supplier_payment_amount_unverified', {
          cj_pay_id: parent.payId,
          cj_parent_order_id: parent.parentOrderId ?? null,
        })
      }
      const withinCap = supplierPaymentWithinCap({
        supplierPaymentUsdCents: paymentCents,
        maxSupplierPaymentUsdCents: snapshot.maxSupplierPaymentUsdCents,
        paidEurCents: order.amount_cents,
        eurPerUsd: snapshot.fxUsdToEurRate,
      })
      if (!withinCap) {
        return requireRefund('supplier_payment_exceeds_approved_cap', {
          cj_pay_id: parent.payId,
          cj_parent_order_id: parent.parentOrderId ?? null,
          cj_supplier_payment_usd_cents: paymentCents,
        })
      }
      return release({
        cj_step: 'parent_generated',
        cj_pay_id: parent.payId,
        cj_parent_order_id: parent.parentOrderId ?? null,
        cj_supplier_payment_usd_cents: paymentCents,
        last_error_code: null,
      }, 'paid')
    } catch {
      return reconcile('supplier_parent_generation_uncertain')
    }
  }

  if (order.cj_step === 'parent_started') {
    // A second parent-generation call may create a second payable order.
    return reconcile('supplier_parent_reconciliation_required')
  }

  if (order.cj_step === 'parent_generated') {
    if (!order.cj_pay_id || !order.cj_shipment_order_id || order.cj_supplier_payment_usd_cents === null) {
      return requireRefund('supplier_payment_details_missing')
    }
    const withinCap = supplierPaymentWithinCap({
      supplierPaymentUsdCents: order.cj_supplier_payment_usd_cents,
      maxSupplierPaymentUsdCents: snapshot.maxSupplierPaymentUsdCents,
      paidEurCents: order.amount_cents,
      eurPerUsd: snapshot.fxUsdToEurRate,
    })
    if (!withinCap) return requireRefund('supplier_payment_exceeds_approved_cap')

    // Persist this before calling the only CJ endpoint that debits the balance.
    // Any crash or timeout after this point requires reconciliation, never a blind retry.
    await markStageStarted('payment_started')
    try {
      await client.payBalanceV2(order.cj_shipment_order_id, order.cj_pay_id)
      return release({
        cj_step: 'submitted',
        status: 'fulfilled',
        cj_status: 'payment_confirmed',
        last_error_code: null,
      }, 'fulfilled')
    } catch {
      return reconcile('supplier_payment_uncertain')
    }
  }

  if (order.cj_step === 'payment_started') {
    // The payment call may have succeeded before a process crash. Never call it twice.
    return reconcile('supplier_payment_reconciliation_required')
  }

  return reconcile(order.cj_step === 'submitted'
    ? 'supplier_order_state_unexpected'
    : 'supplier_order_step_unexpected')
}
