import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isMemberUuid,
  parseMemberListFilters,
  sanitizeMemberSearch,
  shapeCommunicationPreferences,
  shapeMemberSummary,
} from '../lib/admin/member-crm.ts'

test('member filters validate bounded paging and supported dimensions', () => {
  const parsed = parseMemberListFilters(new URLSearchParams('page=2&pageSize=50&status=deleted&verification=submitted&accountType=business&q=Jane'))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.filters, {
    page: 2,
    pageSize: 50,
    search: 'Jane',
    status: 'deleted',
    verification: 'submitted',
    accountType: 'business',
  })
})

test('member filters reject malformed or unsupported input', () => {
  for (const input of ['page=0', 'page=5001', 'page=1.5', 'pageSize=100', 'status=banned', 'verification=maybe', 'accountType=admin']) {
    assert.equal(parseMemberListFilters(new URLSearchParams(input)).ok, false, input)
  }
})

test('member search strips PostgREST separators and wildcards while preserving email punctuation', () => {
  assert.equal(sanitizeMemberSearch(' Jane,(Doe)%_*\\  '), 'JaneDoe')
  assert.equal(sanitizeMemberSearch('Jane" OR (id.eq.secret)'), 'Jane OR id.eq.secret')
  assert.equal(sanitizeMemberSearch('  Élodie O’Connor  '), 'Élodie OConnor')
  assert.equal(sanitizeMemberSearch('   '), '')
  assert.equal(sanitizeMemberSearch('x'.repeat(150)).length, 100)
})

test('member IDs are validated before database filters', () => {
  assert.equal(isMemberUuid('7f2b8664-ec2f-4ca0-91a2-989f9ef9fbed'), true)
  assert.equal(isMemberUuid('7f2b8664-ec2f-4ca0-91a2-989f9ef9fbed?or=id.eq.x'), false)
  assert.equal(isMemberUuid('not-a-uuid'), false)
})

test('member summaries apply shared completion rules without leaking private source fields', () => {
  const summary = shapeMemberSummary({
    id: '7f2b8664-ec2f-4ca0-91a2-989f9ef9fbed',
    email: 'member@example.test',
    full_name: 'Jane Doe',
    first_name: 'Jane',
    last_name: 'Doe',
    avatar_url: 'https://example.test/avatar.png',
    location: 'Dublin',
    hobbies: ['Reading'],
    onboarding_complete: true,
    created_at: '2026-07-01T12:00:00.000Z',
    is_verified: true,
    verification_status: 'verified',
    deleted_at: null,
    account_type: 'individual',
    notification_prefs: { marketing_emails: true, verification_details: 'private' },
    stripe_account_id: 'acct_private',
    verification_details: { passport: 'private' },
  })

  assert.equal(summary.name, 'Jane Doe')
  assert.equal(summary.profileSetup.status, 'complete')
  assert.equal(summary.profileSetup.completionPercent, 100)
  assert.equal(summary.verificationStatus, 'verified')
  assert.equal('notification_prefs' in summary, false)
  assert.equal('stripe_account_id' in summary, false)
  assert.equal('verification_details' in summary, false)
})

test('legacy profiles are unmeasured rather than scored complete', () => {
  const summary = shapeMemberSummary({ id: 'legacy', full_name: 'Legacy Member', created_at: '2026-01-01T00:00:00.000Z', onboarding_complete: false })
  assert.equal(summary.profileSetup.status, 'legacy_or_untracked')
  assert.equal(summary.profileSetup.completionPercent, null)
})

test('communication preferences require explicit boolean consent values', () => {
  assert.deepEqual(shapeCommunicationPreferences({ email_notifications: false, marketing_emails: true, unsubscribed: false }), {
    emailNotifications: 'disabled',
    marketingEmails: 'enabled',
    unsubscribed: 'disabled',
  })
  assert.deepEqual(shapeCommunicationPreferences({}), {
    emailNotifications: 'not_recorded',
    marketingEmails: 'not_recorded',
    unsubscribed: 'not_recorded',
  })
})
