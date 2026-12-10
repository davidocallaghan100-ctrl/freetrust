/** Parse Stripe test/live mode from supported server secret-key prefixes. */
export function getStripeSecretLivemode(secretKey: string | null | undefined): boolean | null {
  const key = secretKey?.trim() ?? ''
  if (/^(sk|rk)_live_[A-Za-z0-9]+$/.test(key)) return true
  if (/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) return false
  return null
}
