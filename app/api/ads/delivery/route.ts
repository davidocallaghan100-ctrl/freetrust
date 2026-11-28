export const dynamic = 'force-dynamic'
export const revalidate = 0

import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { adTargetingMatches, isUuid } from '@/lib/ads/policy'
import { AD_CAMPAIGN_SELECT, type AdCampaignRow } from '@/lib/ads/campaigns'
import { createAdCampaignMediaPreviewUrl } from '@/lib/ads/media-server'
import { adMediaKindFromStoragePath } from '@/lib/ads/media'
import { isSafeAdMediaUrl } from '@/lib/ads/api-contracts'

type DeliveryBody = { category?: unknown }

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null) as DeliveryBody | null
  if (body && body.category != null && (typeof body.category !== 'string' || body.category.length > 80)) {
    return NextResponse.json({ error: 'Invalid ad category' }, { status: 400 })
  }
  const category = typeof body?.category === 'string' ? body.category.trim() : null
  const admin = createAdminClient()

  try {
    // This RPC also resumes approved campaigns whose schedule or funds were
    // previously blocking delivery. It stores no viewer or request identity.
    const { error: resumeError } = await admin.rpc('resume_eligible_ad_campaigns')
    if (resumeError) throw resumeError

    const now = new Date().toISOString()
    const { data, error } = await admin
      .from('ad_campaigns')
      .select(AD_CAMPAIGN_SELECT)
      .eq('status', 'active')
      .not('approved_at', 'is', null)
      .lte('start_at', now)
      .or(`end_at.is.null,end_at.gt.${now}`)
      .gt('funded_balance_cents', 0)
      .gt('cost_per_click_cents', 0)
      .order('created_at', { ascending: true })
      .limit(50)
    if (error) throw error

    // The generated Supabase Database type has not been refreshed for the new
    // monetisation tables; cast the successful query result at this boundary.
    const candidates = (data ?? []) as unknown as AdCampaignRow[]
    // Shuffle the bounded, eligible set so older campaigns do not receive all
    // deliveries. No per-viewer frequency key is created or stored.
    for (let index = candidates.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(Math.random() * (index + 1))
      ;[candidates[index], candidates[swapIndex]] = [candidates[swapIndex], candidates[index]]
    }

    for (const campaign of candidates) {
      if (!isUuid(campaign.id) || !adTargetingMatches(campaign.targeting, { category })) continue
      let mediaUrl: string | null = null
      let mediaType: 'image' | 'video' | null = null
      if (campaign.ad_media_storage_path) {
        const pathKind = adMediaKindFromStoragePath(campaign.ad_media_storage_path)
        if (!pathKind || campaign.media_type !== pathKind) continue
        try {
          mediaUrl = await createAdCampaignMediaPreviewUrl(admin, campaign.ad_media_storage_path, campaign.created_by)
          mediaType = pathKind
        } catch (error) {
          console.warn('[ads/delivery] private media signing failed:', error instanceof Error ? error.message : 'unknown')
          continue
        }
      } else if (isSafeAdMediaUrl(campaign.media_url) && (campaign.media_type === 'image' || campaign.media_type === 'video')) {
        mediaUrl = campaign.media_url
        mediaType = campaign.media_type
      }
      const { data: deliveryToken, error: deliveryError } = await admin.rpc('create_ad_delivery', {
        p_campaign_id: campaign.id,
        p_slot_key: randomUUID(),
      })
      if (deliveryError) throw deliveryError
      if (typeof deliveryToken !== 'string' || !isUuid(deliveryToken)) continue

      const { data: impressionRecorded, error: impressionError } = await admin.rpc('record_ad_impression', {
        p_delivery_token: deliveryToken,
      })
      if (impressionError) throw impressionError
      if (impressionRecorded !== true) {
        const { data: existingImpression, error: lookupError } = await admin
          .from('ad_impressions')
          .select('id')
          .eq('delivery_token', deliveryToken)
          .maybeSingle()
        if (lookupError) throw lookupError
        if (!existingImpression) continue
      }

      return NextResponse.json({
        ad: {
          id: campaign.id,
          ownerType: campaign.owner_type,
          ownerId: campaign.owner_id,
          campaignName: campaign.campaign_name,
          headline: campaign.headline,
          description: campaign.description,
          mediaUrl,
          mediaType,
          destinationUrl: campaign.destination_url,
          listingId: campaign.listing_id,
          deliveryToken,
          sponsored: true,
        },
      }, { headers: { 'Cache-Control': 'private, no-store' } })
    }

    return NextResponse.json({ ad: null }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    console.error('[ads/delivery] request failed:', error instanceof Error ? error.name : 'unknown')
    return NextResponse.json({ error: 'Sponsored content is temporarily unavailable' }, { status: 503 })
  }
}
