export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { privateJson } from '@/lib/ads/http'

const STATUSES = ['draft', 'pending_approval', 'active', 'paused', 'completed', 'rejected']
const CAMPAIGN_FIELDS = [
  'id, created_by, owner_type, owner_id, billing_mode, livemode, campaign_name, objective, headline, description',
  'media_url, media_type, destination_url, listing_id, targeting, start_at, end_at',
  'daily_budget_cents, lifetime_budget_cents, cost_per_click_cents, funded_balance_cents',
  'total_funded_cents, spent_cents, status, pause_reason, moderated_by, moderated_at, approved_by, approved_at, rejection_reason, created_at, updated_at',
].join(', ')

export async function GET(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)

  const requestedStatus = request.nextUrl.searchParams.get('status') ?? 'pending_approval'
  if (requestedStatus !== 'all' && !STATUSES.includes(requestedStatus)) {
    return privateJson({ error: 'Invalid campaign status filter' }, 400)
  }
  const requestedLimit = Number(request.nextUrl.searchParams.get('limit') ?? 100)
  const limit = Number.isInteger(requestedLimit) && requestedLimit >= 1 && requestedLimit <= 100
    ? requestedLimit
    : 100

  try {
    const admin = createAdminClient()
    let query = admin
      .from('ad_campaigns')
      .select(CAMPAIGN_FIELDS)
      .eq('billing_mode', 'prepaid')
      .order('created_at', { ascending: false })
      .limit(limit)
    if (requestedStatus !== 'all') query = query.eq('status', requestedStatus)
    const { data, error } = await query
    if (error) {
      console.error('[GET /api/admin/ads/campaigns] lookup failed:', error.message)
      return privateJson({ error: 'Campaign review queue is temporarily unavailable' }, 503)
    }
    return privateJson({ campaigns: data ?? [] })
  } catch (error) {
    console.error('[GET /api/admin/ads/campaigns] unexpected:', error)
    return privateJson({ error: 'Campaign review queue is temporarily unavailable' }, 503)
  }
}
