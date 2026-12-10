import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildDailyCounts,
  isCompleteOverviewSeries,
  percentageChange,
  resolveAdminOverviewPeriod,
} from '../lib/admin/analytics/overview.ts'

test('today uses a Europe/Dublin local-midnight boundary, including summer time', () => {
  const period = resolveAdminOverviewPeriod('today', null, null, new Date('2026-07-01T12:00:00.000Z'))

  assert.equal(period.timeZone, 'Europe/Dublin')
  assert.equal(period.start, '2026-06-30T23:00:00.000Z')
  assert.equal(period.end, '2026-07-01T12:00:00.000Z')
  assert.equal(period.dayCount, 1)
})

test('yesterday is a complete Dublin calendar day across the spring DST transition', () => {
  const period = resolveAdminOverviewPeriod('yesterday', null, null, new Date('2026-03-29T12:00:00.000Z'))

  assert.equal(period.start, '2026-03-28T00:00:00.000Z')
  assert.equal(period.end, '2026-03-29T00:00:00.000Z')
  assert.equal(period.dayCount, 1)
})

test('seven-day range includes today and has a same-duration comparison window', () => {
  const now = new Date('2026-12-02T15:30:00.000Z')
  const period = resolveAdminOverviewPeriod('7d', null, null, now)

  assert.equal(period.startDate, '2026-11-26')
  assert.equal(period.endDateExclusive, '2026-12-03')
  assert.equal(period.dayCount, 7)
  assert.equal(Date.parse(period.end) - Date.parse(period.start), Date.parse(period.previousEnd) - Date.parse(period.previousStart))
})

test('twelve-month range clamps leap-day month arithmetic safely', () => {
  const period = resolveAdminOverviewPeriod('12m', null, null, new Date('2024-02-29T12:00:00.000Z'))

  assert.equal(period.startDate, '2023-02-28')
  assert.equal(period.dayCount, 367)
})

test('custom range is inclusive, validates dates, and caps oversized periods', () => {
  const now = new Date('2026-12-02T12:00:00.000Z')
  const period = resolveAdminOverviewPeriod('custom', '2026-11-29', '2026-12-02', now)

  assert.equal(period.startDate, '2026-11-29')
  assert.equal(period.endDateExclusive, '2026-12-03')
  assert.equal(period.dayCount, 4)
  assert.throws(() => resolveAdminOverviewPeriod('custom', '2026-02-30', '2026-03-01', now), /not valid/)
  assert.throws(() => resolveAdminOverviewPeriod('custom', '2026-12-02', '2026-12-03', now), /future/)
  assert.throws(() => resolveAdminOverviewPeriod('custom', '2026-12-02', '2026-12-01', now), /on or before/)
  assert.throws(() => resolveAdminOverviewPeriod('custom', '2025-10-28', '2026-12-02', now), /cannot exceed 400/)
})

test('custom range ending today stops at now rather than including future time', () => {
  const now = new Date('2026-12-03T00:26:10.000Z')
  const period = resolveAdminOverviewPeriod('custom', '2026-12-02', '2026-12-03', now)

  assert.equal(period.end, now.toISOString())
  assert.equal(Date.parse(period.end) - Date.parse(period.start), Date.parse(period.previousEnd) - Date.parse(period.previousStart))
})

test('percentage comparison handles zero and unavailable denominators without inventing growth', () => {
  assert.equal(percentageChange(110, 100), 10)
  assert.equal(percentageChange(0, 0), 0)
  assert.equal(percentageChange(2, 0), null)
  assert.equal(percentageChange(null, 10), null)
})

test('registration series availability fails closed on errors, truncation, or mismatched counts', () => {
  assert.equal(isCompleteOverviewSeries(3, 3, null, 10000), true)
  assert.equal(isCompleteOverviewSeries(10001, 10001, null, 10000), false)
  assert.equal(isCompleteOverviewSeries(3, 2, null, 10000), false)
  assert.equal(isCompleteOverviewSeries(3, 3, 'query failed', 10000), false)
  assert.equal(isCompleteOverviewSeries(null, 0, null, 10000), false)
})

test('daily series groups real event timestamps by the reporting timezone and zero-fills days', () => {
  const period = resolveAdminOverviewPeriod('custom', '2026-06-30', '2026-07-01', new Date('2026-07-02T00:00:00.000Z'))
  const rows = [
    { created_at: '2026-06-30T23:30:00.000Z' }, // 00:30 on July 1 in Dublin
    { created_at: '2026-07-01T12:00:00.000Z' },
    { created_at: 'not-a-date' },
    { created_at: null },
  ]

  assert.deepEqual(buildDailyCounts(rows, period), [
    { day: '2026-06-30', value: 0 },
    { day: '2026-07-01', value: 2 },
  ])
})
