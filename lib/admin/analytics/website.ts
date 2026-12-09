import { resolveAdminOverviewPeriod } from './overview.ts'

export const WEBSITE_ANALYTICS_CONSENT_START = '2026-12-09T18:00:00.000Z'
export const WEBSITE_ANALYTICS_PROJECT_ID = 'prj_jBFveWFblQOPSdQW0CcKLuZOUoJ8'
export const WEBSITE_ANALYTICS_TEAM_ID = 'team_IilnGQ8WB3Gooz58Mwim5rlA'

type NamedCount = { name: string; count: number }

export type WebsiteAnalyticsStatus = {
  tokenConfigured: boolean
  consentVerified: boolean
  metricsAvailable: boolean
  gateStatus: 'withheld' | 'available'
  dashboardUrl: string
  note: string
  dailyPageViews: number | null
  weeklyPageViews: number | null
  monthlyPageViews: number | null
  uniqueVisitors: number | null
  topPages: NamedCount[]
  bounceIndicators: NamedCount[]
}

type WebsiteAnalyticsOptions = {
  token?: string | null
  projectId?: string | null
  teamId?: string | null
  now?: Date
  consentGateVerified: boolean
  fetcher?: typeof fetch
}

type CountResult = { pageviews: number; visitors: number }

const DASHBOARD_URL = 'https://vercel.com/dashboard'
const SITE_FILTER = "environment eq 'production' and not startswith(route, '/admin') and not startswith(route, '/api')"

function emptyStatus(tokenConfigured: boolean, consentVerified: boolean, note: string): WebsiteAnalyticsStatus {
  return {
    tokenConfigured,
    consentVerified,
    metricsAvailable: false,
    gateStatus: 'withheld',
    dashboardUrl: DASHBOARD_URL,
    note,
    dailyPageViews: null,
    weeklyPageViews: null,
    monthlyPageViews: null,
    uniqueVisitors: null,
    topPages: [],
    bounceIndicators: [],
  }
}

function safeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function readCount(payload: unknown): CountResult | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const data = (payload as { data?: unknown }).data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const row = data as { pageviews?: unknown; visitors?: unknown }
  const pageviews = safeCount(row.pageviews)
  const visitors = safeCount(row.visitors)
  return pageviews == null || visitors == null ? null : { pageviews, visitors }
}

function readTopPages(payload: unknown): NamedCount[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const rows = (payload as { data?: unknown }).data
  if (!Array.isArray(rows)) return []

  return rows.flatMap((value): NamedCount[] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return []
    const row = value as { route?: unknown; pageviews?: unknown }
    const route = typeof row.route === 'string' ? row.route.trim() : ''
    const count = safeCount(row.pageviews)
    if (!route.startsWith('/') || route.startsWith('/admin') || route.startsWith('/api') || route.includes('?') || route.includes('#') || count == null) return []
    return [{ name: route.slice(0, 120), count }]
  }).slice(0, 5)
}

function consentWindowStart(periodStart: string): string {
  const start = Date.parse(periodStart)
  const consentStart = Date.parse(WEBSITE_ANALYTICS_CONSENT_START)
  return new Date(Math.max(start, consentStart)).toISOString()
}

function endpointUrl(path: string, input: {
  projectId: string
  teamId: string
  since: string
  until: string
  by?: string
  limit?: number
}): string {
  const url = new URL(`https://api.vercel.com/v1/query/web-analytics/visits/${path}`)
  url.searchParams.set('projectId', input.projectId)
  url.searchParams.set('teamId', input.teamId)
  url.searchParams.set('since', input.since)
  url.searchParams.set('until', input.until)
  url.searchParams.set('filter', SITE_FILTER)
  if (input.by) url.searchParams.set('by', input.by)
  if (input.limit) url.searchParams.set('limit', String(input.limit))
  return url.toString()
}

async function readJson(fetcher: typeof fetch, url: string, token: string): Promise<unknown | null> {
  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(2500),
    })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

