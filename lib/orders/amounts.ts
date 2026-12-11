import {
  calculateFeeCentsAtRate,
  calculateMarketplaceFeeBreakdown,
  MARKETPLACE_FEE_POLICY,
  readPersistedMarketplaceFeeSnapshot,
} from '../fees/config.ts'

type OrderRecord = Record<string, unknown>

function numericValue(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && !value.trim()) return null
  const number = Number(value)
  return Number.isFinite(number) && Number.isSafeInteger(Math.round(number)) ? number : null
}

/** Rent & Share escrow rows use `in_person` and store `amount` in EUR. */
export function isRentShareOrder(order: OrderRecord): boolean {
  const type = String(order.type ?? '').toLowerCase()
  const normalisedType = type.replace(/[^a-z]/g, '')
  const deliveryType = String(order.delivery_type ?? '').toLowerCase()
  const notes = typeof order.notes === 'string' ? order.notes : ''
  return deliveryType === 'in_person'
    || normalisedType.includes('rentshare')
    || /^rent\s*&\s*share booking\b/i.test(notes)
}

/**
 * Return the buyer-facing order total in integer cents.
 *
 * Standard product/service checkout stores `orders.amount` in cents, with
 * discounted service checkouts recording the actual charge in
 * `payment_amount_cents`. Custom proposals and legacy Rent & Share rows store
 * `amount` in major EUR units. Unknown schemas intentionally return null
 * instead of rendering a plausible but incorrect amount.
 */
export function orderAmountCents(order: OrderRecord): number | null {
  const explicitAmountCents = numericValue(order.payment_amount_cents)
  if (explicitAmountCents !== null && explicitAmountCents >= 0) {
    return Math.round(explicitAmountCents)
  }

  const amount = numericValue(order.amount)
  if (amount === null || amount < 0) return null

  const type = String(order.type ?? '').toLowerCase()
  if (type === 'custom' || isRentShareOrder(order)) return Math.round(amount * 100)
  if (['product', 'service', 'gig', 'product_basket'].includes(type)) return Math.round(amount)
  return null
}

/** Match the release path while preserving accepted v1 custom-order terms. */
export function sellerFeeCents(order: OrderRecord, grossCents: number): number {
  const gross = Number.isFinite(grossCents) ? Math.max(0, Math.round(grossCents)) : 0
  const recordedFee = numericValue(order.seller_fee_cents)
  if (recordedFee !== null && recordedFee >= 0) {
    return Math.min(gross, Math.max(0, Math.round(recordedFee)))
  }

  if (isRentShareOrder(order)) return 0
  const itemType = String(order.type ?? '').toLowerCase()
  const recordedRate = numericValue(order.seller_fee_rate_bps)
  const customSnapshot = order.custom_order_terms_snapshot
  const customRate = customSnapshot && typeof customSnapshot === 'object' && !Array.isArray(customSnapshot)
    ? numericValue((customSnapshot as Record<string, unknown>).fee_rate_bps)
    : null
  const feePolicyVersion = typeof order.fee_policy_version === 'string' ? order.fee_policy_version : null

  if (feePolicyVersion === MARKETPLACE_FEE_POLICY.version && ['product', 'service', 'gig', 'custom'].includes(itemType)) {
    return calculateMarketplaceFeeBreakdown(gross)?.sellerFeeCents ?? 0
  }

  // Preserve pre-policy order economics when no durable fee snapshot exists.
  // Accepted custom-order v1 terms remain at 800 bps until versioned forward.
  const legacyRateBps = itemType === 'product' ? 500 : 800
  const rateBps = recordedRate ?? (itemType === 'custom' ? customRate : null) ?? legacyRateBps
  return Math.min(gross, calculateFeeCentsAtRate(gross, rateBps) ?? 0)
}

/** Use stored proceeds when present; otherwise mirror the release fee rule. */
export function sellerPayoutCents(order: OrderRecord, grossCents: number): number {
  const gross = Number.isFinite(grossCents) ? Math.max(0, Math.round(grossCents)) : 0
  const recordedPayout = numericValue(order.seller_payout_cents)
  if (recordedPayout !== null && recordedPayout >= 0) {
    return Math.min(gross, Math.max(0, Math.round(recordedPayout)))
  }
  return Math.max(0, gross - sellerFeeCents(order, gross))
}

export type SellerEarningsCents = {
  grossCents: number
  sellerFeeCents: number
  sellerPayoutCents: number
}

/**
 * Resolve seller-facing gross, fee, and net from a durable snapshot when one
 * exists, otherwise preserve the applicable legacy/custom-order terms.
 */
export function sellerEarningsCents(order: OrderRecord): SellerEarningsCents | null {
  const snapshotKeys = [
    'item_subtotal_cents', 'buyer_fee_cents', 'seller_fee_cents', 'seller_payout_cents',
    'buyer_fee_rate_bps', 'seller_fee_rate_bps', 'fee_policy_version',
  ]
  const hasSnapshotData = snapshotKeys.some(key => order[key] !== null && order[key] !== undefined)

  if (hasSnapshotData) {
    const snapshot = readPersistedMarketplaceFeeSnapshot(order)
    if (!snapshot) throw new Error('Persisted marketplace fee snapshot is missing')
    return {
      grossCents: snapshot.itemSubtotalCents,
      sellerFeeCents: snapshot.sellerFeeCents,
      sellerPayoutCents: snapshot.sellerPayoutCents,
    }
  }

  const grossCents = orderAmountCents(order)
  if (grossCents === null) return null
  const feeCents = sellerFeeCents(order, grossCents)
  const payoutCents = sellerPayoutCents(order, grossCents)
  if (!Number.isSafeInteger(feeCents) || !Number.isSafeInteger(payoutCents)
    || feeCents < 0 || payoutCents < 0 || feeCents + payoutCents !== grossCents) {
    throw new Error('Legacy seller fee and payout do not reconcile to the saved order amount')
  }
  return { grossCents, sellerFeeCents: feeCents, sellerPayoutCents: payoutCents }
}
