export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { isFreeTrustAdminEmail } from '@/lib/admin/emails'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canManageCampaignOwner } from '@/lib/ads/access'
import { canManageAdminFreePersonalCampaign } from '@/lib/ads/admin-placements'
import {
  campaignDraftToUpdate,
  validateAdCampaignUpdateBody,
} from '@/lib/ads/api-contracts'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { isUuid } from '@/lib/ads/policy'
import { verifyAdListingOwnership } from '@/lib/ads/ownership'
import type { AdCampaignRow } from '@/lib/ads/campaigns'
import {
  createAdCampaignMediaPreviewUrl,
  createAdCampaignMediaPreviewUrlOrNull,
  deleteAdCampaignMediaIfUnreferenced,
  validateAdCampaignMediaUpload,
} from '@/lib/ads/media-server'

type CampaignRouteRow = Omit<AdCampaignRow, 'approved_by'>

const CAMPAIGN_FIELDS = [
  'id, created_by, owner_type, owner_id, billing_mode, livemode, campaign_name, objective, cta_action, headline, description',
  'media_url, ad_media_storage_path, media_type, destination_url, listing_id, targeting, start_at, end_at',
  'daily_budget_cents, lifetime_budget_cents, cost_per_click_cents, funded_balance_cents',
  'total_funded_cents, spent_cents, status, pause_reason, approved_at, rejection_reason, created_at, updated_at',
].join(', ')

async function getCampaign(id: string, includeAdminFree = false) {
  const admin = createAdminClient()
  let query = admin
    .from('ad_campaigns')
    .select(CAMPAIGN_FIELDS)
    .eq('id', id)
  query = includeAdminFree
    ? query.in('billing_mode', ['prepaid', 'admin_free'])
    : query.eq('billing_mode', 'prepaid')
  const { data, error } = await query.maybeSingle()
  // The generated Supabase Database type has not been refreshed for the new
  // monetisation tables. Keep this cast at the query boundary after checking
  // the database error, and type only the columns selected by this route.
  return { admin, data: data as unknown as CampaignRouteRow | null, error }
}

async function authorizeCampaign(request: NextRequest, id: string) {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return { response: privateJson({ error: 'Unauthorized' }, 401) } as const

  const isFreeTrustAdmin = isFreeTrustAdminEmail(user.email)
  const { admin, data: campaign, error } = await getCampaign(id, isFreeTrustAdmin)
  if (error) {
    console.error('[api/ads/campaigns/[id]] lookup failed:', error.message)
    return { response: privateJson({ error: 'Campaign is temporarily unavailable' }, 503) } as const
  }
  if (!campaign) return { response: privateJson({ error: 'Campaign not found' }, 404) } as const
  if (campaign.billing_mode === 'admin_free'
    && !canManageAdminFreePersonalCampaign(user.email, user.id, campaign)) {
    return { response: privateJson({ error: 'Campaign not found' }, 404) } as const
  }
  if (!(await canManageCampaignOwner(admin, user.id, campaign.owner_type, campaign.owner_id))) {
    return { response: privateJson({ error: 'Forbidden' }, 403) } as const
  }
  return { admin, campaign, user } as const
}

export async function GET(_request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  if (!isUuid(params.id)) return privateJson({ error: 'Invalid campaign id' }, 400)
  try {
    const auth = await authorizeCampaign(_request, params.id)
    if ('response' in auth) return auth.response
    return privateJson({
      campaign: {
        ...auth.campaign,
        ad_media_preview_url: await createAdCampaignMediaPreviewUrlOrNull(
          auth.admin,
          auth.campaign.ad_media_storage_path ?? null,
          auth.campaign.created_by,
        ),
      },
    })
  } catch (error) {
    console.error('[GET /api/ads/campaigns/[id]] unexpected:', error)
    return privateJson({ error: 'Campaign is temporarily unavailable' }, 503)
  }
}

