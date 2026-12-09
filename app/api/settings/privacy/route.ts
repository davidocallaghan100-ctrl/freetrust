export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import {
  ANALYTICS_CONSENT_COOKIE,
  ANALYTICS_CONSENT_VERSION,
  createAnalyticsConsentCookieValue,
  isMissingAuthSessionError,
} from '@/lib/analytics-consent'
import { createClient } from '@/lib/supabase/server'

const NO_STORE = { 'Cache-Control': 'private, no-store' }

function jsonWithConsentCookie(
  request: NextRequest,
  payload: unknown,
  status: number,
  choice: boolean | null = null,
  pending = false,
) {
  const response = NextResponse.json(payload, { status, headers: NO_STORE })
  if (choice !== null) {
    response.cookies.set(ANALYTICS_CONSENT_COOKIE, createAnalyticsConsentCookieValue(choice, pending), {
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
      sameSite: 'lax',
      secure: request.nextUrl.protocol === 'https:',
      httpOnly: false,
    })
  }
  return response
}

export async function GET() {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError && !isMissingAuthSessionError(authError)) {
      return NextResponse.json({ error: 'Privacy settings are temporarily unavailable' }, { status: 503, headers: NO_STORE })
    }
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })

    const { data, error } = await supabase
      .from('profiles')
      .select('privacy_settings')
      .eq('id', user.id)
      .maybeSingle()

    if (error || !data) {
      console.error('[GET /api/settings/privacy] settings unavailable')
      return NextResponse.json({ error: 'Privacy settings are temporarily unavailable' }, { status: 503, headers: NO_STORE })
    }

    return NextResponse.json({ privacy_settings: data.privacy_settings ?? {} }, { headers: NO_STORE })
  } catch {
    return NextResponse.json({ error: 'Privacy settings are temporarily unavailable' }, { status: 503, headers: NO_STORE })
  }
}

// PATCH /api/settings/privacy — update the member's privacy_settings JSONB.
export async function PATCH(request: NextRequest) {
  let body: Record<string, unknown> | null
  try {
    body = await request.json() as Record<string, unknown>
  } catch {
    body = null
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonWithConsentCookie(request, { error: 'Invalid request body' }, 400)
  }

  const hasConsentChoice = Object.prototype.hasOwnProperty.call(body, 'analytics_consent')
  const requestedConsent = hasConsentChoice && typeof body.analytics_consent === 'boolean'
    ? body.analytics_consent
    : null
  const respond = (payload: unknown, status: number, consentSaved = false) => {
    // A denial is returned even when persistence fails. A pending grant is
    // also returned on error, preventing a stale prior cookie from reopening
    // the analytics gate until the account preference is confirmed.
    const setChoice = requestedConsent === false
      ? false
      : requestedConsent === true && consentSaved
        ? true
        : requestedConsent === true && status !== 401
          ? true
          : null
    const pending = requestedConsent === true && !consentSaved && status !== 401
    return jsonWithConsentCookie(request, payload, status, setChoice, pending)
  }

  if (hasConsentChoice && requestedConsent === null) {
    return respond({ error: 'Invalid analytics_consent setting' }, 400)
  }

  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError && !isMissingAuthSessionError(authError)) {
      return respond({ error: 'Privacy settings are temporarily unavailable' }, 503)
    }
    if (!user) return respond({ error: 'Unauthorized' }, 401)

    const allowed = [
      'profile_visibility',
      'show_trust_score',
      'show_online_status',
      'show_on_map',
      'anonymous_profile_views',
      'analytics_consent',
    ] as const
    type AllowedKey = typeof allowed[number]
    const privacy: Partial<Record<AllowedKey, unknown>> = {}
    for (const key of allowed) {
      if (!(key in body)) continue
      const value = body[key]
      if (key === 'profile_visibility') {
        if (value !== 'public' && value !== 'connections' && value !== 'private') {
          return respond({ error: 'Invalid profile visibility setting' }, 400)
        }
      } else if (typeof value !== 'boolean') {
        return respond({ error: `Invalid ${key} setting` }, 400)
      }
      privacy[key] = value
    }

    const { data: existing, error: existingError } = await supabase
      .from('profiles')
      .select('privacy_settings')
      .eq('id', user.id)
      .maybeSingle()

    if (existingError || !existing) {
      console.error('[PATCH /api/settings/privacy] existing settings unavailable')
      return respond({ error: 'Privacy settings are temporarily unavailable' }, 503)
    }

    const existingSettings = existing.privacy_settings
      && typeof existing.privacy_settings === 'object'
      && !Array.isArray(existing.privacy_settings)
      ? existing.privacy_settings as Record<string, unknown>
      : {}
    const merged: Record<string, unknown> = { ...existingSettings, ...privacy }
    if (Object.prototype.hasOwnProperty.call(privacy, 'analytics_consent')) {
      merged.analytics_consent_version = ANALYTICS_CONSENT_VERSION
      merged.analytics_consent_at = new Date().toISOString()
    }

    const { data: profile, error } = await supabase
      .from('profiles')
      .update({ privacy_settings: merged, updated_at: new Date().toISOString() })
      .eq('id', user.id)
      .select('privacy_settings')
      .single()

    if (error || !profile) {
      console.error('[PATCH /api/settings/privacy] update failed')
      return respond({ error: 'Could not save privacy settings' }, 500)
    }

    return respond({ privacy_settings: profile.privacy_settings }, 200, true)
  } catch {
    return respond({ error: 'Could not save privacy settings' }, 500)
  }
}