/**
 * Read only Vercel's aggregate visits endpoints. The Admin API must pass the
 * verified-consent flag explicitly; credentials alone never open this gate.
 * The first partial deployment hour is excluded conservatively.
 */
export async function getWebsiteAnalyticsStatus(options: WebsiteAnalyticsOptions): Promise<WebsiteAnalyticsStatus> {
  const token = options.token?.trim() ?? ''
  const tokenConfigured = Boolean(token)

  if (!options.consentGateVerified) {
    return emptyStatus(tokenConfigured, false, 'Website traffic is withheld because the production analytics consent gate is not verified. No Vercel request was made.')
  }

  const projectId = options.projectId?.trim() || WEBSITE_ANALYTICS_PROJECT_ID
  const teamId = options.teamId?.trim() || WEBSITE_ANALYTICS_TEAM_ID
  if (!tokenConfigured) {
    return emptyStatus(false, true, `Consent-gated collection is verified. Add the dedicated VERCEL_ANALYTICS_TOKEN server secret to load real traffic; no placeholder data is shown. Reporting starts at ${WEBSITE_ANALYTICS_CONSENT_START} UTC.`)
  }

  const now = options.now ?? new Date()
  if (!Number.isFinite(now.getTime())) {
    return emptyStatus(true, true, 'Website traffic is withheld because the reporting time is invalid. No metrics were returned.')
  }

  const until = now.toISOString()
  const daily = resolveAdminOverviewPeriod('today', null, null, now)
  const weekly = resolveAdminOverviewPeriod('7d', null, null, now)
  const monthly = resolveAdminOverviewPeriod('30d', null, null, now)
  const sinceDaily = consentWindowStart(daily.start)
  const sinceWeekly = consentWindowStart(weekly.start)
  const sinceMonthly = consentWindowStart(monthly.start)
  const fetcher = options.fetcher ?? fetch

  const [dailyPayload, weeklyPayload, monthlyPayload, topPagesPayload] = await Promise.all([
    readJson(fetcher, endpointUrl('count', { projectId, teamId, since: sinceDaily, until }), token),
    readJson(fetcher, endpointUrl('count', { projectId, teamId, since: sinceWeekly, until }), token),
    readJson(fetcher, endpointUrl('count', { projectId, teamId, since: sinceMonthly, until }), token),
    readJson(fetcher, endpointUrl('aggregate', { projectId, teamId, since: sinceMonthly, until, by: 'route', limit: 5 }), token),
  ])

  const dailyCounts = readCount(dailyPayload)
  const weeklyCounts = readCount(weeklyPayload)
  const monthlyCounts = readCount(monthlyPayload)
  if (!dailyCounts || !weeklyCounts || !monthlyCounts) {
    return emptyStatus(true, true, 'Vercel Web Analytics did not return a complete set of production counts. Website metrics are withheld until the data source is healthy.')
  }

  const topPages = readTopPages(topPagesPayload)
  const note = topPagesPayload == null
    ? `Production traffic from consented visits only, starting ${WEBSITE_ANALYTICS_CONSENT_START} UTC. The top-page breakdown is temporarily unavailable; bounce rate is not provided by this source.`
    : `Production traffic from consented visits only, starting ${WEBSITE_ANALYTICS_CONSENT_START} UTC. Unique visitors are counted across the full 30-day window, not summed from daily buckets; bounce rate is not provided by this source.`

  return {
    tokenConfigured: true,
    consentVerified: true,
    metricsAvailable: true,
    gateStatus: 'available',
    dashboardUrl: DASHBOARD_URL,
    note,
    dailyPageViews: dailyCounts.pageviews,
    weeklyPageViews: weeklyCounts.pageviews,
    monthlyPageViews: monthlyCounts.pageviews,
    uniqueVisitors: monthlyCounts.visitors,
    topPages,
    bounceIndicators: [],
  }
}
