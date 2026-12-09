export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAnalyticsRequestConsent } from '@/lib/analytics-consent-server'
import {
  getOptedInProfileVisitorId,
  isKnownCrawler,
  parseProfileViewRequest,
} from '@/lib/monetization/privacy'

type ProfileViewTarget = ReturnType<typeof parseProfileViewRequest>
const NO_STORE = { 'Cache-Control': 'private, no-store' }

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
 * Public profile-view intake. Only the viewed entity and a session-scoped
 * dedupe token come from the browser. Analytics consent is checked against
 * the current cookie and member preference; visitor identity is a separate
 * server-derived opt-in.
 */
export async function POST(request: NextRequest) {
  if (isKnownCrawler(request.headers.get('user-agent'))) {
    return NextResponse.json({ recorded: false }, { status: 202, headers: NO_STORE })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400, headers: NO_STORE })
  }

  const target = parseProfileViewRequest(body)
  if (!target) return NextResponse.json({ error: 'Invalid profile view target' }, { status: 400, headers: NO_STORE })

  try {
    const consent = await getAnalyticsRequestConsent(request)
    if (consent.status === 'denied') {
      return NextResponse.json({ recorded: false }, { status: 202, headers: NO_STORE })
    }
    if (consent.status === 'unavailable') {
      return NextResponse.json({ error: 'Profile analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
    }

    const { user, privacySettings } = consent
    if (target.ownerType === 'personal' && user?.id === target.ownerId) {
      return NextResponse.json({ recorded: false }, { status: 202, headers: NO_STORE })
    }

    const admin = createAdminClient()
    const visibility = await checkPublicTarget(admin, target)
    if (visibility === 'not-found') {
      return NextResponse.json({ error: 'Profile not found' }, { status: 404, headers: NO_STORE })
    }
    if (visibility === 'unavailable') {
      return NextResponse.json({ error: 'Profile analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
    }

    const visitorId = user
      ? getOptedInProfileVisitorId(user.id, privacySettings)
      : null
    const { data, error } = await admin.rpc('record_profile_view_event', {
      p_owner_type: target.ownerType,
      p_owner_id: target.ownerId,
      p_view_token: target.viewToken,
      p_visitor_id: visitorId,
    })

    if (error) {
      // Do not log request bodies or visitor identifiers.
      console.error('[POST /api/analytics/profile-view] record failed')
      return NextResponse.json({ error: 'Profile analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
    }

    return NextResponse.json({ recorded: data === true }, { headers: NO_STORE })
  } catch {
    console.error('[POST /api/analytics/profile-view] request failed')
    return NextResponse.json({ error: 'Profile analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
  }
}
