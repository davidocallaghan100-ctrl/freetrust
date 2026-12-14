// Supabase intentionally allows future assurance-level strings in its SDK type.
export type AuthenticatorAssuranceLevel = string | null | undefined

export function requiresAuthenticatorChallenge(
  currentLevel: AuthenticatorAssuranceLevel,
  nextLevel: AuthenticatorAssuranceLevel,
): boolean {
  return currentLevel === 'aal1' && nextLevel === 'aal2'
}

export function hasKnownAuthenticatorAssurance(
  currentLevel: AuthenticatorAssuranceLevel,
  nextLevel: AuthenticatorAssuranceLevel,
): boolean {
  return currentLevel === 'aal2'
    || (currentLevel === 'aal1' && (nextLevel === 'aal1' || nextLevel === 'aal2'))
}

export function safePostAuthRedirect(value: string | null | undefined, fallback = '/feed'): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return fallback

  try {
    const destination = new URL(value, 'https://freetrust.invalid')
    if (destination.origin !== 'https://freetrust.invalid') return fallback
    if (destination.pathname === '/auth/mfa' || destination.pathname.startsWith('/auth/mfa/')) return fallback
    return `${destination.pathname}${destination.search}${destination.hash}`
  } catch {
    return fallback
  }
}

export type PasskeyOperation = 'signIn' | 'register' | 'list' | 'rename' | 'delete'

const PASSKEY_FAILURE_MESSAGES: Record<PasskeyOperation, string> = {
  signIn: 'Could not sign in with that passkey. Try again or use email instead.',
  register: 'Could not add this passkey. Please try again.',
  list: 'Could not load your saved passkeys. Please try again.',
  rename: 'Could not rename this passkey. Please try again.',
  delete: 'Could not remove this passkey. Please try again.',
}

export function passkeyErrorMessage(error: unknown, operation: PasskeyOperation): string {
  const detail = error && typeof error === 'object'
    ? error as { code?: unknown; name?: unknown; message?: unknown }
    : {}
  const normalized = [detail.code, detail.name, detail.message, error]
    .filter(value => typeof value === 'string')
    .join(' ')
    .toLowerCase()

  if (normalized.includes('webauthn_credential_not_found') || normalized.includes('credential not found')) {
    return 'Passkey not recognised. Try another passkey or sign in with email.'
  }
  if (normalized.includes('passkey_disabled')) {
    return 'Passkeys are not enabled for FreeTrust yet. You can still use email sign-in.'
  }
  if (normalized.includes('notsupportederror') || normalized.includes('not supported') || normalized.includes('not_supported')) {
    return 'Passkeys are not supported on this device or browser.'
  }
  if (normalized.includes('notallowederror') || normalized.includes('cancel')) {
    return 'The passkey prompt was cancelled. Try again when you are ready.'
  }
  return PASSKEY_FAILURE_MESSAGES[operation]
}
