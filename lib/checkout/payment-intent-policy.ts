/** Marketplace purchases must use the order-backed checkout and fee snapshot. */
const MARKETPLACE_PAYMENT_INTENT_TYPES = new Set([
  'product',
  'service',
  'gig',
  'custom',
  'product_purchase',
  'service_purchase',
  'product_basket',
  'cart',
  'cart_checkout',
])

const ALLOWED_DIRECT_PAYMENT_INTENT_TYPES = new Set(['event_ticket', 'wallet_topup'])

export function isDirectMarketplacePaymentIntentType(type: unknown): boolean {
  return typeof type === 'string' && MARKETPLACE_PAYMENT_INTENT_TYPES.has(type)
}

/** This generic wallet endpoint is only used by the event-ticket and wallet UI. */
export function isAllowedDirectPaymentIntentType(type: unknown): type is 'event_ticket' | 'wallet_topup' {
  return typeof type === 'string' && ALLOWED_DIRECT_PAYMENT_INTENT_TYPES.has(type)
}
