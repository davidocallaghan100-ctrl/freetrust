export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { AD_REPORT_STATUSES } from '@/lib/ads/api-contracts'
import { privateJson } from '@/lib/ads/http'
import { createAdminClient } from '@/lib/supabase/admin'

export async function GET(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)

  const status = request.nextUrl.searchParams.get('status') ?? 'open'
  if (status !== 'all' && !AD_REPORT_STATUSES.includes(status as typeof AD_REPORT_STATUSES[number])) {
    return privateJson({ error: 'Invalid report status filter' }, 400)
  }

  try {
    const admin = createAdminClient()
    let query = admin
      .from('ad_campaign_reports')
      .select('id, campaign_id, reporter_id, reason, details, status, reviewed_by, reviewed_at, created_at')
      .order('created_at', { ascending: false })
      .limit(100)
    if (status !== 'all') query = query.eq('status', status)
    const { data: reports, error } = await query
    if (error) {
      console.error('[GET /api/admin/ads/reports] lookup failed:', error.message)
      return privateJson({ error: 'Campaign reports are temporarily unavailable' }, 503)
    }

    const campaignIds = Array.from(new Set((reports ?? []).map(row => row.campaign_id).filter((id): id is string => typeof id === 'string')))
    const campaigns = new Map<string, Record<string, unknown>>()
    if (campaignIds.length > 0) {
      const { data, error: campaignError } = await admin
        .from('ad_campaigns')
        .select('id, campaign_name, headline, owner_type, owner_id, status, livemode')
        .in('id', campaignIds)
      if (campaignError) {
        console.error('[GET /api/admin/ads/reports] campaign lookup failed:', campaignError.message)
        return privateJson({ error: 'Campaign reports are temporarily unavailable' }, 503)
      }
      for (const campaign of data ?? []) campaigns.set(campaign.id, campaign as Record<string, unknown>)
    }

    return privateJson({ reports: (reports ?? []).map(report => ({
      ...report,
      campaign: campaigns.get(report.campaign_id) ?? null,
    })) })
  } catch (error) {
    console.error('[GET /api/admin/ads/reports] unexpected:', error)
    return privateJson({ error: 'Campaign reports are temporarily unavailable' }, 503)
  }
}
