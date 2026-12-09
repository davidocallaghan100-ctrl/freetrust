import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  ANALYTICS_CONSENT_CHANGE_EVENT,
  ANALYTICS_CONSENT_VERSION,
  getMemberAnalyticsConsent,
  hasAnalyticsConsentCookieValue,
  hasBrowserAnalyticsConsent,
  isAnalyticsConsentGateOpen,
  parseAnalyticsConsentCookieState,
  resolveBrowserAnalyticsConsent,
  setAnalyticsConsentChoice,
  subscribeToAnalyticsConsentChanges,
} from '../lib/analytics-consent.ts'
import {
  applyGoogleAnalyticsConsent,
  sendGoogleAnalyticsPageView,
} from '../lib/analytics-vendors.ts'

const root = new URL('../', import.meta.url)
const path = relative => new URL(relative, root)
const read = relative => readFileSync(path(relative), 'utf8')

function encodeConsent(analytics, { version = ANALYTICS_CONSENT_VERSION, pending = false } = {}) {
  return encodeURIComponent(JSON.stringify({ analytics, adMeasurement: false, version, ...(pending ? { pending: true } : {}) }))
}

function withBrowserEnvironment(run) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const previousCustomEvent = Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent')
  const values = new Map()
  const win = new EventTarget()
  win.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  }
  win.location = { protocol: 'https:' }
  let cookie = ''
  const doc = {}
  Object.defineProperty(doc, 'cookie', {
    configurable: true,
    get: () => cookie,
    set: value => { cookie = String(value).split(';', 1)[0] },
  })
  class TestCustomEvent extends Event {
    constructor(type, init = {}) {
      super(type)
      this.detail = init.detail
    }
  }

  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: doc })
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: TestCustomEvent })
  try {
    return run({ window: win, document: doc, values, setRawCookie: value => { cookie = `ft_consent_v2=${value}` } })
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else delete globalThis.window
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
    else delete globalThis.document
    if (previousCustomEvent) Object.defineProperty(globalThis, 'CustomEvent', previousCustomEvent)
    else delete globalThis.CustomEvent
  }
}

test('consent parsing accepts only explicit, current-version choices and rejects pending writes', () => {
  assert.equal(hasAnalyticsConsentCookieValue(encodeConsent(true)), true)
  assert.equal(hasAnalyticsConsentCookieValue(encodeConsent(false)), false)
  assert.equal(hasAnalyticsConsentCookieValue(encodeConsent(true, { pending: true })), false)
  assert.equal(parseAnalyticsConsentCookieState(encodeConsent(true, { version: 1 })).choice, null)
  assert.equal(parseAnalyticsConsentCookieState('%not-json').choice, null)
  assert.equal(parseAnalyticsConsentCookieState('x'.repeat(257)).choice, null)
  assert.equal(getMemberAnalyticsConsent({ analytics_consent: true, analytics_consent_version: 2 }), true)
  assert.equal(getMemberAnalyticsConsent({ analytics_consent: true, analytics_consent_version: 1 }), null)
})

test('browser gate stays closed without a current cookie and closes immediately for a pending withdrawal', () => {
  withBrowserEnvironment(({ window, values }) => {
    values.set('ft_analytics_consent_v2', 'true')
    assert.equal(hasBrowserAnalyticsConsent(), false, 'local storage alone is insufficient')

    setAnalyticsConsentChoice(true)
    resolveBrowserAnalyticsConsent(true)
    assert.equal(hasBrowserAnalyticsConsent(), true)
    assert.equal(isAnalyticsConsentGateOpen(), true)

    setAnalyticsConsentChoice(false, true)
    assert.equal(window.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__, true, 'the old global flag is not sufficient')
    assert.equal(hasBrowserAnalyticsConsent(), false)
    assert.equal(isAnalyticsConsentGateOpen(), false)
  })
})

test('consent-change events deliver revocation and resolution details to mounted listeners', () => {
  withBrowserEnvironment(({ window }) => {
    const changes = []
    const unsubscribe = subscribeToAnalyticsConsentChanges(detail => changes.push(detail))

    setAnalyticsConsentChoice(false, true)
    resolveBrowserAnalyticsConsent(false)
    setAnalyticsConsentChoice(true)
    resolveBrowserAnalyticsConsent(true)
    unsubscribe()
    window.dispatchEvent(new CustomEvent(ANALYTICS_CONSENT_CHANGE_EVENT, { detail: { analytics: false } }))

    assert.deepEqual(changes, [
      { analytics: false, pending: true },
      { analytics: false, ready: true },
      { analytics: true, pending: false },
      { analytics: true, ready: true },
    ])
    assert.equal(isAnalyticsConsentGateOpen(), true)
  })
})

