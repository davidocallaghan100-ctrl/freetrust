import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  aggregateAdCampaignDailyMetrics,
  getAdCampaignStatusDisplay,
  summarizeAdCampaigns,
} from '../lib/ads/dashboard.ts'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const dashboardClient = await readFile(join(projectRoot, 'app/ads/AdsManagerClient.tsx'), 'utf8')

test('daily metrics aggregate by campaign and ignore campaigns outside the authorized set', () => {
  const metrics = aggregateAdCampaignDailyMetrics(
    ['campaign-a', 'campaign-b'],
    [
      { campaign_id: 'campaign-a', impressions_count: 12, clicks_count: 3, spend_cents: 420 },
      { campaign_id: 'campaign-a', impressions_count: '8', clicks_count: '2', spend_cents: '180' },
      { campaign_id: 'campaign-b', impressions_count: 5, clicks_count: 1, spend_cents: 100 },
      { campaign_id: 'not-authorized', impressions_count: 999, clicks_count: 999, spend_cents: 999 },
    ],
  )

  assert.deepEqual({ ...metrics }, {
    'campaign-a': { impressions: 20, clicks: 5, spendCents: 600 },
    'campaign-b': { impressions: 5, clicks: 1, spendCents: 100 },
  })
})

test('the personal dashboard requests campaigns for its authenticated owner id', () => {
  assert.match(dashboardClient, /new URLSearchParams\(\{ ownerType: 'personal', ownerId, limit: '100' \}\)/)
  assert.match(dashboardClient, /fetch\(`\/api\/ads\/campaigns\?\$\{query\.toString\(\)\}`/)
})

test('campaign summary uses returned campaign data and handles empty metric totals', () => {
  assert.deepEqual(summarizeAdCampaigns([
    {
      status: 'active',
      funded_balance_cents: 2500,
      spent_cents: 600,
      metrics: { impressions: 20, clicks: 5, spendCents: 600 },
    },
    {
      status: 'pending_approval',
      funded_balance_cents: 0,
      spent_cents: 0,
      metrics: { impressions: 0, clicks: 0, spendCents: 0 },
    },
  ]), {
    campaignCount: 2,
    activeCount: 1,
    balanceCents: 2500,
    spentCents: 600,
    impressions: 20,
    clicks: 5,
  })
  assert.deepEqual(summarizeAdCampaigns([]), {
    campaignCount: 0,
    activeCount: 0,
    balanceCents: 0,
    spentCents: 0,
    impressions: 0,
    clicks: 0,
  })
})

test('an approved future-start campaign is presented as scheduled in Dublin time', () => {
  const display = getAdCampaignStatusDisplay({
    status: 'paused',
    pause_reason: 'scheduled',
    start_at: '2026-11-28T23:32:00.000Z',
  })
  assert.equal(display.label, 'Scheduled')
  assert.match(display.hint, /28 Nov 2026, 23:32 \(Dublin time\)/)

  assert.deepEqual(getAdCampaignStatusDisplay({
    status: 'paused',
    pause_reason: 'admin_moderation',
    start_at: '2026-11-28T23:32:00.000Z',
  }), { label: 'Paused', hint: 'Paused by FreeTrust review.' })
  assert.match(dashboardClient, /statusDisplay\.label/)
  assert.match(dashboardClient, /statusDisplay\.hint/)
})
