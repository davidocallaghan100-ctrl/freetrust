import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  ADMIN_ORDER_STATUSES,
  dublinStartOfDayUtc,
  escapeIlikeLiteral,
  isUuid,
  nextCalendarDate,
  parseTransactionFilters,
  shapeDisputeResolution,
} from '../lib/admin/transaction-query.ts'

test('transaction filters accept valid ranges and bounded defaults', () => {
  const result = parseTransactionFilters(new URLSearchParams('from=2026-03-30&to=2026-03-31'))
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.filters, { page: 1, pageSize: 25, status: null, query: '', from: '2026-03-30', to: '2026-03-31' })
})

test('transaction filters reject malformed dates, reversed ranges, and unsafe paging', () => {
  assert.equal(parseTransactionFilters(new URLSearchParams('from=2026-3-30')).ok, false)
  assert.equal(parseTransactionFilters(new URLSearchParams('from=2026-02-30')).ok, false)
  assert.equal(parseTransactionFilters(new URLSearchParams('from=2026-04-02&to=2026-04-01')).ok, false)
  assert.equal(parseTransactionFilters(new URLSearchParams('pageSize=101')).ok, false)
  assert.equal(parseTransactionFilters(new URLSearchParams(`q=${'x'.repeat(81)}`)).ok, false)
})

test('all original and held-payout lifecycle statuses are accepted', () => {
  for (const status of ADMIN_ORDER_STATUSES) {
    assert.equal(parseTransactionFilters(new URLSearchParams(`status=${status}`)).ok, true, status)
  }
  assert.equal(parseTransactionFilters(new URLSearchParams('status=failed')).ok, false)
  assert.equal(parseTransactionFilters(new URLSearchParams('status=pending')).ok, false)
})

test('Dublin date boundaries handle winter, summer, and daylight-saving changes', () => {
  assert.equal(dublinStartOfDayUtc('2026-01-12'), '2026-01-12T00:00:00.000Z')
  assert.equal(dublinStartOfDayUtc('2026-07-12'), '2026-07-11T23:00:00.000Z')
  assert.equal(dublinStartOfDayUtc('2026-10-25'), '2026-10-24T23:00:00.000Z')
  assert.equal(nextCalendarDate('2026-12-31'), '2027-01-01')
})

test('transaction search escapes ILIKE wildcard characters and recognises UUIDs', () => {
  assert.equal(escapeIlikeLiteral('100%_safe\\'), '100\\%\\_safe\\\\')
  assert.equal(isUuid('7f2b8664-ec2f-4ca0-91a2-989f9ef9fbed'), true)
  assert.equal(isUuid('7f2b8664-ec2f-4ca0-91a2-989f9ef9fbed,or(id.eq.x)'), false)
})

test('dispute-resolution projection exposes only a boolean for internal errors', () => {
  const projection = shapeDisputeResolution({
    action: 'mark_dispute_won',
    state: 'failed',
    reason: 'Reviewed provider evidence',
    updated_at: '2026-12-08T12:00:00.000Z',
    completed_at: null,
    last_error: 'private provider response and stack trace',
    actor: 'internal-user@example.test',
  })

  assert.deepEqual(projection, {
    action: 'mark_dispute_won',
    state: 'failed',
    reason: 'Reviewed provider evidence',
    updated_at: '2026-12-08T12:00:00.000Z',
    completed_at: null,
    hasPriorError: true,
  })
  assert.equal(JSON.stringify(projection).includes('private provider response'), false)
  assert.equal(JSON.stringify(projection).includes('internal-user@example.test'), false)
  assert.equal(shapeDisputeResolution(null), null)
})

test('transaction detail omits internal actor and raw provider errors from browser data', () => {
  const source = readFileSync(new URL('../app/api/admin/transactions/[id]/route.ts', import.meta.url), 'utf8')
  assert.match(source, /\.select\('closing_event_id,action,state,reason,updated_at,completed_at,last_error'\)/)
  assert.match(source, /\.select\('id,order_id,order_line_id,seller_id,[^']*state,reason,created_at,updated_at'\)/)
  assert.doesNotMatch(source, /\.select\('[^']*\bactor\b/)
  const client = readFileSync(new URL('../app/admin/transactions/[id]/TransactionDetailClient.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(client, /row\.actor/)
  assert.match(source, /resolution:\s*shapeDisputeResolution\(resolutionByEventId\.get\(event\.stripe_event_id\)\)/)
})
