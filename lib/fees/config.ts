/** Single source of truth for standard FreeTrust marketplace fees. */
export const MARKETPLACE_FEE_POLICY = Object.freeze({
  version: 'marketplace-fixed-5x5-v1',
  buyerRateBps: 500,
  sellerRateBps: 500,
} as const)

export const MARKETPLACE_FEE_COPY = Object.freeze({
  buyerFeeLabel: `Buyer marketplace fee (${MARKETPLACE_FEE_POLICY.buyerRateBps / 100}%)`,
  sellerFeeLabel: `Seller fee (${MARKETPLACE_FEE_POLICY.sellerRateBps / 100}%, deducted from seller proceeds)`,
  disclosure: `Buyers pay a ${MARKETPLACE_FEE_POLICY.buyerRateBps / 100}% marketplace fee; sellers pay a ${MARKETPLACE_FEE_POLICY.sellerRateBps / 100}% fee deducted from seller proceeds.`,
  sellerFeeShortLabel: `${MARKETPLACE_FEE_POLICY.sellerRateBps / 100}% seller fee`,
})

export type MarketplaceItemType = 'product' | 'service'

export type MarketplaceFeeBreakdown = {
  feePolicyVersion: string
  itemSubtotalCents: number
  buyerFeeRateBps: number
  buyerFeeCents: number
  sellerFeeRateBps: number
  sellerFeeCents: number
  platformFeeCents: number
  sellerPayoutCents: number
  buyerTotalCents: number
}

function roundedBasisPointAmount(amountCents: number, rateBps: number): number | null {
  if (!Number.isSafeInteger(amountCents) || amountCents < 0
    || !Number.isSafeInteger(rateBps) || rateBps < 0 || rateBps > 10_000) return null

  const rounded = (BigInt(amountCents) * BigInt(rateBps) + BigInt(5_000)) / BigInt(10_000)
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return Number(rounded)
}

export function calculateFeeCentsAtRate(amountCents: number, rateBps: number): number | null {
  return roundedBasisPointAmount(amountCents, rateBps)
}

/** Both fees are calculated independently from the discounted item subtotal. */
export function calculateMarketplaceFeeBreakdown(
  itemSubtotalCents: number,
): MarketplaceFeeBreakdown | null {
  const buyerFeeCents = roundedBasisPointAmount(itemSubtotalCents, MARKETPLACE_FEE_POLICY.buyerRateBps)
  const sellerFeeCents = roundedBasisPointAmount(itemSubtotalCents, MARKETPLACE_FEE_POLICY.sellerRateBps)
  if (buyerFeeCents === null || sellerFeeCents === null || sellerFeeCents > itemSubtotalCents) return null

  const platformFeeCents = buyerFeeCents + sellerFeeCents
  const buyerTotalCents = itemSubtotalCents + buyerFeeCents
  if (!Number.isSafeInteger(platformFeeCents) || !Number.isSafeInteger(buyerTotalCents)) return null

  return {
    feePolicyVersion: MARKETPLACE_FEE_POLICY.version,
    itemSubtotalCents,
    buyerFeeRateBps: MARKETPLACE_FEE_POLICY.buyerRateBps,
    buyerFeeCents,
    sellerFeeRateBps: MARKETPLACE_FEE_POLICY.sellerRateBps,
    sellerFeeCents,
    platformFeeCents,
    sellerPayoutCents: itemSubtotalCents - sellerFeeCents,
    buyerTotalCents,
  }
}

/**
 * Read and validate an order's durable fee snapshot. Legacy rows have no
 * snapshot and return null; partially written or internally inconsistent
 * snapshots fail closed so settlement never guesses a current fee.
 */
export function readPersistedMarketplaceFeeSnapshot(
  order: Record<string, unknown>,
): MarketplaceFeeBreakdown | null {
  const snapshotKeys = [
    'item_subtotal_cents', 'buyer_fee_cents', 'seller_fee_cents', 'seller_payout_cents',
    'buyer_fee_rate_bps', 'seller_fee_rate_bps', 'fee_policy_version',
  ] as const
  if (snapshotKeys.every(key => order[key] === null || order[key] === undefined)) return null

  const cents = (key: string): number | null => {
    const value = order[key]
    if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) return null
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  const itemSubtotalCents = cents('item_subtotal_cents')
  const buyerFeeCents = cents('buyer_fee_cents')
  const sellerFeeCents = cents('seller_fee_cents')
  const sellerPayoutCents = cents('seller_payout_cents')
  const buyerFeeRateBps = cents('buyer_fee_rate_bps')
  const sellerFeeRateBps = cents('seller_fee_rate_bps')
  const paymentAmountCents = cents('payment_amount_cents')
  const feePolicyVersion = typeof order.fee_policy_version === 'string' ? order.fee_policy_version.trim() : ''

  if (itemSubtotalCents === null || itemSubtotalCents < 0
    || buyerFeeCents === null || buyerFeeCents < 0
    || sellerFeeCents === null || sellerFeeCents < 0
    || sellerPayoutCents === null || sellerPayoutCents < 0
    || buyerFeeRateBps === null || buyerFeeRateBps < 0 || buyerFeeRateBps > 10_000
    || sellerFeeRateBps === null || sellerFeeRateBps < 0 || sellerFeeRateBps > 10_000
    || !feePolicyVersion || paymentAmountCents === null
    || sellerFeeCents > itemSubtotalCents
    || sellerPayoutCents !== itemSubtotalCents - sellerFeeCents) {
    throw new Error('Persisted marketplace fee snapshot is incomplete or invalid')
  }

  if (feePolicyVersion !== MARKETPLACE_FEE_POLICY.version
    || buyerFeeRateBps !== MARKETPLACE_FEE_POLICY.buyerRateBps
    || sellerFeeRateBps !== MARKETPLACE_FEE_POLICY.sellerRateBps) {
    throw new Error('Persisted marketplace fee snapshot uses an unsupported policy or rate')
  }

  const expectedBuyerFeeCents = calculateFeeCentsAtRate(itemSubtotalCents, buyerFeeRateBps)
  const isBasketOrder = String(order.type ?? '').toLowerCase() === 'product_basket'
  const expectedSellerFeeCents = isBasketOrder
    ? null
    : calculateFeeCentsAtRate(itemSubtotalCents, sellerFeeRateBps)
  if (expectedBuyerFeeCents === null || buyerFeeCents !== expectedBuyerFeeCents
    || (!isBasketOrder && (expectedSellerFeeCents === null || sellerFeeCents !== expectedSellerFeeCents))) {
    throw new Error('Persisted marketplace fee snapshot does not match its fee policy')
  }

  const platformFeeCents = buyerFeeCents + sellerFeeCents
  const buyerTotalCents = itemSubtotalCents + buyerFeeCents
  if (!Number.isSafeInteger(platformFeeCents) || !Number.isSafeInteger(buyerTotalCents)
    || paymentAmountCents !== buyerTotalCents) {
    throw new Error('Persisted marketplace fee snapshot does not match the charged amount')
  }

  return {
    feePolicyVersion,
    itemSubtotalCents,
    buyerFeeRateBps,
    buyerFeeCents,
    sellerFeeRateBps,
    sellerFeeCents,
    platformFeeCents,
    sellerPayoutCents,
    buyerTotalCents,
  }
}