export async function PATCH(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  if (!isUuid(params.id)) return privateJson({ error: 'Invalid campaign id' }, 400)
  try {
    const auth = await authorizeCampaign(request, params.id)
    if ('response' in auth) return auth.response
    const { admin, campaign } = auth

    const parsed = await readJsonObject(request)
    if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
    const requestedMediaUrl = parsed.value.mediaUrl ?? parsed.value.media_url
    if (typeof requestedMediaUrl === 'string' && requestedMediaUrl.trim()) {
      return privateJson({ error: 'Hosted creative URLs can’t be added to campaigns. Upload a media file instead.' }, 400)
    }

    if (parsed.value.action === 'pause') {
      if (Object.keys(parsed.value).length !== 1) {
        return privateJson({ error: 'Owner pause accepts only the action field' }, 400)
      }
      if (campaign.status !== 'active') {
        return privateJson({ error: 'Only an active campaign can be paused by its owner' }, 409)
      }
      const { data: rawUpdated, error } = await admin
        .from('ad_campaigns')
        .update({ status: 'paused', pause_reason: 'owner_paused', updated_at: new Date().toISOString() })
        .eq('id', campaign.id)
        .eq('status', 'active')
        .eq('updated_at', campaign.updated_at)
        .select(CAMPAIGN_FIELDS)
        .maybeSingle()
      if (error) {
        console.error('[PATCH /api/ads/campaigns/[id]] owner pause failed:', error.message)
        return privateJson({ error: 'Campaign could not be paused' }, 503)
      }
      const updated = rawUpdated as unknown as CampaignRouteRow | null
      if (!updated) return privateJson({ error: 'Campaign changed while this request was being processed; refresh and retry' }, 409)
      return privateJson({ campaign: updated })
    }

    if (!['draft', 'pending_approval', 'active', 'paused'].includes(campaign.status)) {
      return privateJson({ error: 'This campaign can no longer be edited' }, 409)
    }
    const validation = validateAdCampaignUpdateBody(parsed.value, campaign, {
      allowZeroBudget: campaign.billing_mode === 'admin_free',
    })
    if (!validation.ok) return privateJson({ error: validation.error }, 400)

    const { count, error: fundingError } = await admin
      .from('ad_campaign_funding')
      .select('id', { count: 'exact', head: true })
      .eq('campaign_id', campaign.id)
      .eq('status', 'pending')
    if (fundingError) {
      console.error('[PATCH /api/ads/campaigns/[id]] funding lookup failed:', fundingError.message)
      return privateJson({ error: 'Campaign funding state is temporarily unavailable' }, 503)
    }
    if ((count ?? 0) > 0) {
      return privateJson({ error: 'Wait for the current funding Checkout to finish before editing this campaign' }, 409)
    }

    const draft = validation.value.draft
    const currentMediaPath = campaign.ad_media_storage_path ?? null
    const mediaPathChanged = draft.mediaStoragePath !== currentMediaPath
    if (mediaPathChanged && draft.mediaStoragePath && auth.user.id !== campaign.created_by) {
      return privateJson({ error: 'Only the campaign creator can replace its media file' }, 403)
    }
    // Existing media belongs to the campaign creator, even when another
    // authorized business/organisation manager edits non-media fields.
    const mediaUploaderId = mediaPathChanged ? auth.user.id : campaign.created_by
    const mediaValidation = await validateAdCampaignMediaUpload(
      admin,
      draft.mediaStoragePath,
      mediaUploaderId,
      draft.mediaType,
    )
    if (!mediaValidation.ok) {
      if (mediaValidation.kind === 'lookup_failed') {
        console.error('[PATCH /api/ads/campaigns/[id]] media verification failed:', mediaValidation.message)
        return privateJson({ error: 'Campaign media could not be verified; please retry' }, 503)
      }
      return privateJson({ error: mediaValidation.message }, 400)
    }
    if (draft.listingId) {
      const listing = await verifyAdListingOwnership(admin, draft.listingId, campaign.owner_type, campaign.owner_id)
      if (!listing.ok) {
        if (listing.reason === 'lookup_failed') return privateJson({ error: 'Listing ownership is temporarily unavailable' }, 503)
        if (listing.reason === 'not_owned') return privateJson({ error: 'You cannot advertise a listing owned by another account' }, 403)
        return privateJson({ error: 'The advertised listing is not available' }, 400)
      }
    }

    // Complete all fallible Storage work before the database mutation so a
    // signing error cannot make a committed edit look unsuccessful.
    const mediaPreviewUrl = await createAdCampaignMediaPreviewUrl(
      admin,
      draft.mediaStoragePath,
      campaign.created_by,
    )

    const { data: rawUpdated, error } = await admin
      .from('ad_campaigns')
      .update(campaignDraftToUpdate(draft, campaign.status))
      .eq('id', campaign.id)
      .eq('status', campaign.status)
      .eq('updated_at', campaign.updated_at)
      .select(CAMPAIGN_FIELDS)
      .maybeSingle()

    if (error) {
      console.error('[PATCH /api/ads/campaigns/[id]] update failed:', error.message)
      return privateJson({ error: 'Campaign could not be updated' }, 503)
    }
    const updated = rawUpdated as unknown as CampaignRouteRow | null
    if (!updated) return privateJson({ error: 'Campaign changed while this request was being processed; refresh and retry' }, 409)
    const oldStoragePath = campaign.ad_media_storage_path ?? null
    if (oldStoragePath && oldStoragePath !== updated.ad_media_storage_path) {
      const cleanup = await deleteAdCampaignMediaIfUnreferenced(admin, oldStoragePath, campaign.created_by)
      if (cleanup.error) console.warn('[PATCH /api/ads/campaigns/[id]] old media cleanup deferred:', cleanup.error)
    }
    return privateJson({
      campaign: {
        ...updated,
        ad_media_preview_url: mediaPreviewUrl,
      },
    })
  } catch (error) {
    console.error('[PATCH /api/ads/campaigns/[id]] unexpected:', error)
    return privateJson({ error: 'Campaign could not be updated' }, 503)
  }
}
