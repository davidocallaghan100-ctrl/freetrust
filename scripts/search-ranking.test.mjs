import assert from 'node:assert/strict'
import test from 'node:test'
import { rankSearchHits, scoreSearchHit } from '../lib/search/ranking.ts'

const hits = [
  { id: 'old', title: 'Solar installation', createdAt: '2025-01-01T00:00:00Z' },
  { id: 'new', title: 'Solar panel installer', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'exact', title: 'Solar installer', createdAt: '2024-01-01T00:00:00Z' },
]

test('relevance prioritises exact and stronger title matches', () => {
  assert.ok(scoreSearchHit(hits[2], 'solar installer') > scoreSearchHit(hits[0], 'solar installer'))
  assert.deepEqual(rankSearchHits(hits, 'solar installer', 'relevance').map((hit) => hit.id), ['exact', 'new', 'old'])
})

test('newest sort is chronological with relevance as the tie breaker', () => {
  assert.deepEqual(rankSearchHits(hits, 'solar installer', 'newest').map((hit) => hit.id), ['new', 'old', 'exact'])
  assert.deepEqual(rankSearchHits([
    { id: 'b', title: 'Other installer', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'a', title: 'Solar installer', createdAt: '2026-01-01T00:00:00Z' },
  ], 'solar installer', 'newest').map((hit) => hit.id), ['a', 'b'])
})

test('internal listings always rank before external provider results', () => {
  const organic = { id: 'organic', title: 'Solar panels', createdAt: '2024-01-01T00:00:00Z' }
  const external = { id: 'external:product:1', title: 'Solar installer', createdAt: '2026-01-01T00:00:00Z', external: true }

  assert.deepEqual(rankSearchHits([external, organic], 'solar installer', 'relevance').map((hit) => hit.id), ['organic', 'external:product:1'])
  assert.deepEqual(rankSearchHits([external, organic], 'solar installer', 'newest').map((hit) => hit.id), ['organic', 'external:product:1'])
})
