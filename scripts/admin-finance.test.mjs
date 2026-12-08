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
  for (const metric of FINANCE_METRICS) {
    assert.ok(metric.note.length > 0, `${metric.label} should explain its data limit`)
    assert.ok(
      metric.status === 'Awaiting verified source' || metric.status === 'Reconciliation pending',
      `${metric.label} should not imply a verified financial result`,
    )
  }
})
