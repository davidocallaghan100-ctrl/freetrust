export type SalesAiOnePlacement = 'landing' | 'feed-rail' | 'feed-inline'

export const SALES_AI_ONE_WEBSITE = 'https://www.salesai.one/'

export const SALES_AI_ONE_STATIC_PARTNER = {
  id: 'sales-ai-one-feed-partner',
  name: 'Sales AI One',
  headline: 'Get sales for your offering',
  description: 'Sales AI One helps founders find leads, follow up, and close more deals.',
  placement: 'Discover feed · after organic post 4',
  destinationUrl: SALES_AI_ONE_WEBSITE,
  type: 'static_partner' as const,
  isAdminFree: true,
  performanceTracked: false,
}

export function salesAiOneReferralHref(placement: SalesAiOnePlacement): string {
  const url = new URL(SALES_AI_ONE_WEBSITE)
  url.searchParams.set('utm_source', 'freetrust')
  url.searchParams.set('utm_medium', 'partner_ad')
  url.searchParams.set('utm_campaign', 'freetrust_sponsored_space')
  url.searchParams.set('utm_content', placement)
  return url.toString()
}
