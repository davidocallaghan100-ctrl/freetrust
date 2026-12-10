/** Minimum retail price for a true gross margin on verified landed cost before VAT. */
export const CJ_MIN_GROSS_MARGIN = 0.2

export function minimumRetailPriceEurCents(landedCostEurCents: number): number | null {
  if (!Number.isSafeInteger(landedCostEurCents) || landedCostEurCents <= 0) return null
  return Math.ceil(landedCostEurCents / (1 - CJ_MIN_GROSS_MARGIN))
}

export function meetsCjMinimumMargin(landedCostEurCents: number, retailPriceEurCents: number): boolean {
  const minimum = minimumRetailPriceEurCents(landedCostEurCents)
  return minimum !== null && Number.isSafeInteger(retailPriceEurCents) && retailPriceEurCents >= minimum
}

export function supplierPaymentWithinCap(input: {
  supplierPaymentUsdCents: number
  maxSupplierPaymentUsdCents: number
  paidEurCents: number
  eurPerUsd: number
}): boolean {
  const { supplierPaymentUsdCents, maxSupplierPaymentUsdCents, paidEurCents, eurPerUsd } = input
  if (!Number.isSafeInteger(supplierPaymentUsdCents) || supplierPaymentUsdCents < 0) return false
  if (!Number.isSafeInteger(maxSupplierPaymentUsdCents) || maxSupplierPaymentUsdCents <= 0) return false
  if (!Number.isSafeInteger(paidEurCents) || paidEurCents <= 0) return false
  if (!Number.isFinite(eurPerUsd) || eurPerUsd <= 0) return false
  const paidUsdCents = Math.floor(paidEurCents / eurPerUsd)
  return supplierPaymentUsdCents <= Math.min(maxSupplierPaymentUsdCents, paidUsdCents)
}

/** Sandbox-only guard: require an explicit positive per-test maximum before simulated payment. */
export function sandboxPayableWithinApprovedMaximum(payableUsdCents: unknown, maxPayableUsdCents: unknown): boolean {
  return Number.isSafeInteger(payableUsdCents)
    && Number(payableUsdCents) > 0
    && Number.isSafeInteger(maxPayableUsdCents)
    && Number(maxPayableUsdCents) > 0
    && Number(payableUsdCents) <= Number(maxPayableUsdCents)
}

export function usdToCents(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const amount = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(amount) || amount < 0) return null
  const cents = Math.round(amount * 100)
  return Number.isSafeInteger(cents) ? cents : null
}
