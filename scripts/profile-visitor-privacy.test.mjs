import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  ANONYMOUS_PROFILE_VIEWS_DEFAULT,
  getOptedInProfileVisitorId,
  isKnownCrawler,
  parseProfileViewRequest,
} from '../lib/monetization/privacy.ts'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_ID = '22222222-2222-4222-8222-222222222222'
const VIEW_TOKEN = '33333333-3333-4333-8333-333333333333'

test('profile view request accepts only the target and dedupe token', () => {
  const parsed = parseProfileViewRequest({
    ownerType: 'personal',
    ownerId: OWNER_ID,
    viewToken: VIEW_TOKEN,
    visitorId: USER_ID,
    visitor_id: USER_ID,
    userId: USER_ID,
  })

  assert.deepEqual(parsed, {
    ownerType: 'personal',
    ownerId: OWNER_ID,
    viewToken: VIEW_TOKEN,
  })
  assert.equal(Object.hasOwn(parsed ?? {}, 'visitorId'), false)
})

test('invalid owner scopes and non-UUID targets or tokens are rejected', () => {
  assert.equal(parseProfileViewRequest({ ownerType: 'personal', ownerId: OWNER_ID, viewToken: 'not-a-uuid' }), null)
  assert.equal(parseProfileViewRequest({ ownerType: 'personal', ownerId: 'not-a-uuid', viewToken: VIEW_TOKEN }), null)
  assert.equal(parseProfileViewRequest({ ownerType: 'subscription', ownerId: OWNER_ID, viewToken: VIEW_TOKEN }), null)
  assert.equal(parseProfileViewRequest([]), null)
})

test('visitor identity is anonymous unless the authenticated visitor explicitly opts out', () => {
  assert.equal(ANONYMOUS_PROFILE_VIEWS_DEFAULT, true)
  assert.equal(getOptedInProfileVisitorId(USER_ID, null), null)
  assert.equal(getOptedInProfileVisitorId(USER_ID, { anonymous_profile_views: true }), null)
  assert.equal(getOptedInProfileVisitorId(USER_ID, { anonymous_profile_views: 'false' }), null)
  assert.equal(getOptedInProfileVisitorId(null, { anonymous_profile_views: false }), null)
  assert.equal(getOptedInProfileVisitorId(USER_ID, { anonymous_profile_views: false }), USER_ID)
  assert.equal(getOptedInProfileVisitorId(USER_ID, {
    anonymous_profile_views: false,
    profile_visibility: 'connections',
  }), null)
  assert.equal(getOptedInProfileVisitorId(USER_ID, {
    anonymous_profile_views: false,
    profile_visibility: 'private',
  }), null)
})

test('known crawlers are ignored while normal browsers can be counted', () => {
  assert.equal(isKnownCrawler(null), true)
  assert.equal(isKnownCrawler('Googlebot/2.1'), true)
  assert.equal(isKnownCrawler('Mozilla/5.0 Chrome/120.0 Safari/537.36'), false)
})

test('privacy migration aggregates legacy totals without treating legacy actors as identified and purges event detail after 90 days', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261128090100_profile_visitor_privacy.sql', import.meta.url), 'utf8')
  assert.match(migration, /0::bigint\s+from public\.analytics_events ae/i)
  assert.match(migration, /set actor_id = null\s+where event_type = 'profile_view'/i)
  assert.match(migration, /delete from public\.analytics_events\s+where event_type = 'profile_view'[\s\S]*created_at < now\(\) - interval '90 days'/i)
})
