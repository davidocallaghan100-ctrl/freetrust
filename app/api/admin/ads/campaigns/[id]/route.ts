export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { buildAdminCampaignUpdate } from '@/lib/ads/api-contracts'
import { validateAdCampaignForPublication, type AdCampaignRow } from '@/lib/ads/campaigns'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { isUuid } from '@/lib/ads/policy'
import { verifyAdListingOwnership } from '@/lib/ads/ownership'
import { validateAdCampaignMediaUpload } from '@/lib/ads/media-server'
import { createAdminClient } from '@/lib/supabase/admin'

const CAMPAIGN_FIELDS = [
  'id, created_by, owner_type, owner_id, billing_mode, livemode, campaign_name, objective, cta_action, headline, description',
  'media_url, ad_media_storage_path, media_type, destination_url, listing_id, targeting, start_at, end_at',
  'daily_budget_cents, lifetime_budget_cents, cost_per_click_cents, funded_balance_cents',
  'total_funded_cents, spent_cents, status, pause_reason, moderated_by, moderated_at, approved_by, approved_at, rejection_reason, created_at, updated_at',
].join(', ')

function dublinDate(date = new Date()): string {
  const values = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Dublin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const part = (type: string) => values.find(value => value.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

export async function PATCH(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)
  if (!isUuid(params.id)) return privateJson({ error: 'Invalid campaign id' }, 400)

  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)

  try {
    const admin = createAdminClient()
    const { data: rawCampaign, error: campaignError } = await admin
      .from('ad_campaigns')
      .select(CAMPAIGN_FIELDS)
      .eq('id', params.id)
      .eq('billing_mode', 'prepaid')
      .maybeSingle()
    if (campaignError) {
      console.error('[PATCH /api/admin/ads/campaigns/[id]] lookup failed:', campaignError.message)
      return privateJson({ error: 'Campaign review is temporarily unavailable' }, 503)
    }
    if (!rawCampaign) return privateJson({ error: 'Campaign not found' }, 404)
    const campaign = rawCampaign as unknown as AdCampaignRow

    if (parsed.value.action === 'approve' || parsed.value.action === 'resume') {
      const readiness = validateAdCampaignForPublication(campaign)
      if (!readiness.ok) return privateJson({ error: readiness.error }, 409)
      if (readiness.value.listingId) {
        const listing = await verifyAdListingOwnership(admin, readiness.value.listingId, campaign.owner_type, campaign.owner_id)
        if (!listing.ok) {
          return privateJson({ error: listing.reason === 'lookup_failed'
            ? 'Campaign listing ownership is temporarily unavailable'
            : 'Campaign listing must still be active and owned by this campaign account' }, listing.reason === 'lookup_failed' ? 503 : 409)
        }
      }
      if (readiness.value.mediaStoragePath) {
        const media = await validateAdCampaignMediaUpload(
          admin,
          readiness.value.mediaStoragePath,
          campaign.created_by,
          readiness.value.mediaType,
        )
        if (!media.ok) {
          return privateJson({ error: media.kind === 'lookup_failed'
            ? 'Campaign media verification is temporarily unavailable'
            : media.message }, media.kind === 'lookup_failed' ? 503 : 409)
        }
      }
    }

    let spendTodayCents = 0
    if (parsed.value.action === 'resume') {
      const { data: metrics, error: metricsError } = await admin
        .from('ad_campaign_daily_metrics')
        .select('spend_cents')
        .eq('campaign_id', campaign.id)
        .eq('metric_day', dublinDate())
        .maybeSingle()
      if (metricsError) {
        console.error('[PATCH /api/admin/ads/campaigns/[id]] daily metrics lookup failed:', metricsError.message)
        return privateJson({ error: 'Campaign daily spend is temporarily unavailable' }, 503)
      }
      spendTodayCents = Number(metrics?.spend_cents ?? 0)
    }

    const update = buildAdminCampaignUpdate(parsed.value, campaign, auth.user.id, new Date(), spendTodayCents)
    if (!update.ok) return privateJson({ error: update.error }, 400)

    const { data, error } = await admin
      .from('ad_campaigns')
      .update(update.value)
      .eq('id', campaign.id)
      .eq('status', campaign.status)
      .eq('updated_at', campaign.updated_at)
      .select(CAMPAIGN_FIELDS)
      .maybeSingle()
    if (error) {
      console.error('[PATCH /api/admin/ads/campaigns/[id]] update failed:', error.message)
      return privateJson({ error: 'Campaign moderation could not be saved' }, 503)
    }
    if (!data) return privateJson({ error: 'Campaign changed while this action was being processed; refresh and retry' }, 409)
    return privateJson({ campaign: data })
  } catch (error) {
    console.error('[PATCH /api/admin/ads/campaigns/[id]] unexpected:', error)
    return privateJson({ error: 'Campaign moderation could not be saved' }, 503)
  }
}
