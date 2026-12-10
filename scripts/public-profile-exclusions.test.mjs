import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  EXCLUDED_PUBLIC_PROFILE_ID,
  isCommunityVisibleProfile,
} from '../lib/profile/completion.ts'

const root = new URL('../', import.meta.url)
const read = relative => readFileSync(new URL(relative, root), 'utf8')

test('the identified test account is centrally excluded from public member visibility', () => {
  assert.equal(EXCLUDED_PUBLIC_PROFILE_ID, '81cc4cfc-0242-4fdd-9192-16e9b830b2f9')
  assert.equal(isCommunityVisibleProfile({ id: EXCLUDED_PUBLIC_PROFILE_ID }), false)
  assert.equal(isCommunityVisibleProfile({ id: 'a different profile', created_at: '2026-01-01T00:00:00.000Z' }), true)
})

test('member discovery and public profile surfaces use the central visibility guard', () => {
  for (const relative of [
    'app/api/directory/members/route.ts',
    'app/api/users/search/route.ts',
    'app/api/connections/route.ts',
    'app/api/map/pins/route.ts',
    'components/profile/ProfilePage.tsx',
  ]) {
    assert.match(read(relative), /isCommunityVisibleProfile/)
  }
  assert.match(read('app/api/map/pins/route.ts'), /isExcludedPublicProfileId\(listing\.seller_id\)/)
})

test('collaboration directory filters the account before count and pagination', () => {
  const route = read('app/api/collab/people/route.ts')
  assert.equal((route.match(/\.neq\('id', EXCLUDED_PUBLIC_PROFILE_ID\)/g) ?? []).length, 2)
})

test('Trust and impact leaderboards exclude the account before ranking', () => {
  assert.match(read('app/community/page.tsx'), /\.neq\('user_id', EXCLUDED_PUBLIC_PROFILE_ID\)/)
  assert.match(read('app/api/impact/leaderboard/route.ts'), /\.filter\(\(userId\) => !isExcludedPublicProfileId\(userId\)\)/)
})

test('homepage, public stats, investor metrics, and impact member totals exclude it', () => {
  assert.match(read('app/page.tsx'), /\.neq\('id', EXCLUDED_PUBLIC_PROFILE_ID\)/)

  const stats = read('app/api/stats/route.ts')
  assert.ok((stats.match(/\.neq\('id', EXCLUDED_PUBLIC_PROFILE_ID\)/g) ?? []).length >= 6)

  assert.match(read('app/api/invest/metrics/route.ts'), /profile\.id !== EXCLUDED_PUBLIC_PROFILE_ID/)
  assert.match(read('app/api/impact/stats/route.ts'), /\.neq\('id', EXCLUDED_PUBLIC_PROFILE_ID\)/)
})
