export type CustomOrderTermsSnapshot = {
  version: 1
  order_id: string
  buyer_id: string
  seller_id: string
  title: string
  description: string
  amount_cents: number
  currency: 'EUR'
  fee_rate_bps: 800
  fulfilment_type: 'service'
  settlement_terms: string
  accepted_at: string
}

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
): CustomOrderTermsSnapshot {
  if (!order.seller_id
    || customOrderAmountCents(order.amount, order.currency) !== amountCents
    || !Number.isSafeInteger(amountCents)
    || amountCents <= 0
    || !Number.isFinite(Date.parse(acceptedAt))) {
    throw new Error('Cannot snapshot invalid custom-order acceptance terms')
  }
  return {
    version: 1,
    order_id: order.id,
    buyer_id: order.buyer_id,
    seller_id: order.seller_id,
    title: order.title,
    description: order.notes ?? '',
    amount_cents: amountCents,
    currency: 'EUR',
    fee_rate_bps: 800,
    fulfilment_type: 'service',
    settlement_terms: 'Payment is collected by FreeTrust. Seller payout follows delivery and the buyer review period; an open dispute or refund reconciliation can pause payout.',
    accepted_at: acceptedAt,
  }
}

export function customOrderTermsMatch(
  snapshot: Record<string, unknown>,
  order: CustomOrderTermsSource,
  amountCents: number,
  acceptedAt: string | null,
): boolean {
  return snapshot.version === 1
    && snapshot.order_id === order.id
    && snapshot.buyer_id === order.buyer_id
    && snapshot.seller_id === order.seller_id
    && snapshot.title === order.title
    && snapshot.description === (order.notes ?? '')
    && snapshot.amount_cents === amountCents
    && customOrderAmountCents(order.amount, order.currency) === amountCents
    && snapshot.currency === 'EUR'
    && snapshot.fee_rate_bps === 800
    && snapshot.fulfilment_type === 'service'
    && typeof snapshot.settlement_terms === 'string'
    && snapshot.accepted_at === acceptedAt
}
