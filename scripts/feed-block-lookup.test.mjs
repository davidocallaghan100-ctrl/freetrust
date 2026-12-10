import assert from 'node:assert/strict'
import test from 'node:test'
import { blockedUserIdsFromLookup, FeedBlockLookupError } from '../lib/feed/blockLookup.ts'

test('a successful block lookup returns valid blocked user IDs', () => {
  assert.deepEqual(blockedUserIdsFromLookup([
    { blocked_id: 'user-1' },
    { blocked_id: null },
    { blocked_id: '' },
    { blocked_id: 42 },
  ], null), ['user-1'])
})

test('a failed block lookup throws instead of returning an empty list', () => {
  assert.throws(
    () => blockedUserIdsFromLookup(null, { message: 'database unavailable' }),
    FeedBlockLookupError,
  )
})

test('an empty successful block lookup remains an empty list', () => {
  assert.deepEqual(blockedUserIdsFromLookup(null, null), [])
})