test('GA4 withdrawal sends a denied update and blocks subsequent page views without any vendor request', () => {
  const measurementId = 'G-TEST0000'
  const calls = []
  const target = {
    gtag: (...args) => calls.push(args),
    __FREETRUST_ANALYTICS_CONSENT_ALLOWED__: false,
  }
  const page = { path: '/privacy', location: 'https://example.invalid/privacy', title: 'Privacy' }

  applyGoogleAnalyticsConsent(target, '', true)
  assert.equal(sendGoogleAnalyticsPageView(target, '', page), false)
  assert.equal(calls.length, 0, 'blank measurement ID must never call gtag')

  applyGoogleAnalyticsConsent(target, measurementId, true)
  assert.deepEqual(calls.at(-1), ['consent', 'update', {
    analytics_storage: 'granted',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  }])
  assert.equal(sendGoogleAnalyticsPageView(target, measurementId, page), true)
  assert.equal(calls.at(-1)[1], 'page_view')

  applyGoogleAnalyticsConsent(target, measurementId, false)
  assert.equal(target[`ga-disable-${measurementId}`], true)
  assert.deepEqual(calls.at(-1), ['consent', 'update', {
    analytics_storage: 'denied',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  }])
  const callsAfterDenial = calls.length
  assert.equal(sendGoogleAnalyticsPageView(target, measurementId, page), false)
  assert.equal(calls.length, callsAfterDenial, 'no page_view may follow withdrawal')
})

