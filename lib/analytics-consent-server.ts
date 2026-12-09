import type { User } from '@supabase/supabase-js'
import type { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import {
  ANALYTICS_CONSENT_COOKIE,
  hasAnalyticsConsentCookieValue,
  hasMemberAnalyticsConsent,
  isMissingAuthSessionError,
} from '@/lib/analytics-consent'

type ServerSupabaseClient = Awaited<ReturnType<typeof createClient>>

export type AnalyticsRequestConsent =
  | { status: 'allowed'; user: User | null; privacySettings: unknown; supabase: ServerSupabaseClient }
  | { status: 'denied' }
  | { status: 'unavailable' }

/**
 * Resolve the current first-party consent cookie and, for members, the
 * versioned account preference. A cookie denial always wins so a failed
 * account update cannot reopen analytics on a direct or retried request.
 */
export async function getAnalyticsRequestConsentFromCookie(
  cookieChoice: string | null | undefined,
): Promise<AnalyticsRequestConsent> {
  if (!hasAnalyticsConsentCookieValue(cookieChoice)) return { status: 'denied' }

  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError && !isMissingAuthSessionError(authError)) return { status: 'unavailable' }
    if (!user) return { status: 'allowed', user: null, privacySettings: null, supabase }

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('privacy_settings, deleted_at')
      .eq('id', user.id)
      .maybeSingle()

    if (profileError) return { status: 'unavailable' }
    if (!profile || profile.deleted_at || !hasMemberAnalyticsConsent(profile.privacy_settings)) {
      return { status: 'denied' }
    }

    return { status: 'allowed', user, privacySettings: profile.privacy_settings, supabase }
  } catch {
    return { status: 'unavailable' }
  }
}

export async function getAnalyticsRequestConsent(request: NextRequest): Promise<AnalyticsRequestConsent> {
  return getAnalyticsRequestConsentFromCookie(request.cookies.get(ANALYTICS_CONSENT_COOKIE)?.value)
}
