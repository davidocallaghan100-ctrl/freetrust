/** Identify the Stripe account mode without making a provider request. */
export function getConfiguredStripeLivemode(secretKey = process.env.STRIPE_SECRET_KEY): boolean {
  const key = secretKey?.trim() ?? ''
  if (/^(sk|rk)_live_[A-Za-z0-9]+$/.test(key)) return true
  if (/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) return false
  throw new Error('A mode-identifiable Stripe secret key is required for campaign funding')
}

/** Production Vercel deployments may not collect test-mode ad funding. */
export function assertAdFundingEnvironment(
  livemode: boolean,
  deployment = process.env.VERCEL_ENV,
): void {
  if (deployment === 'production' && !livemode) {
    throw new Error('Test-mode Checkout cannot fund production advertising campaigns')
  }
}
