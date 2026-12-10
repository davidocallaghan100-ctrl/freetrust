import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  ANALYTICS_CONSENT_VERSION,
  getAnalyticsConsentCookieValue,
  getMemberAnalyticsConsent,
  hasAnalyticsConsentCookieValue,
  parseAnalyticsConsentCookieValue,
} from '../lib/analytics-consent.ts'

const migrationPath = new URL('../supabase/migrations/20261201163000_analytics_consent_enforcement.sql', import.meta.url)

function encodeConsent(analytics, version = ANALYTICS_CONSENT_VERSION) {
  return encodeURIComponent(JSON.stringify({ analytics, adMeasurement: false, version }))
}

test('analytics cookie accepts only an explicit boolean decision for the current version', () => {
  assert.equal(parseAnalyticsConsentCookieValue(encodeConsent(true)), true)
  assert.equal(parseAnalyticsConsentCookieValue(encodeConsent(false)), false)
  assert.equal(parseAnalyticsConsentCookieValue(encodeConsent(true, ANALYTICS_CONSENT_VERSION - 1)), null)
  assert.equal(parseAnalyticsConsentCookieValue(encodeURIComponent('{"analytics":true}')), null)
  assert.equal(parseAnalyticsConsentCookieValue('%not-json'), null)
  assert.equal(parseAnalyticsConsentCookieValue('x'.repeat(257)), null)
})

test('cookie header lookup finds the named first-party choice without confusing other cookies', () => {
  const value = encodeConsent(true)
  assert.equal(getAnalyticsConsentCookieValue(`session=abc; ft_consent_v2=${value}; theme=dark`), value)
  assert.equal(hasAnalyticsConsentCookieValue(value), true)
  assert.equal(hasAnalyticsConsentCookieValue(encodeConsent(false)), false)
  assert.equal(getAnalyticsConsentCookieValue('session=abc; ft_cookie_consent=true'), null)
})

test('member analytics preference requires an explicit boolean and current version', () => {
  assert.equal(getMemberAnalyticsConsent({ analytics_consent: true, analytics_consent_version: ANALYTICS_CONSENT_VERSION }), true)
  assert.equal(getMemberAnalyticsConsent({ analytics_consent: false, analytics_consent_version: ANALYTICS_CONSENT_VERSION }), false)
  assert.equal(getMemberAnalyticsConsent({ analytics_consent: true }), null)
  assert.equal(getMemberAnalyticsConsent({ analytics_consent: true, analytics_consent_version: 1 }), null)
  assert.equal(getMemberAnalyticsConsent(null), null)
})

test('database enforcement requires consent for authenticated events and removes anonymous RPC access', () => {
  const migration = readFileSync(migrationPath, 'utf8')
  assert.match(migration, /analytics_consent_version',\s*''\) <> '2'/i)
  assert.match(migration, /analytics_consent',\s*'false'\) <> 'true'/i)
  assert.match(migration, /revoke all on function public\.track_event\(uuid, text, text, uuid, jsonb\) from public, anon/i)
  assert.match(migration, /grant execute on function public\.track_event\(uuid, text, text, uuid, jsonb\) to authenticated, service_role/i)
  assert.match(migration, /recipient\.privacy_settings ->> 'analytics_consent' = 'true'/i)
  assert.match(migration, /recipient\.privacy_settings ->> 'analytics_consent_version' = '2'/i)
})

test('consent gates article and legacy post counters at the database boundary', () => {
  const migration = readFileSync(migrationPath, 'utf8')
  assert.match(migration, /revoke all on function public\.increment_article_view_count\(uuid\) from public, anon, authenticated/i)
  assert.match(migration, /grant execute on function public\.increment_article_view_count\(uuid\) to service_role/i)
  assert.match(migration, /proname = 'increment_post_views'/i)
  assert.match(migration, /revoke all on function %s from public, anon, authenticated/i)
  assert.match(migration, /grant execute on function %s to service_role/i)
})

test('client event writes and profile-view intake fail closed without consent', () => {
  const analytics = readFileSync(new URL('../lib/analytics.ts', import.meta.url), 'utf8')
  const eventRoute = readFileSync(new URL('../app/api/analytics/events/route.ts', import.meta.url), 'utf8')
  const profileRoute = readFileSync(new URL('../app/api/analytics/profile-view/route.ts', import.meta.url), 'utf8')
  assert.match(analytics, /if \(!hasBrowserAnalyticsConsent\(\)\) return null/)
  assert.match(analytics, /\/api\/analytics\/events/)
  assert.match(eventRoute, /if \(!hasAnalyticsConsentCookieValue\(consentCookie\)\)/)
  assert.match(eventRoute, /hasMemberAnalyticsConsent\(profile\.privacy_settings\)/)
  assert.match(profileRoute, /hasMemberAnalyticsConsent\(visitorProfile\.privacy_settings\)/)
  assert.match(profileRoute, /hasAnalyticsConsentCookieValue\(request\.cookies/)
})

test('consent choices are explicit, persistent, and manageable without repeatedly prompting', () => {
  const consentUi = readFileSync(new URL('../components/CookieConsentBar.tsx', import.meta.url), 'utf8')
  const settingsUi = readFileSync(new URL('../app/settings/page.tsx', import.meta.url), 'utf8')
  const policy = readFileSync(new URL('../app/privacy/page.tsx', import.meta.url), 'utf8')
  assert.match(consentUi, /Reject optional analytics/)
  assert.match(consentUi, /Allow optional analytics/)
  assert.match(consentUi, /analytics_consent: storedChoice/)
  assert.match(settingsUi, /Allow optional analytics/)
  assert.match(policy, /off unless you choose to allow them/i)
  assert.match(policy, /saved to their account/i)
})

test('third-party analytics scripts remain behind the explicit-consent gate', () => {
  const layout = readFileSync(new URL('../app/layout.tsx', import.meta.url), 'utf8')
  const gate = readFileSync(new URL('../components/NativePrivacyGate.tsx', import.meta.url), 'utf8')
  assert.match(layout, /<NativePrivacyGate>[\s\S]*?<Analytics \/>[\s\S]*?<\/NativePrivacyGate>/)
  assert.match(layout, /<NativePrivacyGate>[\s\S]*?NEXT_PUBLIC_GA_ID[\s\S]*?<\/NativePrivacyGate>/)
  assert.match(gate, /isAnalyticsConsentGateOpen\(\)/)
})
