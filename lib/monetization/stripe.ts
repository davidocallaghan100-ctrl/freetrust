import Stripe from 'stripe'
import {
  getConfiguredPriceId,
  getPlanAmountCents,
  getPriceEnvironmentKey,
  type BillingInterval,
  type MonetizationPlan,
} from '@/lib/monetization/plans'
import { getStripeSecretLivemode } from '@/lib/monetization/stripeMode'

export class StripeConfigurationError extends Error {
  readonly code: string
  readonly requiredConfiguration?: string

  constructor(message: string, requiredConfiguration?: string, code = 'stripe_configuration_required') {
    super(message)
    this.name = 'StripeConfigurationError'
    this.code = code
    this.requiredConfiguration = requiredConfiguration
  }
}

/** Resolve the Stripe mode from a supported secret-key prefix without a provider call. */
export function getMonetizationStripeLivemode(secretKey = process.env.STRIPE_SECRET_KEY): boolean {
  const livemode = getStripeSecretLivemode(secretKey)
  if (livemode !== null) return livemode
  throw new StripeConfigurationError(
    'A mode-identifiable Stripe secret key is required for subscription billing',
    'STRIPE_SECRET_KEY',
    'stripe_mode_unavailable',
  )
}

export function getMonetizationStripe(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim()
  if (!secretKey) {
    throw new StripeConfigurationError('Stripe is not configured', 'STRIPE_SECRET_KEY')
  }
  getMonetizationStripeLivemode(secretKey)
  return new Stripe(secretKey, { apiVersion: '2024-04-10' })
}

export function requireConfiguredPriceId(plan: MonetizationPlan, interval: BillingInterval): string {
  const priceId = getConfiguredPriceId(plan, interval)
  if (!priceId) {
    const key = getPriceEnvironmentKey(plan, interval)
    throw new StripeConfigurationError(`The Stripe price for ${plan} (${interval}) is not configured`, key)
  }
  return priceId
}

/**
 * Price IDs are server configuration, but still validate their Stripe object
 * before creating Checkout sessions or changing a subscription. This catches
 * accidentally pointing a production deploy at the wrong currency/interval.
 */
export async function getVerifiedPlanPrice(
  stripe: Stripe,
  plan: MonetizationPlan,
  interval: BillingInterval,
): Promise<Stripe.Price> {
  const priceId = requireConfiguredPriceId(plan, interval)
  let price: Stripe.Price
  try {
    price = await stripe.prices.retrieve(priceId)
  } catch (error) {
    console.error('[monetization] configured Stripe price could not be loaded:', error)
    throw new StripeConfigurationError('The configured Stripe price could not be verified', getPriceEnvironmentKey(plan, interval), 'stripe_price_invalid')
  }

  const expectedAmount = getPlanAmountCents(plan, interval)
  const expectedInterval = interval === 'month' ? 'month' : 'year'
  if (
    !price.active
    || price.currency.toLowerCase() !== 'eur'
    || price.unit_amount !== expectedAmount
    || price.recurring?.interval !== expectedInterval
  ) {
    throw new StripeConfigurationError(
      `The configured Stripe price must be active, EUR ${expectedAmount} cents, recurring ${expectedInterval}`,
      getPriceEnvironmentKey(plan, interval),
      'stripe_price_mismatch',
    )
  }

  return price
}

export function getFreeTrustBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_BASE_URL?.trim()
  if (!configured) return 'https://freetrust.co'
  try {
    const url = new URL(configured)
    if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      throw new Error('Base URL must use HTTPS')
    }
    return url.origin
  } catch {
    throw new StripeConfigurationError('NEXT_PUBLIC_BASE_URL must be a valid HTTPS URL', 'NEXT_PUBLIC_BASE_URL')
  }
}
