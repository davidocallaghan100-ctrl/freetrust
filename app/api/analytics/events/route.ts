export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { hasAnalyticsConsentCookieValue, hasMemberAnalyticsConsent } from '@/lib/analytics-consent'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EVENT_TYPES = new Set([
  'service_view', 'product_view', 'post_view', 'post_like', 'post_comment', 'post_share',
  'service_enquiry', 'product_enquiry', 'profile_search_appearance',
])
const ENTITY_TYPES = new Set(['profile', 'service', 'product', 'post', 'message', 'follower', 'search'])

type EventInput = {
  userId?: unknown
  eventType?: unknown
  entityType?: unknown
  entityId?: unknown
  metadata?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export async function POST(request: NextRequest) {
  const consentCookie = request.cookies.get('ft_consent_v2')?.value
  if (!hasAnalyticsConsentCookieValue(consentCookie)) {
    return NextResponse.json({ recorded: false }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
  }

  let body: EventInput
  try {
    const parsed = await request.json() as unknown
    if (!isRecord(parsed)) return NextResponse.json({ error: 'Invalid analytics event' }, { status: 400 })
    body = parsed as EventInput
  } catch {
    return NextResponse.json({ error: 'Invalid analytics event' }, { status: 400 })
  }

  if (typeof body.userId !== 'string' || !UUID_RE.test(body.userId)
    || typeof body.eventType !== 'string' || !EVENT_TYPES.has(body.eventType)) {
    return NextResponse.json({ error: 'Invalid analytics event' }, { status: 400 })
  }
  if (body.entityType != null && (typeof body.entityType !== 'string' || !ENTITY_TYPES.has(body.entityType))) {
    return NextResponse.json({ error: 'Invalid analytics entity type' }, { status: 400 })
  }
  if (body.entityId != null && (typeof body.entityId !== 'string' || !UUID_RE.test(body.entityId))) {
    return NextResponse.json({ error: 'Invalid analytics entity id' }, { status: 400 })
  }
  if (body.metadata != null && !isRecord(body.metadata)) {
    return NextResponse.json({ error: 'Invalid analytics metadata' }, { status: 400 })
  }
  if (body.metadata != null && JSON.stringify(body.metadata).length > 8192) {
    return NextResponse.json({ error: 'Analytics metadata is too large' }, { status: 400 })
  }

  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError) {
      return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503 })
    }

    if (user) {
      const { data: profile, error: profileError } = await supabase
        .from('profiles')
        .select('privacy_settings, deleted_at')
        .eq('id', user.id)
        .maybeSingle()

      if (profileError) {
        return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503 })
      }
      if (!profile || profile.deleted_at || !hasMemberAnalyticsConsent(profile.privacy_settings)) {
        return NextResponse.json({ recorded: false }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
      }
    }

    const client = user ? supabase : createAdminClient()
    const { data, error } = await client.rpc('track_event', {
      p_user_id: body.userId,
      p_event_type: body.eventType,
      p_entity_type: typeof body.entityType === 'string' ? body.entityType : null,
      p_entity_id: typeof body.entityId === 'string' ? body.entityId : null,
      p_metadata: isRecord(body.metadata) ? body.metadata : null,
    })

    if (error) {
      console.error('[POST /api/analytics/events] event write failed')
      return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503 })
    }

    return NextResponse.json(
      { recorded: typeof data === 'string', id: typeof data === 'string' ? data : null },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  } catch {
    console.error('[POST /api/analytics/events] request failed')
    return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503 })
  }
}
