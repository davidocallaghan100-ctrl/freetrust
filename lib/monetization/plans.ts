export type MonetizationPlan = 'professional' | 'business'
export type MonetizationOwnerType = 'personal' | 'business' | 'organisation'
export type BillingInterval = 'month' | 'year'

export const FREETRUST_PLAN_CATALOG = {
  professional: {
    name: 'Professional',
    monthlyAmountCents: 1900,
    annualAmountCents: 19000,
    // Professional is the individual plan and is also available to managed
    // businesses/organisations; the team-focused Business tier is entity-only.
    supportedOwnerTypes: ['personal', 'business', 'organisation'] as const,
    features: {
      advancedAnalytics: true,
      profileVisitors: true,
      contentPerformance: true,
      listingPerformance: true,
      businessAnalytics: false,
      teamAnalytics: false,
      promotionTools: true,
    },
  },
  business: {
    name: 'Business',
    monthlyAmountCents: 4900,
    annualAmountCents: 49000,
    supportedOwnerTypes: ['business', 'organisation'] as const,
    features: {
      advancedAnalytics: true,
      profileVisitors: true,
      contentPerformance: true,
      listingPerformance: true,
      businessAnalytics: true,
      teamAnalytics: true,
      promotionTools: true,
    },
  },
} as const

export const FREE_FEATURES = {
  advancedAnalytics: false,
  profileVisitors: false,
  contentPerformance: false,
  listingPerformance: false,
  businessAnalytics: false,
  teamAnalytics: false,
  promotionTools: false,
} as const

export function isMonetizationPlan(value: unknown): value is MonetizationPlan {
  return value === 'professional' || value === 'business'
}

export function isOwnerType(value: unknown): value is MonetizationOwnerType {
  return value === 'personal' || value === 'business' || value === 'organisation'
}

export function isBillingInterval(value: unknown): value is BillingInterval {
  return value === 'month' || value === 'year'
}

export function isPlanAllowedForOwner(plan: MonetizationPlan, ownerType: MonetizationOwnerType): boolean {
  return (FREETRUST_PLAN_CATALOG[plan].supportedOwnerTypes as readonly string[]).includes(ownerType)
}

export function getPlanAmountCents(plan: MonetizationPlan, interval: BillingInterval): number {
  return interval === 'month'
    ? FREETRUST_PLAN_CATALOG[plan].monthlyAmountCents
    : FREETRUST_PLAN_CATALOG[plan].annualAmountCents
}

export function getPriceEnvironmentKey(plan: MonetizationPlan, interval: BillingInterval): string {
  const planKey = plan.toUpperCase()
  const intervalKey = interval === 'month' ? 'MONTHLY' : 'ANNUAL'
  return `STRIPE_PRICE_FREETRUST_${planKey}_${intervalKey}`
}

export function getConfiguredPriceId(
  plan: MonetizationPlan,
  interval: BillingInterval,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const value = env[getPriceEnvironmentKey(plan, interval)]?.trim()
  return value || null
}

export function resolvePlanForStripePrice(
  priceId: string,
  env: Record<string, string | undefined> = process.env,
): { plan: MonetizationPlan; billingInterval: BillingInterval } | null {
  for (const plan of ['professional', 'business'] as const) {
    for (const billingInterval of ['month', 'year'] as const) {
      if (getConfiguredPriceId(plan, billingInterval, env) === priceId) {
        return { plan, billingInterval }
      }
    }
  }
  return null
}
