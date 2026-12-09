export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { getAnalyticsRequestConsent } from '@/lib/analytics-consent-server'
import { createAdminClient } from '@/lib/supabase/admin'

const NO_STORE = { 'Cache-Control': 'private, no-store' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const EVENT_CONFIG = {
  service_view: { entityType: 'service', target: 'listing', productType: 'service', requiresMember: false, isView: true },
  product_view: { entityType: 'product', target: 'listing', productType: 'product', requiresMember: false, isView: true },
  post_view: { entityType: 'post', target: 'post', requiresMember: false, isView: true },
  post_like: { entityType: 'post', target: 'post', requiresMember: true, isView: false },
  post_comment: { entityType: 'post', target: 'post', requiresMember: true, isView: false },
  post_share: { entityType: 'post', target: 'post', requiresMember: true, isView: false },
  service_enquiry: { entityType: 'service', target: 'listing', productType: 'service', requiresMember: true, isView: false },
  product_enquiry: { entityType: 'product', target: 'listing', productType: 'product', requiresMember: true, isView: false },
  profile_search_appearance: { entityType: 'profile', target: 'profile', requiresMember: true, isView: false },
} as const

type CollectableEventType = keyof typeof EVENT_CONFIG

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}

function isCollectableEvent(value: unknown): value is CollectableEventType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(EVENT_CONFIG, value)
}

/**
 * Same-origin, consent-checked event intake. The event owner is re-derived
 * from its target, the actor is derived from Supabase auth, and the service-
 * role RPC independently validates ownership and the member preference.
 */
export async function POST(request: NextRequest) {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400, headers: NO_STORE })
  }

  if (!isRecord(body)
    || !isUuid(body.userId)
    || !isCollectableEvent(body.eventType)
    || !isUuid(body.entityId)) {
    return NextResponse.json({ error: 'Invalid analytics event' }, { status: 400, headers: NO_STORE })
  }

  const eventType = body.eventType
  const config = EVENT_CONFIG[eventType]
  if (body.entityType !== config.entityType) {
    return NextResponse.json({ error: 'Invalid analytics target' }, { status: 400, headers: NO_STORE })
  }

  const metadata = body.metadata === null || body.metadata === undefined
    ? null
    : isRecord(body.metadata)
      ? body.metadata
      : undefined
  if (metadata === undefined) {
    return NextResponse.json({ error: 'Invalid analytics metadata' }, { status: 400, headers: NO_STORE })
  }
  if (metadata && new TextEncoder().encode(JSON.stringify(metadata)).byteLength > 8192) {
    return NextResponse.json({ error: 'Analytics metadata is too large' }, { status: 413, headers: NO_STORE })
  }

  try {
    const consent = await getAnalyticsRequestConsent(request)
    if (consent.status === 'denied') {
      return NextResponse.json({ recorded: false }, { status: 202, headers: NO_STORE })
    }
    if (consent.status === 'unavailable') {
      return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
    }

    const actorId = consent.user?.id ?? null
    if ((config.requiresMember && !actorId) || (config.isView && actorId === body.userId)) {
      return NextResponse.json({ recorded: false }, { status: 202, headers: NO_STORE })
    }

    const admin = createAdminClient()
    let ownerId: string | null = null

    if (config.target === 'listing') {
      const { data, error } = await admin
        .from('listings')
        .select('id, seller_id, product_type, status')
        .eq('id', body.entityId)
        .maybeSingle()
      if (error) {
        console.error('[POST /api/analytics/events] listing lookup failed')
        return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
      }
      const expectedType = config.productType === 'service' ? 'service' : 'product'
      const isExpectedType = expectedType === 'service'
        ? data?.product_type === 'service'
        : Boolean(data && data.product_type !== 'service')
      if (data?.status === 'active' && isExpectedType && isUuid(data.seller_id)) ownerId = data.seller_id
    } else if (config.target === 'post') {
      const { data, error } = await admin
        .from('feed_posts')
        .select('id, user_id')
        .eq('id', body.entityId)
        .maybeSingle()
      if (error) {
        console.error('[POST /api/analytics/events] post lookup failed')
        return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
      }
      if (isUuid(data?.user_id)) ownerId = data.user_id
    } else {
      const { data, error } = await admin
        .from('profiles')
        .select('id, privacy_settings, deleted_at')
        .eq('id', body.entityId)
        .maybeSingle()
      if (error) {
        console.error('[POST /api/analytics/events] profile lookup failed')
        return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
      }
      const settings = isRecord(data?.privacy_settings) ? data.privacy_settings : {}
      if (data && !data.deleted_at && (settings.profile_visibility ?? 'public') === 'public') ownerId = data.id
    }

    if (!ownerId || ownerId !== body.userId) {
      return NextResponse.json({ recorded: false }, { status: 202, headers: NO_STORE })
    }

    const { data, error } = await admin.rpc('record_consented_analytics_event', {
      p_user_id: ownerId,
      p_actor_id: actorId,
      p_event_type: eventType,
      p_entity_type: config.entityType,
      p_entity_id: body.entityId,
      p_metadata: metadata,
    })
    if (error) {
      console.error('[POST /api/analytics/events] record failed')
      return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
    }

    return NextResponse.json(
      typeof data === 'string' ? { id: data, recorded: true } : { recorded: false },
      { headers: NO_STORE },
    )
  } catch {
    console.error('[POST /api/analytics/events] request failed')
    return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503, headers: NO_STORE })
  }
}
