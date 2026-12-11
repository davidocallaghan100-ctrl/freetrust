import { calculateMarketplaceFeeBreakdown, type MarketplaceFeeBreakdown } from '../fees/config.ts'

type CustomOrderTermsBase = {
  order_id: string
  buyer_id: string
  seller_id: string
  title: string
  description: string
  amount_cents: number
  currency: 'EUR'
  fulfilment_type: 'service'
  settlement_terms: string
  accepted_at: string
}

export type LegacyCustomOrderTermsSnapshot = CustomOrderTermsBase & {
  version: 1
  fee_rate_bps: 800
}

export type FixedFeeCustomOrderTermsSnapshot = CustomOrderTermsBase & {
  version: 2
  item_subtotal_cents: number
  buyer_fee_cents: number
  seller_fee_cents: number
  seller_payout_cents: number
  buyer_fee_rate_bps: 500
  seller_fee_rate_bps: 500
  buyer_total_cents: number
  fee_policy_version: 'marketplace-fixed-5x5-v1'
}

export type CustomOrderTermsSnapshot = LegacyCustomOrderTermsSnapshot | FixedFeeCustomOrderTermsSnapshot

export type CustomOrderTermsSource = {
  id: string
  buyer_id: string
  seller_id: string | null
  title: string
  notes: string | null
  amount: number | string
  currency: string | null
}

export function customOrderAmountCents(amount: number | string, currency: string | null): number | null {
  if (currency?.toUpperCase() !== 'EUR') return null
  const eur = typeof amount === 'number' ? amount : Number(amount)
  if (!Number.isFinite(eur) || eur <= 0) return null
  const exactCents = eur * 100
  const cents = Math.round(exactCents)
  if (!Number.isSafeInteger(cents) || cents <= 0 || Math.abs(exactCents - cents) > 1e-6) return null
  return cents
}

export function buildCustomOrderTermsSnapshot(
  order: CustomOrderTermsSource,
  amountCents: number,
  acceptedAt: string,
  feeBreakdown?: MarketplaceFeeBreakdown | null,
): CustomOrderTermsSnapshot {
  if (!order.seller_id
    || customOrderAmountCents(order.amount, order.currency) !== amountCents
    || !Number.isSafeInteger(amountCents)
    || amountCents <= 0
    || !Number.isFinite(Date.parse(acceptedAt))) {
    throw new Error('Cannot snapshot invalid custom-order acceptance terms')
  }
  const terms: CustomOrderTermsBase = {
    order_id: order.id,
    buyer_id: order.buyer_id,
    seller_id: order.seller_id,
    title: order.title,
    description: order.notes ?? '',
    amount_cents: amountCents,
    currency: 'EUR',
    fulfilment_type: 'service',
    settlement_terms: 'Payment is collected by FreeTrust. Seller payout follows delivery and the buyer review period; an open dispute or refund reconciliation can pause payout.',
    accepted_at: acceptedAt,
  }

  if (feeBreakdown) {
    if (feeBreakdown.itemSubtotalCents !== amountCents
      || feeBreakdown.feePolicyVersion !== 'marketplace-fixed-5x5-v1') {
      throw new Error('Cannot snapshot mismatched custom-order marketplace fees')
    }
    return {
      ...terms,
      version: 2,
      item_subtotal_cents: feeBreakdown.itemSubtotalCents,
      buyer_fee_cents: feeBreakdown.buyerFeeCents,
      seller_fee_cents: feeBreakdown.sellerFeeCents,
      seller_payout_cents: feeBreakdown.sellerPayoutCents,
      buyer_fee_rate_bps: 500,
      seller_fee_rate_bps: 500,
      buyer_total_cents: feeBreakdown.buyerTotalCents,
      fee_policy_version: 'marketplace-fixed-5x5-v1',
    }
  }

  // Proposals created before fee snapshots retain their v1 seller-only 8% terms.
  return { ...terms, version: 1, fee_rate_bps: 800 }
}

export function customOrderTermsMatch(
  snapshot: Record<string, unknown>,
  order: CustomOrderTermsSource,
  amountCents: number,
  acceptedAt: string | null,
): boolean {
  const commonTermsMatch = snapshot.order_id === order.id
    && snapshot.buyer_id === order.buyer_id
    && snapshot.seller_id === order.seller_id
    && snapshot.title === order.title
    && snapshot.description === (order.notes ?? '')
    && snapshot.amount_cents === amountCents
    && customOrderAmountCents(order.amount, order.currency) === amountCents
    && snapshot.currency === 'EUR'
    && snapshot.fulfilment_type === 'service'
    && typeof snapshot.settlement_terms === 'string'
    && snapshot.accepted_at === acceptedAt

  if (snapshot.version === 1) {
    return commonTermsMatch && snapshot.fee_rate_bps === 800
  }

  if (snapshot.version === 2) {
    const fees = calculateMarketplaceFeeBreakdown(amountCents)
    return commonTermsMatch
      && fees !== null
      && snapshot.item_subtotal_cents === fees.itemSubtotalCents
      && snapshot.buyer_fee_cents === fees.buyerFeeCents
      && snapshot.seller_fee_cents === fees.sellerFeeCents
      && snapshot.seller_payout_cents === fees.sellerPayoutCents
      && snapshot.buyer_fee_rate_bps === fees.buyerFeeRateBps
      && snapshot.seller_fee_rate_bps === fees.sellerFeeRateBps
      && snapshot.buyer_total_cents === fees.buyerTotalCents
      && snapshot.fee_policy_version === fees.feePolicyVersion
  }

  return false
}
