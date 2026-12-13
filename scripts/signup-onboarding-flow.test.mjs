import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { hasCoverPhoto } from '../lib/profile/completion.ts'

const root = new URL('../', import.meta.url)
const read = relative => readFileSync(new URL(relative, root), 'utf8')

test('cover-photo validation accepts uploaded URLs and rejects missing or invalid values', () => {
  assert.equal(hasCoverPhoto({ cover_url: 'https://images.example.com/cover.webp' }), true)
  assert.equal(hasCoverPhoto({ cover_url: '/uploads/cover.webp' }), true)
  assert.equal(hasCoverPhoto({ cover_url: null }), false)
  assert.equal(hasCoverPhoto({ cover_url: '   ' }), false)
  assert.equal(hasCoverPhoto({ cover_url: 'ftp://images.example.com/cover.webp' }), false)
})

test('signup is free of fear-based bot/profile copy and duplicate password entry', () => {
  const register = read('app/(auth)/register/page.tsx')
  assert.doesNotMatch(register, /free forever|no bots|fake profiles|human-only|real face photo|archived/i)
  assert.doesNotMatch(register, /Confirm password|name="confirm"|agreeHuman/)
  assert.doesNotMatch(register, /uppercase letter|special character/)
  assert.match(register, /A thoughtful community to connect and grow\./)
  assert.match(register, /name="full_name"/)
  assert.doesNotMatch(register, /name="first_name"|name="last_name"/)
  assert.match(register, /Create account/)
})

test('post-signup profile setup requires both photos in the UI and API', () => {
  const onboarding = read('app/onboarding/page.tsx')
  const onboardingApi = read('app/api/onboarding/route.ts')

  assert.match(onboarding, /Required to continue/)
  assert.match(onboarding, /!hasCoverPhoto\(\{ cover_url: coverUrl \}\)/)
  assert.match(onboardingApi, /if \(!hasProfilePhoto\(\{ avatar_url \}\)\)/)
  assert.match(onboardingApi, /if \(!hasCoverPhoto\(\{ cover_url \}\)\)/)
})