test('profile and generic analytics routes enforce request consent and preserve separate visitor identity', () => {
  const profileRoute = read('app/api/analytics/profile-view/route.ts')
  const eventRoute = read('app/api/analytics/events/route.ts')
  const profilePage = read('components/profile/ProfilePage.tsx')
  const analyticsClient = read('lib/analytics.ts')
  const serverConsent = read('lib/analytics-consent-server.ts')

  assert.match(serverConsent, /hasAnalyticsConsentCookieValue\(cookieChoice\)/)
  assert.match(serverConsent, /hasMemberAnalyticsConsent\(profile\.privacy_settings\)/)
  assert.match(profileRoute, /getAnalyticsRequestConsent\(request\)/)
  assert.match(profileRoute, /getOptedInProfileVisitorId\(user\.id, privacySettings\)/)
  assert.match(profileRoute, /record_profile_view_event/)
  assert.match(profileRoute, /parseProfileViewRequest\(body\)/)
  assert.doesNotMatch(profileRoute, /body\.visitorId|body\.visitor_id/)
  assert.match(profilePage, /trackProfileViewOnce\('personal', displayedProfileId\)/)
  assert.doesNotMatch(profilePage, /eventType:\s*'profile_view'/)
  assert.match(analyticsClient, /eventType: Exclude<AnalyticsEventType, 'profile_view'/)
  assert.match(eventRoute, /getAnalyticsRequestConsent\(request\)/)
  assert.match(eventRoute, /record_consented_analytics_event/)
  assert.match(eventRoute, /ownerId !== body\.userId/)

  const analyticsReadRoute = read('app/api/analytics/route.ts')
  const analyticsDashboard = read('app/dashboard/analytics/page.tsx')
  assert.doesNotMatch(analyticsReadRoute, /select\([^\n]*actor_id/)
  assert.doesNotMatch(analyticsDashboard, /actor_id/)
})

test('listing, article, post, message, and follower writers are consent-gated server paths', () => {
  const listingRoute = read('app/api/listings/[id]/route.ts')
  const articleRoute = read('app/api/articles/[id]/view/route.ts')
  const postPage = read('app/feed/[id]/page.tsx')
  const messageRoute = read('app/api/messages/[conversationId]/route.ts')
  const migration = read('supabase/migrations/20261209171312_analytics_consent_enforcement.sql')
  const profilePrivacyMigration = read('supabase/migrations/20261209171247_profile_visitor_privacy.sql')

  assert.match(listingRoute, /getAnalyticsRequestConsent\(request\)/)
  assert.match(listingRoute, /listing\.status === 'active'/)
  assert.match(listingRoute, /increment_public_listing_view_count/)
  assert.match(articleRoute, /getAnalyticsRequestConsent\(request\)/)
  assert.match(articleRoute, /increment_article_view_count/)
  assert.match(postPage, /getAnalyticsRequestConsentFromCookie/)
  assert.match(postPage, /increment_post_views/)
  assert.match(migration, /recipient\.privacy_settings ->> 'analytics_consent' = 'true'/)
  assert.match(migration, /recipient\.privacy_settings ->> 'analytics_consent_version' = '2'/)
  assert.doesNotMatch(messageRoute, /recordAnalyticsEvent|actorId:\s*user\.id/)
  const messageTrigger = migration.match(/create or replace function public\.track_message_received_analytics\(\)[\s\S]*?as \$\$([\s\S]*?)\$\$;/i)?.[1] ?? ''
  const followerTrigger = migration.match(/create or replace function public\.track_follower_gained_analytics\(\)[\s\S]*?as \$\$([\s\S]*?)\$\$;/i)?.[1] ?? ''
  assert.match(messageTrigger, /recipient\.id,\s*null,\s*'message_received',\s*'message',\s*null,\s*null/i)
  assert.match(followerTrigger, /recipient\.id,\s*null,\s*'follower_gained',\s*'follower',\s*null,\s*null/i)
  assert.doesNotMatch(messageTrigger, /jsonb_build_object|ae\.entity_id/i)
  assert.doesNotMatch(followerTrigger, /jsonb_build_object|ae\.actor_id/i)
  assert.match(migration, /revoke all on function public\.track_event\(uuid, text, text, uuid, jsonb\)\s+from public, anon, authenticated, service_role/i)
  assert.match(migration, /grant execute on function public\.record_consented_analytics_event[\s\S]*?to service_role/i)
  assert.match(profilePrivacyMigration, /revoke all on function public\.track_event\(uuid, text, text, uuid, jsonb\)[\s\S]*?from public, anon, authenticated, service_role/i)
  assert.doesNotMatch(profilePrivacyMigration, /grant execute on function public\.track_event[\s\S]*?to anon, authenticated/i)
  assert.doesNotMatch(profilePrivacyMigration, /update public\.analytics_events\s+set actor_id\s*=\s*null/i)
  assert.doesNotMatch(profilePrivacyMigration, /delete\s+from public\.analytics_events/i)
  assert.match(profilePrivacyMigration, /insert into public\.analytics_events[\s\S]*?values\s*\(\s*p_owner_id,\s*null,\s*'profile_view'/i)
  assert.match(migration, /revoke all on function public\.increment_article_view_count\(uuid\)[\s\S]*?from public, anon, authenticated/i)
  assert.match(migration, /create or replace function public\.increment_public_listing_view_count/)
  assert.match(migration, /proname = 'increment_post_views'/)
})

test('third-party analytics remain behind the consent gate and GA4 does not auto-send page views', () => {
  const layout = read('app/layout.tsx')
  const gate = read('components/NativePrivacyGate.tsx')
  const settings = read('app/settings/page.tsx')
  const banner = read('components/CookieConsentBar.tsx')
  const manageButton = read('components/ManageAnalyticsConsentButton.tsx')
  const privacy = read('app/privacy/page.tsx')

  assert.match(layout, /<NativePrivacyGate gaId=\{process\.env\.NEXT_PUBLIC_GA_ID\}/)
  assert.match(gate, /beforeSend=\{filterVercelAnalyticsEvent\}/)
  assert.match(gate, /applyGoogleAnalyticsConsent\(target, safeGaId, allowed\)/)
  assert.match(gate, /send_page_view:false/)
  assert.match(gate, /allow_google_signals:false/)
  assert.match(gate, /isAnalyticsConsentGateOpen\(\)/)
  assert.match(settings, /setAnalyticsConsentChoice\(analyticsConsent, true\)/)
  assert.match(settings, /resolveBrowserAnalyticsConsent\(false\)/)
  assert.match(manageButton, /ANALYTICS_CONSENT_OPEN_EVENT/)
  assert.match(banner, /addEventListener\(ANALYTICS_CONSENT_OPEN_EVENT, openPreferences\)/)
  assert.match(banner, /Reject optional analytics/)
  assert.match(banner, /Allow optional analytics/)
  assert.match(banner, /product, article, and post views/)
  assert.match(banner, /Retry save/)
  assert.match(privacy, /off unless you choose to allow them/i)
})
