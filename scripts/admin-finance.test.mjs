import assert from 'node:assert/strict'
import test from 'node:test'
import { FINANCE_METRICS } from '../lib/admin/analytics/finance.ts'

test('operating costs and net profit remain separate finance metrics', () => {
  const labels = FINANCE_METRICS.map(metric => metric.label)
  assert.ok(labels.includes('Operating costs'))
  assert.ok(labels.includes('Net profit'))
  assert.ok(!labels.includes('Operating costs / net profit'))
  assert.equal(new Set(labels).size, labels.length)
})

test('unsupported finance metrics remain explicitly unavailable pending evidence', () => {
  assert.ok(FINANCE_METRICS.length > 0)
  const permittedStatuses = new Set([
    'Awaiting verified source',
    'Source not connected',
    'Owner-entered',
    'No owner entries yet',
    'Separate liability',
    'Needs reconciliation',
    'Not calculated',
  ])
  for (const metric of FINANCE_METRICS) {
    assert.ok(metric.note.length > 0, `${metric.label} should explain its data limit`)
    assert.ok(permittedStatuses.has(metric.status), `${metric.label} should not imply a verified financial result`)
  }
})

test('owner-entered run-rate is not represented as verified operating spend or profit', () => {
  const costs = FINANCE_METRICS.find(metric => metric.label === 'Operating costs')
  const profit = FINANCE_METRICS.find(metric => metric.label === 'Net profit')
  assert.equal(costs?.status, 'No owner entries yet')
  assert.match(costs?.note ?? '', /not audited operating spend/i)
  assert.equal(profit?.status, 'Not calculated')
})
