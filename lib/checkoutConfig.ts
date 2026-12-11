import { calculateMarketplaceFeeBreakdown, MARKETPLACE_FEE_COPY, MARKETPLACE_FEE_POLICY } from './fees/config.ts'

export const FREETRUST_PRODUCT_FEE_RATE = MARKETPLACE_FEE_POLICY.sellerRateBps / 10_000
export const FREETRUST_PRODUCT_FEE_LABEL = MARKETPLACE_FEE_COPY.sellerFeeShortLabel

export function centsFromEur(amount: number | null | undefined): number {
  if (!amount || !Number.isFinite(amount) || amount <= 0) return 0
  return Math.round(amount * 100)
}

export function eurFromCents(cents: number): number {
  return Math.round((cents / 100) * 100) / 100
}

export function calculateProductBasketTotals(subtotalCents: number) {
  const fees = calculateMarketplaceFeeBreakdown(subtotalCents)
  if (!fees) throw new Error('Invalid marketplace basket subtotal')

  return {
    subtotalCents: fees.itemSubtotalCents,
    buyerFeeCents: fees.buyerFeeCents,
    sellerFeeCents: fees.sellerFeeCents,
    platformFeeCents: fees.platformFeeCents,
    sellerPayoutCents: fees.sellerPayoutCents,
    feePolicyVersion: fees.feePolicyVersion,
    totalCents: fees.buyerTotalCents,
  }
}

export function formatEuroFromCents(cents: number): string {
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(cents / 100)
}
