import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const visuals = readFileSync(new URL('../app/admin/AdminDashboardVisuals.tsx', import.meta.url), 'utf8')
const dashboard = readFileSync(new URL('../app/admin/AdminDashboardClient.tsx', import.meta.url), 'utf8')
const analyticsRoute = readFileSync(new URL('../app/api/admin/analytics/route.ts', import.meta.url), 'utf8')

test('growth charts use the complete, guarded member and listing series', () => {
  assert.match(visuals, /overview\.members\.seriesAvailable/)
  assert.match(visuals, /overview\.listings\.seriesAvailable/)
  assert.match(visuals, /seriesNote/)
  assert.match(dashboard, /<GrowthPerformance overview=\{data\.overview\}/)
})

test('website metrics require both consent verification and available server metrics', () => {
  assert.match(visuals, /website\.consentVerified && website\.metricsAvailable && website\.gateStatus === 'available'/)
  assert.match(analyticsRoute, /getWebsiteAnalyticsStatus\(/)
  assert.match(analyticsRoute, /consentGateVerified: true/)
  assert.match(analyticsRoute, /process\.env\.VERCEL_ANALYTICS_TOKEN/)
  assert.doesNotMatch(visuals, /\bfetch\s*\(/)
})

test('paid-ad charts withhold unreconciled click counts and spend values', () => {
  assert.match(visuals, /row\.clickCountReconciled && Number\.isSafeInteger\(row\.clicks\)/)
  assert.match(visuals, /row\.spendReconciled && Number\.isSafeInteger\(row\.spendCents\)/)
  assert.match(dashboard, /<PaidAdsPerformance daily=\{data\.paidAds\.selectedPeriod\?\.daily \?\? \[\]\}/)
})

test('bounded marketplace breakdowns disclose that they are fetched samples', () => {
  assert.match(visuals, /up to 10,000 fetched listing rows/)
  assert.match(visuals, /not a global leaderboard/)
  assert.match(visuals, /no global category totals inferred/)
})

test('visuals contain no synthetic chart generators or default metric series', () => {
  assert.doesNotMatch(visuals, /Math\.random\(|Array\.from\(\{\s*length/)
})
