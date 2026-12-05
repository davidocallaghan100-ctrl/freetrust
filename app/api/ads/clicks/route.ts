export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canManageCampaignOwner, isMissingOptionalAdSession } from '@/lib/ads/access'
import { canManageAdminFreePersonalCampaign } from '@/lib/ads/admin-placements'
import { resolveAdDestination, validateAdDeliveryTokenBody } from '@/lib/ads/api-contracts'
import { privateJson, readJsonObject } from '@/lib/ads/http'

const CLICK_REASONS = new Set([
  'invalid_delivery',
  'impression_required',
  'campaign_inactive',
  'campaign_price_unset',
  'duplicate_click',
  'funds_exhausted',
  'lifetime_budget_exhausted',
  'daily_budget_exhausted',
])

export async function POST(request: NextRequest) {
  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
  const validation = validateAdDeliveryTokenBody(parsed.value)
  if (!validation.ok) return privateJson({ error: validation.error }, 400)
  const deliveryToken = validation.value

  try {
    // Anonymous clicks are part of the approved public-feed contract. When a
    // session is present, use it only to block campaign creators/managers;
    // never persist or log this viewer identity.
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError && !isMissingOptionalAdSession(authError)) {
      console.error('[POST /api/ads/clicks] optional actor validation failed:', authError.message)
      return privateJson({ error: 'Click authorization is temporarily unavailable' }, 503)
    }
    const userId = user?.id ?? null

    const admin = createAdminClient()
    const { data: delivery, error: deliveryError } = await admin
      .from('ad_deliveries')
      .select('campaign_id')
      .eq('delivery_token', deliveryToken)
      .maybeSingle()
    if (deliveryError) {
      console.error('[POST /api/ads/clicks] delivery lookup failed:', deliveryError.message)
      return privateJson({ error: 'Click processing is temporarily unavailable' }, 503)
    }
    if (!delivery) return privateJson({ error: 'Ad delivery not found' }, 404)

    const { data: campaign, error: campaignError } = await admin
      .from('ad_campaigns')
      .select('id, created_by, billing_mode, status, approved_at, owner_type, owner_id, destination_url, listing_id, start_at, end_at')
      .eq('id', delivery.campaign_id)
      .maybeSingle()
    if (campaignError) {
      console.error('[POST /api/ads/clicks] campaign lookup failed:', campaignError.message)
      return privateJson({ error: 'Click processing is temporarily unavailable' }, 503)
    }
    if (!campaign) return privateJson({ error: 'Ad campaign not found' }, 404)

    let listing: { id: string; status: string; product_type: string } | null = null
    if (campaign.listing_id) {
      const { data, error } = await admin
        .from('listings')
        .select('id, status, product_type')
        .eq('id', campaign.listing_id)
        .maybeSingle()
      if (error) {
        console.error('[POST /api/ads/clicks] destination listing lookup failed:', error.message)
        return privateJson({ error: 'Click destination is temporarily unavailable' }, 503)
      }
      listing = data
    }

    const destination = resolveAdDestination(campaign, listing)
    if (!destination.ok) return privateJson({ error: destination.error }, 409)

    const isCampaignOwnerOrManager = userId
      ? campaign.created_by === userId
        || await canManageCampaignOwner(admin, userId, campaign.owner_type, campaign.owner_id)
      : false
    if (isCampaignOwnerOrManager) {
      const canPreviewAdminFreeCampaign = user !== null
        && campaign.billing_mode === 'admin_free'
        && canManageAdminFreePersonalCampaign(user.email, user.id, campaign)
      if (!canPreviewAdminFreeCampaign) {
        return privateJson({ error: 'Campaign owners and managers cannot bill clicks on their own campaign' }, 403)
      }
      const previewStart = Date.parse(campaign.start_at)
      const previewEnd = campaign.end_at === null ? null : Date.parse(campaign.end_at)
      if (campaign.status !== 'active' || !campaign.approved_at
        || !Number.isFinite(previewStart) || previewStart > Date.now()
        || (previewEnd !== null && (!Number.isFinite(previewEnd) || previewEnd <= Date.now()))) {
        return privateJson({ error: 'This admin placement is not currently available' }, 409)
      }
      const { data: impression, error: impressionError } = await admin
        .from('ad_impressions')
        .select('id')
        .eq('delivery_token', deliveryToken)
        .maybeSingle()
      if (impressionError) {
        console.error('[POST /api/ads/clicks] admin preview impression lookup failed:', impressionError.message)
        return privateJson({ error: 'Click processing is temporarily unavailable' }, 503)
      }
      if (!impression) return privateJson({ error: 'An accepted impression is required before opening this preview' }, 409)
      // David can test the destination for his own admin-free campaign without
      // creating a synthetic click or changing any campaign metrics.
      return privateJson({ accepted: true, preview: true, chargedCents: 0, destinationUrl: destination.value })
    }

    // A retry after the first click may arrive after that click exhausted the
    // balance and paused the campaign. Return the already-charged destination
    // without attempting another charge or requiring the campaign to remain active.
    const { data: existingClick, error: existingError } = await admin
      .from('ad_clicks')
      .select('campaign_id, billable_cents')
      .eq('delivery_token', deliveryToken)
      .maybeSingle()
    if (existingError) {
      console.error('[POST /api/ads/clicks] existing click lookup failed:', existingError.message)
      return privateJson({ error: 'Click processing is temporarily unavailable' }, 503)
    }
    if (existingClick && existingClick.campaign_id === campaign.id) {
      return privateJson({
        accepted: true,
        duplicate: true,
        destinationUrl: destination.value,
        chargedCents: Number(existingClick.billable_cents),
      })
    }

    if (campaign.status !== 'active' || !campaign.approved_at) {
      return privateJson({ error: 'This campaign is no longer available' }, 409)
    }
    const { data: clickResult, error: clickError } = await admin.rpc('record_ad_click', {
      p_delivery_token: deliveryToken,
    })
    if (clickError) {
      console.error('[POST /api/ads/clicks] click charge failed:', clickError.message)
      return privateJson({ error: 'Click processing is temporarily unavailable' }, 503)
    }

    const result = clickResult && typeof clickResult === 'object'
      ? clickResult as Record<string, unknown>
      : {}
    if (result.accepted === true) {
      return privateJson({
        accepted: true,
        destinationUrl: destination.value,
        chargedCents: Number(result.charged_cents),
        remainingCents: Number(result.remaining_cents),
      })
    }

    if (result.reason === 'duplicate_click') {
      const { data: existingClick, error: existingError } = await admin
        .from('ad_clicks')
        .select('campaign_id, billable_cents')
        .eq('delivery_token', deliveryToken)
        .maybeSingle()
      if (existingError) {
        console.error('[POST /api/ads/clicks] duplicate click lookup failed:', existingError.message)
        return privateJson({ error: 'Click processing is temporarily unavailable' }, 503)
      }
      if (existingClick && existingClick.campaign_id === campaign.id) {
        return privateJson({
          accepted: true,
          duplicate: true,
          destinationUrl: destination.value,
          chargedCents: Number(existingClick.billable_cents),
        })
      }
    }

    const reason = typeof result.reason === 'string' && CLICK_REASONS.has(result.reason)
      ? result.reason
      : 'click_not_accepted'
    return privateJson({ accepted: false, reason }, 409)
  } catch (error) {
    console.error('[POST /api/ads/clicks] unexpected:', error)
    return privateJson({ error: 'Click processing is temporarily unavailable' }, 503)
  }
}
