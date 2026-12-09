export type WebsiteAnalyticsStatus = {
  tokenConfigured: boolean
  consentVerified: false
  metricsAvailable: false
  gateStatus: 'withheld'
  dashboardUrl: string
  note: string
  dailyPageViews: null
  weeklyPageViews: null
  monthlyPageViews: null
  uniqueVisitors: null
  topPages: []
  bounceIndicators: []
}

/**
 * Keep website traffic metrics withheld until optional analytics collection
 * and its consent gate have been independently verified. This is deliberately
 * fail-closed and does not make any request to Vercel.
 */
export function buildWebsiteAnalyticsStatus(tokenConfigured: boolean): WebsiteAnalyticsStatus {
  return {
    tokenConfigured,
    consentVerified: false,
    metricsAvailable: false,
    gateStatus: 'withheld',
    dashboardUrl: 'https://vercel.com/dashboard',
    note: 'Website traffic is withheld until optional analytics collection and consent enforcement are verified. No Vercel Analytics API request is made.',
    dailyPageViews: null,
    weeklyPageViews: null,
    monthlyPageViews: null,
    uniqueVisitors: null,
    topPages: [],
    bounceIndicators: [],
  }
}
