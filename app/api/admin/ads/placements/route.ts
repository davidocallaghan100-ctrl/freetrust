export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { adminFreePlacementInsertValues, validateAdminFreePlacementCreateBody } from '@/lib/ads/admin-placements'
import { aggregateAdCampaignDailyMetrics, type AdCampaignDailyMetricRow } from '@/lib/ads/dashboard'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { SALES_AI_ONE_STATIC_PARTNER, salesAiOneReferralHref } from '@/lib/ads/static-placements'
import { createAdminClient } from '@/lib/supabase/admin'
import { verifyAdListingOwnership } from '@/lib/ads/ownership'

const PLACEMENT_FIELDS = [
  'id, created_by, owner_type, owner_id, billing_mode, campaign_name, objective, headline, description',
  'media_url, media_type, destination_url, listing_id, targeting, start_at, end_at',
  'daily_budget_cents, lifetime_budget_cents, cost_per_click_cents, funded_balance_cents',
  'total_funded_cents, spent_cents, status, pause_reason, approved_by, approved_at, rejection_reason, created_at, updated_at',
].join(', ')

export async function GET() {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)

  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('ad_campaigns')
      .select(PLACEMENT_FIELDS)
      .eq('billing_mode', 'admin_free')
      .order('created_at', { ascending: false })
      .limit(100)
    if (error) {
      console.error('[GET /api/admin/ads/placements] placement lookup failed:', error.message)
      return privateJson({ error: 'Admin placements are temporarily unavailable' }, 503)
    }

    const campaigns = (data ?? []) as unknown as Array<Record<string, unknown> & { id: string }>
    const campaignIds = campaigns.map(campaign => campaign.id)
    const metricsByCampaign: Record<string, { impressions: number; clicks: number; spendCents: number }> = Object.create(null)
    if (campaignIds.length > 0) {
      const metricRows: AdCampaignDailyMetricRow[] = []
      for (let offset = 0; ; offset += 1000) {
        const { data: rows, error: metricsError } = await admin
          .from('ad_campaign_daily_metrics')
          .select('campaign_id, impressions_count, clicks_count, spend_cents')
          .in('campaign_id', campaignIds)
          .range(offset, offset + 999)
        if (metricsError) {
          console.error('[GET /api/admin/ads/placements] metrics lookup failed:', metricsError.message)
          return privateJson({ error: 'Admin placement performance is temporarily unavailable' }, 503)
        }
        metricRows.push(...((rows ?? []) as unknown as AdCampaignDailyMetricRow[]))
        if (!rows || rows.length < 1000) break
      }
      Object.assign(metricsByCampaign, aggregateAdCampaignDailyMetrics(campaignIds, metricRows))
    }

    return privateJson({
      staticPlacements: [{
        ...SALES_AI_ONE_STATIC_PARTNER,
        href: salesAiOneReferralHref('feed-inline'),
      }],
      campaigns: campaigns.map(campaign => ({
        ...campaign,
        metrics: metricsByCampaign[campaign.id] ?? { impressions: 0, clicks: 0, spendCents: 0 },
      })),
    })
  } catch (error) {
    console.error('[GET /api/admin/ads/placements] unexpected:', error)
    return privateJson({ error: 'Admin placements are temporarily unavailable' }, 503)
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)

  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
  const validation = validateAdminFreePlacementCreateBody(parsed.value, auth.user.id)
  if (!validation.ok) return privateJson({ error: validation.error }, 400)
  const draft = validation.value
  if (Date.parse(draft.endAt) <= Date.now()) {
    return privateJson({ error: 'Placement end time must be in the future' }, 400)
  }

  try {
    const admin = createAdminClient()
    if (draft.listingId) {
      const listing = await verifyAdListingOwnership(admin, draft.listingId, 'personal', auth.user.id)
      if (!listing.ok) {
        return privateJson({
          error: listing.reason === 'lookup_failed'
            ? 'Listing ownership is temporarily unavailable'
            : listing.reason === 'not_owned'
              ? 'The advertised listing must belong to your admin account'
              : 'The advertised listing must be active and supported',
        }, listing.reason === 'lookup_failed' ? 503 : 400)
      }
    }

    const { data, error } = await admin
      .from('ad_campaigns')
      .insert(adminFreePlacementInsertValues(draft, auth.user.id))
      .select(PLACEMENT_FIELDS)
      .single()
    if (error || !data) {
      console.error('[POST /api/admin/ads/placements] insert failed:', error?.message ?? 'no row returned')
      return privateJson({ error: 'Admin placement could not be created' }, 503)
    }
    return privateJson({ campaign: data }, 201)
  } catch (error) {
    console.error('[POST /api/admin/ads/placements] unexpected:', error)
    return privateJson({ error: 'Admin placement could not be created' }, 503)
  }
}
