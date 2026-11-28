import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const { transitionAdCampaignReport } = await import('../lib/ads/report-moderation.ts')
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const reportMigration = await readFile(
  join(projectRoot, 'supabase/migrations/20261128090400_advertising_campaigns.sql'),
  'utf8',
)

test('report moderation supports only explicit open/review/close/reopen transitions', () => {
  assert.deepEqual(transitionAdCampaignReport('open', 'start_review'), {
    ok: true,
    status: 'reviewing',
    clearReview: false,
  })
  assert.deepEqual(transitionAdCampaignReport('reviewing', 'resolve'), {
    ok: true,
    status: 'resolved',
    clearReview: false,
  })
  assert.deepEqual(transitionAdCampaignReport('open', 'dismiss'), {
    ok: true,
    status: 'dismissed',
    clearReview: false,
  })
  assert.deepEqual(transitionAdCampaignReport('resolved', 'reopen'), {
    ok: true,
    status: 'open',
    clearReview: true,
  })
  assert.deepEqual(transitionAdCampaignReport('dismissed', 'reopen'), {
    ok: true,
    status: 'open',
    clearReview: true,
  })
})

test('closed ad reports cannot be silently re-reviewed or closed again', () => {
  assert.deepEqual(transitionAdCampaignReport('resolved', 'resolve'), {
    ok: false,
    reason: 'transition_not_allowed',
  })
  assert.deepEqual(transitionAdCampaignReport('dismissed', 'start_review'), {
    ok: false,
    reason: 'transition_not_allowed',
  })
  assert.deepEqual(transitionAdCampaignReport('reviewing', 'start_review'), {
    ok: false,
    reason: 'transition_not_allowed',
  })
})

test('invalid report states/actions fail closed and schema supports reviewer audit fields', () => {
  assert.deepEqual(transitionAdCampaignReport('unknown', 'resolve'), {
    ok: false,
    reason: 'invalid_status',
  })
  assert.deepEqual(transitionAdCampaignReport('open', 'delete'), {
    ok: false,
    reason: 'invalid_action',
  })
  assert.match(reportMigration, /status text not null default 'open' check \(status in \('open', 'reviewing', 'resolved', 'dismissed'\)\)/)
  assert.match(reportMigration, /reviewed_by uuid references auth\.users\(id\)/)
  assert.match(reportMigration, /reviewed_at timestamptz/)
})
