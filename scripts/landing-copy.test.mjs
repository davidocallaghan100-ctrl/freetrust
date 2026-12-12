import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { cleanLandingCopyValue, removeLandingDashes, withDashFreeCopyTranslator } from '../lib/landingCopy.ts'

const DASH_PATTERN = /[\u002d\u00ad\u058a\u05be\u1400\u1806\u2010-\u2015\u2e17\u2e1a\u2e3a\u2e3b\u2e40\u301c\u3030\u30a0\ufe31-\ufe32\ufe58\ufe63\uff0d\u2212]/u
const ROUTE_PATTERN = /https?:\/\/[^\s<>"'`]+|(?<![\p{L}\p{N}_])\/[^\s<>"'`]+/gu
const NON_COPY_KEYS = new Set(['id', 'href', 'url', 'src', 'srcKey', 'slug'])

function collectCopyStrings(value, key = '') {
  if (typeof value === 'string') return NON_COPY_KEYS.has(key) ? [] : [value]
  if (Array.isArray(value)) return value.flatMap((item) => collectCopyStrings(item))
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([childKey, child]) => collectCopyStrings(child, childKey))
}

test('replaces dash punctuation, writes numeric ranges as words, and preserves actual routes', () => {
  assert.equal(
    removeLandingDashes('Full-time roles, €10–€20 per hour — explore /jobs/full-time.'),
    'Full time roles, €10 to €20 per hour, explore /jobs/full-time.',
  )
  assert.equal(removeLandingDashes('Search and/or ask for a first-time role.'), 'Search and/or ask for a first time role.')
})

test('sanitizes static translations but preserves interpolated member text and route fields', () => {
  const translator = Object.assign(
    (key, values = {}) => `${key} — generated ${values.title}`,
    { raw: () => ({ label: 'Full-time role', href: '/jobs/full-time', id: 'job-42' }) },
  )
  const t = withDashFreeCopyTranslator(translator)

  assert.equal(t('label', { title: 'Member-authored — title' }), 'label, generated Member-authored — title')
  assert.deepEqual(t.raw('job'), { label: 'Full time role', href: '/jobs/full-time', id: 'job-42' })

  const plainData = cleanLandingCopyValue({ label: 'On-site support', href: '/services/on-site', id: 'service-17' })
  assert.deepEqual(plainData, { label: 'On site support', href: '/services/on-site', id: 'service-17' })
})

test('all 20 localized landing copy trees are dash-free after sanitization', async () => {
  const localeFiles = (await readdir(new URL('../messages/', import.meta.url))).filter((file) => file.endsWith('.json'))
  assert.equal(localeFiles.length, 20)

  for (const file of localeFiles) {
    const messages = JSON.parse(await readFile(new URL(`../messages/${file}`, import.meta.url), 'utf8'))
    const cleaned = cleanLandingCopyValue(messages.landing)
    const copy = collectCopyStrings(cleaned)
      .map((text) => text.replace(ROUTE_PATTERN, ''))
      .filter(Boolean)

    assert.ok(copy.length > 0, `${file} should contain landing copy`)
    for (const text of copy) assert.equal(DASH_PATTERN.test(text), false, `${file} still has a dash in: ${text}`)
    assert.match(messages.landing.formats.salaryRange, /\{min\}.*\{max\}/u, `${file} should localize salary ranges`)
    assert.ok(messages.landing.formats.notAvailable.length > 0, `${file} should localize unavailable metrics`)
  }
})

test('homepage generated ranges and missing-number states contain no dash glyphs', async () => {
  const homeClient = await readFile(new URL('../components/marketing/HomeClient.tsx', import.meta.url), 'utf8')
  const cookieConsentBar = await readFile(new URL('../components/CookieConsentBar.tsx', import.meta.url), 'utf8')

  assert.match(homeClient, /t\('formats\.salaryRange', \{ min: minimumSalary, max: maximumSalary \}\)/)
  assert.match(homeClient, /t\('formats\.notAvailable'\)/)
  assert.doesNotMatch(homeClient, /s\.val === null \? '—'/u)
  assert.doesNotMatch(homeClient, /tc === null \? '—'/u)
  assert.match(cookieConsentBar, /identity choice for profile visits/)
  assert.doesNotMatch(cookieConsentBar, /profile-visitor/u)
})
