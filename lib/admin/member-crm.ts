import {
  getProfileCompletionIssues,
  isStrictProfileCompletionRequired,
  type ProfileCompletionRecord,
} from '../profile/completion.ts'

export type MemberStatusFilter = 'active' | 'deleted' | 'all'
export type MemberVerificationFilter = 'all' | 'verified' | 'submitted' | 'unverified' | 'rejected'
export type MemberAccountTypeFilter = 'all' | 'individual' | 'business'

export type MemberListFilters = {
  page: number
  pageSize: 25 | 50
  search: string
  status: MemberStatusFilter
  verification: MemberVerificationFilter
  accountType: MemberAccountTypeFilter
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const VALID_STATUSES = new Set<MemberStatusFilter>(['active', 'deleted', 'all'])
const VALID_VERIFICATION = new Set<MemberVerificationFilter>(['all', 'verified', 'submitted', 'unverified', 'rejected'])
const VALID_ACCOUNT_TYPES = new Set<MemberAccountTypeFilter>(['all', 'individual', 'business'])

export type MemberProfileRecord = ProfileCompletionRecord & {
  id: string
  email?: string | null
  username?: string | null
  account_type?: string | null
  country?: string | null
  region?: string | null
  city?: string | null
  referral_code?: string | null
  referred_by?: string | null
  is_verified?: boolean | null
  verification_status?: string | null
  last_seen_at?: string | null
  trust_balance?: number | null
  notification_prefs?: unknown
}

export function isMemberUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

/** Restrict free-text input to plain name/email characters before building PostgREST `or()` syntax. */
export function sanitizeMemberSearch(value: string): string {
  return value
    .trim()
    .replace(/[^\p{L}\p{N}@.+\-\s]/gu, '')
    .replace(/\s+/g, ' ')
    .slice(0, 100)
}

function parsePositiveInteger(raw: string | null, fallback: number, maximum: number): number | null {
  if (raw == null || raw === '') return fallback
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) return null
  return value
}

export function parseMemberListFilters(params: URLSearchParams):
  | { ok: true; filters: MemberListFilters }
  | { ok: false; error: string } {
  const page = parsePositiveInteger(params.get('page'), 1, 5000)
  if (page == null) return { ok: false, error: 'Invalid page number' }

  const rawPageSize = params.get('pageSize') ?? '25'
  if (rawPageSize !== '25' && rawPageSize !== '50') {
    return { ok: false, error: 'Page size must be 25 or 50' }
  }

  const status = (params.get('status') ?? 'active') as MemberStatusFilter
  if (!VALID_STATUSES.has(status)) return { ok: false, error: 'Invalid account status filter' }

  const verification = (params.get('verification') ?? 'all') as MemberVerificationFilter
  if (!VALID_VERIFICATION.has(verification)) return { ok: false, error: 'Invalid verification filter' }

  const accountType = (params.get('accountType') ?? 'all') as MemberAccountTypeFilter
  if (!VALID_ACCOUNT_TYPES.has(accountType)) return { ok: false, error: 'Invalid account type filter' }

  return {
    ok: true,
    filters: {
      page,
      pageSize: Number(rawPageSize) as 25 | 50,
      search: sanitizeMemberSearch(params.get('q') ?? ''),
      status,
      verification,
      accountType,
    },
  }
}

type PreferenceState = 'enabled' | 'disabled' | 'not_recorded'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function preferenceState(value: unknown): PreferenceState {
  if (value === true) return 'enabled'
  if (value === false) return 'disabled'
  return 'not_recorded'
}

export function shapeCommunicationPreferences(value: unknown): {
  emailNotifications: PreferenceState
  marketingEmails: PreferenceState
  unsubscribed: PreferenceState
} {
  const prefs = asRecord(value)
  const emailNotifications = [
    prefs.email_notifications,
    prefs.emailNotifications,
    prefs.notifications_email,
    prefs.email,
  ].find(entry => typeof entry === 'boolean')
  const unsubscribed = [prefs.unsubscribed, prefs.email_unsubscribed]
    .find(entry => typeof entry === 'boolean')

  return {
    emailNotifications: preferenceState(emailNotifications),
    marketingEmails: preferenceState(prefs.marketing_emails),
    unsubscribed: preferenceState(unsubscribed),
  }
}

function displayName(profile: MemberProfileRecord): string {
  const splitName = [profile.first_name, profile.last_name]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
  return splitName || profile.full_name?.trim() || profile.username?.trim() || 'Unnamed member'
}

function verificationStatus(profile: MemberProfileRecord): string {
  if (profile.is_verified === true || profile.verification_status === 'verified') return 'verified'
  const value = profile.verification_status
  return value === 'submitted' || value === 'rejected' || value === 'unverified' || value === 'pending' || value === 'draft' || value === 'none'
    ? value
    : 'unverified'
}

function profileSetup(profile: MemberProfileRecord): {
  status: 'complete' | 'needs_attention' | 'legacy_or_untracked' | 'deleted'
  completionPercent: number | null
  missingItems: string[]
} {
  if (profile.deleted_at) return { status: 'deleted', completionPercent: null, missingItems: [] }
  if (!isStrictProfileCompletionRequired(profile)) {
    return { status: 'legacy_or_untracked', completionPercent: null, missingItems: [] }
  }

  const missingItems = getProfileCompletionIssues(profile).filter(issue => issue !== 'deleted')
  const requiredFields = 5
  const completionPercent = Math.max(0, Math.min(100, Math.round(((requiredFields - missingItems.length) / requiredFields) * 100)))
  return {
    status: missingItems.length ? 'needs_attention' : 'complete',
    completionPercent,
    missingItems,
  }
}

export function shapeMemberSummary(profile: MemberProfileRecord) {
  return {
    id: profile.id,
    name: displayName(profile),
    email: profile.email ?? null,
    username: profile.username ?? null,
    accountType: profile.account_type ?? null,
    country: profile.country ?? null,
    region: profile.region ?? null,
    city: profile.city ?? null,
    createdAt: profile.created_at ?? null,
    lastSeenAt: profile.last_seen_at ?? null,
    accountStatus: profile.deleted_at ? 'deleted' : 'active',
    verificationStatus: verificationStatus(profile),
    onboardingComplete: typeof profile.onboarding_complete === 'boolean' ? profile.onboarding_complete : null,
    profileSetup: profileSetup(profile),
    referralCode: profile.referral_code ?? null,
    referredBy: profile.referred_by ?? null,
  }
}
