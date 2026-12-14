import assert from 'node:assert/strict'
import test from 'node:test'
import {
  hasKnownAuthenticatorAssurance,
  passkeyErrorMessage,
  requiresAuthenticatorChallenge,
  safePostAuthRedirect,
} from '../lib/auth/security.ts'

test('only AAL1 sessions that need AAL2 require an authenticator challenge', () => {
  assert.equal(requiresAuthenticatorChallenge('aal1', 'aal2'), true)
  assert.equal(requiresAuthenticatorChallenge('aal1', 'aal1'), false)
  assert.equal(requiresAuthenticatorChallenge('aal2', 'aal2'), false)
  assert.equal(requiresAuthenticatorChallenge(null, 'aal2'), false)
})

test('unreadable assurance levels are not treated as safe to continue', () => {
  assert.equal(hasKnownAuthenticatorAssurance('aal1', 'aal1'), true)
  assert.equal(hasKnownAuthenticatorAssurance('aal1', 'aal2'), true)
  assert.equal(hasKnownAuthenticatorAssurance('aal2', 'aal2'), true)
  assert.equal(hasKnownAuthenticatorAssurance(null, 'aal2'), false)
  assert.equal(hasKnownAuthenticatorAssurance('aal1', null), false)
})

test('post-auth redirects stay on a safe internal route', () => {
  assert.equal(safePostAuthRedirect('/settings?tab=security'), '/settings?tab=security')
  assert.equal(safePostAuthRedirect('//example.com'), '/feed')
  assert.equal(safePostAuthRedirect('https://example.com'), '/feed')
  assert.equal(safePostAuthRedirect('/auth/mfa'), '/feed')
  assert.equal(safePostAuthRedirect('/auth/mfa/extra'), '/feed')
  assert.equal(safePostAuthRedirect('/' + String.fromCharCode(92) + 'example.com'), '/feed')
  assert.equal(safePostAuthRedirect(null, '/wallet'), '/wallet')
})

test('passkey failures are translated into plain English', () => {
  assert.match(passkeyErrorMessage({ code: 'webauthn_credential_not_found' }, 'signIn'), /not recognised/i)
  assert.match(passkeyErrorMessage({ name: 'NotAllowedError' }, 'register'), /cancelled/i)
  assert.match(passkeyErrorMessage({ name: 'NotSupportedError' }, 'signIn'), /not supported/i)
  assert.match(passkeyErrorMessage({ code: 'passkey_disabled' }, 'register'), /not enabled/i)
  assert.match(passkeyErrorMessage(new Error('server unavailable'), 'delete'), /could not remove/i)
})
