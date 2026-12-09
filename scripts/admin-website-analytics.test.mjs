import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  getWebsiteAnalyticsStatus,
  WEBSITE_ANALYTICS_CONSENT_START,
} from '../lib/admin/analytics/website.ts'

const now = new Date('2026-12-09T19:18:00.000Z')

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('website analytics makes no Vercel request unless the consent gate is explicitly verified', async () => {
  let requests = 0
  const fetcher = async () => {
    requests += 1
    return jsonResponse({ data: { pageviews: 1, visitors: 1 } })
  }

  const status = await getWebsiteAnalyticsStatus({
    token: 'test-token',
    consentGateVerified: false,
    now,
    fetcher,
  })

  assert.equal(requests, 0)
  assert.equal(status.tokenConfigured, true)
  assert.equal(status.consentVerified, false)
  assert.equal(status.metricsAvailable, false)
  assert.equal(status.gateStatus, 'withheld')
  assert.equal(status.dailyPageViews, null)
  assert.equal(status.weeklyPageViews, null)
  assert.equal(status.monthlyPageViews, null)
  assert.equal(status.uniqueVisitors, null)
  assert.deepEqual(status.topPages, [])
  assert.deepEqual(status.bounceIndicators, [])
  assert.match(status.note, /No Vercel request was made/)
})

test('missing runtime token fails closed without calling Vercel', async () => {
  let requests = 0
  const status = await getWebsiteAnalyticsStatus({
    token: '',
    consentGateVerified: true,
    now,
    fetcher: async () => {
      requests += 1
      return jsonResponse({ data: { pageviews: 1, visitors: 1 } })
    },
  })

  assert.equal(requests, 0)
  assert.equal(status.consentVerified, true)
  assert.equal(status.metricsAvailable, false)
  assert.equal(status.gateStatus, 'withheld')
  assert.match(status.note, /VERCEL_ANALYTICS_TOKEN/)
})

test('uses only post-consent production counts and exposes bounded route aggregates', async () => {
  const requests = []
  const fetcher = async (input, init) => {
    const url = new URL(String(input))
    requests.push({ url, init })
    if (url.pathname.endsWith('/count')) {
      return jsonResponse({ data: { pageviews: 15, visitors: 12 } })
    }
    return jsonResponse({
      data: [
        { route: '/', pageviews: 8, visitors: 7 },
        { route: '/products', pageviews: 4, visitors: 3 },
        { route: '/admin', pageviews: 900, visitors: 1 },
        { route: '/api/admin/analytics', pageviews: 700, visitors: 1 },
        { route: '/products?secret=value', pageviews: 600, visitors: 1 },
      ],
    })
  }

  const status = await getWebsiteAnalyticsStatus({
    token: 'test-token',
    consentGateVerified: true,
    now,
    fetcher,
  })

  assert.equal(requests.length, 4)
  assert.equal(status.consentVerified, true)
  assert.equal(status.metricsAvailable, true)
  assert.equal(status.gateStatus, 'available')
  assert.equal(status.dailyPageViews, 15)
  assert.equal(status.weeklyPageViews, 15)
  assert.equal(status.monthlyPageViews, 15)
  assert.equal(status.uniqueVisitors, 12)
  assert.deepEqual(status.topPages, [
    { name: '/', count: 8 },
    { name: '/products', count: 4 },
  ])
  assert.deepEqual(status.bounceIndicators, [])

  for (const request of requests) {
    assert.ok(request.url.searchParams.get('since') >= WEBSITE_ANALYTICS_CONSENT_START)
    assert.equal(request.url.searchParams.get('until'), now.toISOString())
    assert.equal(request.url.searchParams.get('projectId'), 'prj_jBFveWFblQOPSdQW0CcKLuZOUoJ8')
    assert.equal(request.url.searchParams.get('teamId'), 'team_IilnGQ8WB3Gooz58Mwim5rlA')
    assert.match(request.url.searchParams.get('filter'), /environment eq 'production'/)
    assert.match(request.url.searchParams.get('filter'), /not startswith\(route, '\/admin'\)/)
    assert.equal(request.init.headers.Authorization, 'Bearer test-token')
    assert.equal(request.init.cache, 'no-store')
  }

  const aggregate = requests.find(request => request.url.pathname.endsWith('/aggregate'))
  assert.equal(aggregate.url.searchParams.get('by'), 'route')
  assert.equal(aggregate.url.searchParams.get('limit'), '5')
})

test('partial or invalid required counts remain fully withheld', async () => {
  const status = await getWebsiteAnalyticsStatus({
    token: 'test-token',
    consentGateVerified: true,
    now,
    fetcher: async input => {
      const url = new URL(String(input))
      return url.pathname.endsWith('/count')
        ? jsonResponse({ data: { pageviews: 8, visitors: null } })
        : jsonResponse({ data: [] })
    },
  })

  assert.equal(status.metricsAvailable, false)
  assert.equal(status.gateStatus, 'withheld')
  assert.equal(status.dailyPageViews, null)
  assert.equal(status.weeklyPageViews, null)
  assert.equal(status.monthlyPageViews, null)
  assert.equal(status.uniqueVisitors, null)
  assert.deepEqual(status.topPages, [])
})

test('an unavailable optional top-page breakdown does not falsify valid totals', async () => {
  const status = await getWebsiteAnalyticsStatus({
    token: 'test-token',
    consentGateVerified: true,
    now,
    fetcher: async input => {
      const url = new URL(String(input))
      return url.pathname.endsWith('/aggregate')
        ? jsonResponse({}, 503)
        : jsonResponse({ data: { pageviews: 8, visitors: 6 } })
    },
  })

  assert.equal(status.metricsAvailable, true)
  assert.equal(status.dailyPageViews, 8)
  assert.deepEqual(status.topPages, [])
  assert.match(status.note, /top-page breakdown is temporarily unavailable/)
})

test('Admin analytics checks David access before querying and passes the verified gate explicitly', () => {
  const route = readFileSync(new URL('../app/api/admin/analytics/route.ts', import.meta.url), 'utf8')
  const authIndex = route.indexOf('const auth = await requireFreeTrustAdmin()')
  const analyticsIndex = route.indexOf('const websitePromise = getWebsiteAnalyticsStatus')

  assert.ok(authIndex >= 0 && analyticsIndex > authIndex)
  assert.match(route, /token: process\.env\.VERCEL_ANALYTICS_TOKEN/)
  assert.match(route, /consentGateVerified: true/)
  assert.doesNotMatch(route, /VERCEL_TOKEN/)
})
