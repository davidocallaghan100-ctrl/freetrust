export const dynamic = 'force-dynamic'
export const revalidate = 0

import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { adTargetingMatches, isAdCtaAction } from '@/lib/ads/policy'
import { isSafeAdMediaUrl, resolveAdDestination, validateAdDeliveryBody } from '@/lib/ads/api-contracts'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { createAdCampaignMediaPreviewUrl } from '@/lib/ads/media-server'
import { adMediaKindFromStoragePath } from '@/lib/ads/media'

type CampaignCandidate = {
  id: string
  created_by: string
  billing_mode: 'prepaid' | 'admin_free'
  campaign_name: string
  objective: string
  cta_action: string | null
  headline: string
  description: string
  media_url: string | null
  ad_media_storage_path: string | null
  media_type: string | null
  targeting: Record<string, unknown> | null
  listing_id: string | null
  destination_url: string | null
}

export async function POST(request: NextRequest) {
  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
  const validation = validateAdDeliveryBody(parsed.value)
  if (!validation.ok) return privateJson({ error: validation.error }, 400)

  try {
    // Public feed delivery is intentional. This route stores only a random
    // per-placement token and never records viewer or request identity.
    const admin = createAdminClient()
    const { error: resumeError } = await admin.rpc('resume_eligible_ad_campaigns')
    if (resumeError) {
      console.error('[POST /api/ads/deliveries] resume check failed:', resumeError.message)
      return privateJson({ error: 'Ad delivery is temporarily unavailable' }, 503)
    }

    const { data: settings, error: settingsError } = await admin
      .from('monetization_ad_settings')
      .select('organic_posts_between_ads')
      .eq('singleton_id', 1)
      .maybeSingle()
    const cadence = Number(settings?.organic_posts_between_ads)
    if (settingsError || ![4, 5, 10].includes(cadence)) {
      console.error('[POST /api/ads/deliveries] ad cadence unavailable:', settingsError?.message ?? 'invalid cadence')
      return privateJson({ error: 'Ad delivery is temporarily unavailable' }, 503)
    }

    const now = new Date().toISOString()
    const { data: candidates, error: campaignError } = await admin
      .from('ad_campaigns')
      .select('id, created_by, billing_mode, campaign_name, objective, cta_action, headline, description, media_url, ad_media_storage_path, media_type, targeting, listing_id, destination_url')
      .eq('status', 'active')
      .not('approved_at', 'is', null)
      .lte('start_at', now)
      .or(`end_at.is.null,end_at.gt.${now}`)
      .or('billing_mode.eq.admin_free,funded_balance_cents.gt.0')
      .or('billing_mode.eq.admin_free,cost_per_click_cents.not.is.null')
      .order('created_at', { ascending: true })
      .limit(100)
    if (campaignError) {
      console.error('[POST /api/ads/deliveries] campaign lookup failed:', campaignError.message)
      return privateJson({ error: 'Ad delivery is temporarily unavailable' }, 503)
    }

    const candidateRows = (candidates ?? []) as CampaignCandidate[]
    const listingIds = Array.from(new Set(candidateRows
      .map(campaign => campaign.listing_id)
      .filter((id): id is string => typeof id === 'string')))
    const availableListings = new Map<string, string>()
    if (listingIds.length > 0) {
      const { data: listings, error: listingError } = await admin
        .from('listings')
        .select('id, status, product_type')
        .in('id', listingIds)
      if (listingError) {
        console.error('[POST /api/ads/deliveries] listing availability lookup failed:', listingError.message)
        return privateJson({ error: 'Ad delivery is temporarily unavailable' }, 503)
      }
      for (const listing of listings ?? []) {
        if (
          listing.status === 'active'
          && ['service', 'physical', 'digital', 'product'].includes(String(listing.product_type))
        ) availableListings.set(listing.id, String(listing.product_type))
      }
    }

    const targeted = candidateRows.filter(campaign => (
      (!campaign.listing_id || availableListings.has(campaign.listing_id))
      && resolveAdDestination({
        destination_url: campaign.destination_url,
        listing_id: campaign.listing_id,
      }, campaign.listing_id
        ? {
            id: campaign.listing_id,
            status: 'active',
            product_type: availableListings.get(campaign.listing_id) ?? '',
          }
        : null).ok
      && adTargetingMatches(
        campaign.targeting as { category?: string } | null,
        { category: validation.value.category },
      )
    ))
    // Drop malformed private-media metadata before choosing a slot. Selection
    // itself is serialized in the database so concurrent inline and rail
    // requests share one least-recently-delivered rotation.
    const eligibleCandidates = targeted.filter(campaign => {
      if (!campaign.ad_media_storage_path) return true
      const pathKind = adMediaKindFromStoragePath(campaign.ad_media_storage_path)
      return pathKind !== null && campaign.media_type === pathKind
    })

    if (eligibleCandidates.length === 0) {
      return privateJson({ delivery: null, organicPostsBetweenAds: cadence })
    }

    const { data: fairDelivery, error: deliveryError } = await admin.rpc('create_fair_ad_delivery', {
      p_campaign_ids: eligibleCandidates.map(campaign => campaign.id),
      p_slot_key: randomUUID(),
    })
    if (deliveryError) {
      console.error('[POST /api/ads/deliveries] fair delivery creation failed:', deliveryError.message)
      return privateJson({ error: 'Ad delivery is temporarily unavailable' }, 503)
    }
    if (fairDelivery === null) {
      return privateJson({ delivery: null, organicPostsBetweenAds: cadence })
    }

    const result = fairDelivery && typeof fairDelivery === 'object' && !Array.isArray(fairDelivery)
      ? fairDelivery as Record<string, unknown>
      : null
    const campaignId = result?.campaign_id
    const deliveryToken = result?.delivery_token
    const campaign = typeof campaignId === 'string'
      ? eligibleCandidates.find(candidate => candidate.id === campaignId)
      : undefined
    if (!campaign || typeof deliveryToken !== 'string') {
      console.error('[POST /api/ads/deliveries] fair delivery response was invalid')
      return privateJson({ error: 'Ad delivery is temporarily unavailable' }, 503)
    }

    let mediaUrl: string | null = null
    let mediaType: 'image' | 'video' | null = null
    if (campaign.ad_media_storage_path) {
      const pathKind = adMediaKindFromStoragePath(campaign.ad_media_storage_path)
      if (pathKind && campaign.media_type === pathKind) {
        try {
          mediaUrl = await createAdCampaignMediaPreviewUrl(admin, campaign.ad_media_storage_path, campaign.created_by)
          mediaType = pathKind
        } catch (error) {
          // Keep the text creative usable if short-lived media signing fails.
          console.warn('[POST /api/ads/deliveries] private media signing failed:', error instanceof Error ? error.message : 'unknown')
        }
      }
    } else if (isSafeAdMediaUrl(campaign.media_url) && (campaign.media_type === 'image' || campaign.media_type === 'video')) {
      mediaUrl = campaign.media_url
      mediaType = campaign.media_type
    }

    return privateJson({
      delivery: {
        campaignId: campaign.id,
        campaignName: campaign.campaign_name,
        objective: campaign.objective,
        ctaAction: isAdCtaAction(campaign.cta_action) ? campaign.cta_action : 'learn_more',
        headline: campaign.headline,
        description: campaign.description,
        mediaUrl,
        mediaType,
        deliveryToken,
        impressionEndpoint: '/api/ads/impressions',
        clickEndpoint: '/api/ads/clicks',
      },
      organicPostsBetweenAds: cadence,
    })
  } catch (error) {
    console.error('[POST /api/ads/deliveries] unexpected:', error)
    return privateJson({ error: 'Ad delivery is temporarily unavailable' }, 503)
  }
}
