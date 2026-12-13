/**
 * Countries where FreeTrust's Ireland-based Stripe Connect platform can use
 * standard cross-border payouts. Stripe Express supports additional account
 * countries, but Stripe limits self-serve cross-border payouts to the EEA,
 * United Kingdom, United States, Canada, and Switzerland for an EEA platform.
 *
 * Source: https://docs.stripe.com/connect/cross-border-payouts
 * Verified 2026-12-13. Stripe fixes a connected account's country at creation.
 */
export const STRIPE_CONNECT_COUNTRY_CODES = [
  'AT', 'BE', 'BG', 'CA', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI',
  'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV',
  'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'US',
] as const

export type StripeConnectCountryCode = (typeof STRIPE_CONNECT_COUNTRY_CODES)[number]

const supportedCountryCodes = new Set<string>(STRIPE_CONNECT_COUNTRY_CODES)

export function normalizeStripeConnectCountryCode(
  value: unknown,
): StripeConnectCountryCode | null {
  if (typeof value !== 'string') return null
  const code = value.trim().toUpperCase()
  return supportedCountryCodes.has(code) ? code as StripeConnectCountryCode : null
}
