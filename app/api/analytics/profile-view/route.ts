export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hasAnalyticsConsentCookieValue, hasMemberAnalyticsConsent } from '@/lib/analytics-consent'
import {
  getOptedInProfileVisitorId,
  isKnownCrawler,
  parseProfileViewRequest,
} from '@/lib/monetization/privacy'

type ProfileViewTarget = ReturnType<typeof parseProfileViewRequest>

async function checkPublicTarget(
  admin: ReturnType<typeof createAdminClient>,
  target: NonNullable<ProfileViewTarget>,
): Promise<'public' | 'not-found' | 'unavailable'> {
  if (target.ownerType === 'personal') {
    const { data, error } = await admin
      .from('profiles')
      .select('id, privacy_settings, deleted_at')
      .eq('id', target.ownerId)
      .maybeSingle()
    if (error) return 'unavailable'
    if (!data || data.deleted_at) return 'not-found'
    const settings = data.privacy_settings && typeof data.privacy_settings === 'object'
      ? data.privacy_settings as Record<string, unknown>
      : {}
    return (settings.profile_visibility ?? 'public') === 'public' ? 'public' : 'not-found'
  }

  if (target.ownerType === 'business') {
    const { data, error } = await admin
      .from('businesses')
      .select('id, status')
      .eq('id', target.ownerId)
      .maybeSingle()
    if (error) return 'unavailable'
    return data?.status === 'active' ? 'public' : 'not-found'
  }

  const { data, error } = await admin
    .from('organisations')
    .select('id, status')
    .eq('id', target.ownerId)
    .maybeSingle()
  if (error) return 'unavailable'
  return data?.status === 'active' ? 'public' : 'not-found'
}

/**
 * Public profile-view intake. The body contains only the viewed entity and a
 * session-scoped idempotency token. Visitor identity is derived exclusively
 * from Supabase's server-authenticated session and the stored opt-in setting.
 */
export async function POST(request: NextRequest) {
  if (isKnownCrawler(request.headers.get('user-agent'))) {
    return NextResponse.json({ recorded: false }, { status: 202, headers: { 'Cache-Control': 'no-store' } })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const target = parseProfileViewRequest(body)
  if (!target) return NextResponse.json({ error: 'Invalid profile view target' }, { status: 400 })

  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    // Do not count a member opening their own personal profile from the profile
    // page shell. Entity views remain countable because their owner IDs differ
    // from the users who administer those entities.
    if (target.ownerType === 'personal' && user?.id === target.ownerId) {
      return NextResponse.json({ recorded: false }, { headers: { 'Cache-Control': 'no-store' } })
    }

    const admin = createAdminClient()
    const visibility = await checkPublicTarget(admin, target)
    if (visibility === 'not-found') {
      return NextResponse.json({ error: 'Profile not found' }, { status: 404 })
    }
    if (visibility === 'unavailable') {
      return NextResponse.json({ error: 'Profile analytics is temporarily unavailable' }, { status: 503 })
    }

    let visitorId: string | null = null
    if (user) {
      const { data: visitorProfile, error: visitorProfileError } = await admin
        .from('profiles')
        .select('privacy_settings, deleted_at')
        .eq('id', user.id)
        .maybeSingle()

      if (visitorProfileError) {
        return NextResponse.json({ error: 'Profile analytics is temporarily unavailable' }, { status: 503 })
      }
      if (!visitorProfile || visitorProfile.deleted_at || !hasMemberAnalyticsConsent(visitorProfile.privacy_settings)) {
        return NextResponse.json({ recorded: false }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
      }
      visitorId = getOptedInProfileVisitorId(user.id, visitorProfile.privacy_settings)
    } else if (!hasAnalyticsConsentCookieValue(request.cookies.get('ft_consent_v2')?.value)) {
      return NextResponse.json({ recorded: false }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
    }

    const { data, error } = await admin.rpc('record_profile_view_event', {
      p_owner_type: target.ownerType,
      p_owner_id: target.ownerId,
      p_view_token: target.viewToken,
      p_visitor_id: visitorId,
    })

    if (error) {
      // Do not log request bodies or visitor identifiers.
      console.error('[POST /api/analytics/profile-view] record failed')
      return NextResponse.json({ error: 'Profile analytics is temporarily unavailable' }, { status: 503 })
    }

    return NextResponse.json(
      { recorded: data === true },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  } catch {
    console.error('[POST /api/analytics/profile-view] request failed')
    return NextResponse.json({ error: 'Profile analytics is temporarily unavailable' }, { status: 503 })
  }
}
