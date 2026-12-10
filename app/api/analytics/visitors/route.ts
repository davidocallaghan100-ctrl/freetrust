export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  getAccountEntitlements,
  MonetizationAccessError,
  MonetizationDataError,
} from '@/lib/monetization/entitlements'
import {
  getOptedInProfileVisitorId,
  isProfileViewOwnerType,
} from '@/lib/monetization/privacy'

const DAY_MS = 24 * 60 * 60 * 1000
const ALLOWED_DAYS = new Set([7, 30, 90])
const PAGE_SIZE = 25
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type VisitorEventRow = {
  visitor_id: string
  first_seen_at: string
  last_seen_at: string
  visit_count: number | string
  total_visitors: number | string
}

type VisitorProfileRow = {
  id: string
  full_name: string | null
  username: string | null
  avatar_url: string | null
  privacy_settings: unknown
}

function integerParam(value: string | null, fallback: number): number | null {
  if (value === null) return fallback
  if (!/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

/** Return only identities that are currently public and explicitly opted out of anonymous viewing. */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const params = request.nextUrl.searchParams
    const requestedOwnerType = params.get('ownerType') ?? 'personal'
    if (!isProfileViewOwnerType(requestedOwnerType)) {
      return NextResponse.json({ error: 'Invalid analytics owner type' }, { status: 400 })
    }

    const ownerIdParam = params.get('ownerId')
    const ownerId = requestedOwnerType === 'personal' && !ownerIdParam ? user.id : ownerIdParam
    if (!ownerId || !UUID_RE.test(ownerId)) {
      return NextResponse.json({ error: 'Invalid analytics owner' }, { status: 400 })
    }
    if (requestedOwnerType === 'personal' && ownerId !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    // Personal profile analytics is scoped to the authenticated profile. Paid
    // subscription ownership remains limited to businesses/organisations.
    // Entity visitor history requires an active entitlement and owner/admin access.
    if (requestedOwnerType !== 'personal') {
      try {
        const entitlements = await getAccountEntitlements(user.id, {
          ownerType: requestedOwnerType,
          ownerId,
        })
        if (!entitlements.active || !entitlements.features.profileVisitors) {
          return NextResponse.json({
            error: 'Profile visitor history requires an active Professional or Business plan for this account.',
            upgradeRequired: true,
          }, { status: 402, headers: { 'Cache-Control': 'private, no-store' } })
        }
      } catch (error) {
        if (error instanceof MonetizationAccessError) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        if (error instanceof MonetizationDataError) {
          return NextResponse.json({ error: 'Subscription information is temporarily unavailable' }, { status: 503 })
        }
        throw error
      }
    }

    const requestedDays = integerParam(params.get('days'), 30)
    const offset = integerParam(params.get('offset'), 0)
    if (requestedDays === null || !ALLOWED_DAYS.has(requestedDays)) {
      return NextResponse.json({ error: 'days must be 7, 30, or 90' }, { status: 400 })
    }
    if (offset === null || offset > 100000) {
      return NextResponse.json({ error: 'Invalid visitor page' }, { status: 400 })
    }

    const since = new Date(Date.now() - requestedDays * DAY_MS).toISOString()
    const sinceDate = new Date(Date.now() - (requestedDays - 1) * DAY_MS).toISOString().slice(0, 10)
    const admin = createAdminClient()
    const [visitorResult, aggregateResult] = await Promise.all([
      admin.rpc('get_profile_visitor_summary', {
        p_owner_type: requestedOwnerType,
        p_owner_id: ownerId,
        p_since: since,
        p_limit: PAGE_SIZE,
        p_offset: offset,
      }),
      admin
        .from('profile_view_daily_aggregates')
        .select('total_views')
        .eq('owner_type', requestedOwnerType)
        .eq('owner_id', ownerId)
        .gte('view_date', sinceDate),
    ])

    if (visitorResult.error || aggregateResult.error) {
      console.error('[GET /api/analytics/visitors] database query failed')
      return NextResponse.json({ error: 'Profile visitor analytics is temporarily unavailable' }, { status: 503 })
    }

    const rows = (Array.isArray(visitorResult.data) ? visitorResult.data : []) as VisitorEventRow[]
    const visitorIds = Array.from(new Set(rows.map(row => row.visitor_id).filter(id => UUID_RE.test(id))))
    let profiles: VisitorProfileRow[] = []

    if (visitorIds.length) {
      const { data, error } = await admin
        .from('profiles')
        .select('id, full_name, username, avatar_url, privacy_settings')
        .in('id', visitorIds)
        .is('deleted_at', null)

      if (error) {
        console.error('[GET /api/analytics/visitors] visitor privacy lookup failed')
        return NextResponse.json({ error: 'Profile visitor analytics is temporarily unavailable' }, { status: 503 })
      }
      profiles = (data ?? []) as VisitorProfileRow[]
    }

    const visibleProfiles = new Map(
      profiles
        .filter(profile => getOptedInProfileVisitorId(profile.id, profile.privacy_settings) === profile.id)
        .map(profile => [profile.id, profile]),
    )

    const visitors = rows.flatMap(row => {
      const profile = visibleProfiles.get(row.visitor_id)
      if (!profile) return []
      const username = typeof profile.username === 'string' && profile.username.trim()
        ? profile.username.trim()
        : null
      const displayName = typeof profile.full_name === 'string' && profile.full_name.trim()
        ? profile.full_name.trim()
        : username ?? 'FreeTrust member'

      return [{
        displayName,
        username,
        avatarUrl: typeof profile.avatar_url === 'string' ? profile.avatar_url : null,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        visitCount: Number(row.visit_count) || 0,
      }]
    })

    const totalViews = (aggregateResult.data ?? []).reduce((sum, row) => sum + (Number(row.total_views) || 0), 0)
    const totalVisitors = rows.length ? Number(rows[0].total_visitors) || 0 : 0
    const nextOffset = offset + rows.length < totalVisitors ? offset + rows.length : null

    return NextResponse.json({
      ownerType: requestedOwnerType,
      days: requestedDays,
      totalViews,
      visitors,
      nextOffset,
    }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    console.error('[GET /api/analytics/visitors] request failed')
    if (error instanceof MonetizationDataError) {
      return NextResponse.json({ error: 'Subscription information is temporarily unavailable' }, { status: 503 })
    }
    return NextResponse.json({ error: 'Profile visitor analytics is temporarily unavailable' }, { status: 503 })
  }
}