/** Split a fee across basket lines with deterministic largest-remainder allocation. */
export function allocateMarketplaceFeeCents(totalFeeCents: number, subtotals: number[]): number[] | null {
  if (!Number.isSafeInteger(totalFeeCents) || totalFeeCents < 0
    || subtotals.some(value => !Number.isSafeInteger(value) || value < 0)) return null
  const totalSubtotal = subtotals.reduce((sum, value) => sum + value, 0)
  if (!Number.isSafeInteger(totalSubtotal)) return null
  if (subtotals.length === 0) return totalFeeCents === 0 ? [] : null
  if (totalSubtotal === 0) return totalFeeCents === 0 ? subtotals.map(() => 0) : null

  const shares = subtotals.map((subtotal, index) => {
    const numerator = BigInt(totalFeeCents) * BigInt(subtotal)
    const denominator = BigInt(totalSubtotal)
    return {
      index,
      cents: Number(numerator / denominator),
      remainder: numerator % denominator,
    }
  })
  let remaining = totalFeeCents - shares.reduce((sum, share) => sum + share.cents, 0)
  const ranked = [...shares].sort((left, right) => {
    if (left.remainder === right.remainder) return left.index - right.index
    return left.remainder > right.remainder ? -1 : 1
  })
  for (let index = 0; index < remaining; index += 1) shares[ranked[index].index].cents += 1
  return shares.map(share => share.cents)
}

/** Refund the buyer fee in proportion to the item subtotal refunded. */
export function calculateProRataBuyerFeeRefundCents(
  buyerFeeCents: number,
  originalItemSubtotalCents: number,
  refundedItemSubtotalCents: number,
): number | null {
  if (!Number.isSafeInteger(buyerFeeCents) || buyerFeeCents < 0
    || !Number.isSafeInteger(originalItemSubtotalCents) || originalItemSubtotalCents <= 0
    || !Number.isSafeInteger(refundedItemSubtotalCents) || refundedItemSubtotalCents < 0) return null
  const refundBase = Math.min(originalItemSubtotalCents, refundedItemSubtotalCents)
  const rounded = (BigInt(buyerFeeCents) * BigInt(refundBase) * BigInt(2) + BigInt(originalItemSubtotalCents))
    / (BigInt(2) * BigInt(originalItemSubtotalCents))
  return Math.min(buyerFeeCents, Number(rounded))
}

/**
 * Allocate the seller-fee reversal only after seller funds are recovered.
 * The amount is capped by the un-reversed seller fee and uses cumulative
 * half-up rounding, so sequential partial refunds cannot over-reverse it.
 */
export function calculateProRataSellerFeeReversalCents(
  sellerFeeCents: number,
  originalSellerPayoutCents: number,
  sellerFundsRecoveredCents: number,
  previouslyReversedSellerFeeCents: number,
): number | null {
  const values = [sellerFeeCents, originalSellerPayoutCents, sellerFundsRecoveredCents, previouslyReversedSellerFeeCents]
  if (values.some(value => !Number.isSafeInteger(value) || value < 0)
    || originalSellerPayoutCents <= 0
    || sellerFeeCents > originalSellerPayoutCents
    || previouslyReversedSellerFeeCents > sellerFeeCents) return null

  const recovered = Math.min(sellerFundsRecoveredCents, originalSellerPayoutCents)
  const cumulativeTarget = (BigInt(sellerFeeCents) * BigInt(recovered) * BigInt(2) + BigInt(originalSellerPayoutCents))
    / (BigInt(2) * BigInt(originalSellerPayoutCents))
  return Math.max(0, Math.min(sellerFeeCents - previouslyReversedSellerFeeCents,
    Number(cumulativeTarget) - previouslyReversedSellerFeeCents))
}
