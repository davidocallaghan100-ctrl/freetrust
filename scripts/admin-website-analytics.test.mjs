import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { buildWebsiteAnalyticsStatus } from '../lib/admin/analytics/website.ts'

test('website metrics fail closed until consent enforcement is verified, regardless of token state', () => {
  for (const tokenConfigured of [false, true]) {
    const status = buildWebsiteAnalyticsStatus(tokenConfigured)

    assert.equal(status.tokenConfigured, tokenConfigured)
    assert.equal(status.consentVerified, false)
    assert.equal(status.metricsAvailable, false)
    assert.equal(status.gateStatus, 'withheld')
    assert.equal(status.dailyPageViews, null)
    assert.equal(status.weeklyPageViews, null)
    assert.equal(status.monthlyPageViews, null)
    assert.equal(status.uniqueVisitors, null)
    assert.deepEqual(status.topPages, [])
    assert.deepEqual(status.bounceIndicators, [])
    assert.match(status.note, /No Vercel Analytics API request is made/)
  }
})

test('admin analytics uses the local fail-closed shape without Vercel API wiring', () => {
  const route = readFileSync(new URL('../app/api/admin/analytics/route.ts', import.meta.url), 'utf8')

  assert.match(route, /buildWebsiteAnalyticsStatus\(Boolean\(process\.env\.VERCEL_ANALYTICS_TOKEN\)\)/)
  assert.doesNotMatch(route, /fetch\([^\n]*vercel/i)
  assert.doesNotMatch(route, /api\.vercel\.com|v1\/query\/web-analytics/i)
})
