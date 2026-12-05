export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { buildAdminFreePlacementAction } from '@/lib/ads/admin-placements'
import { validateAdCampaignForPublication, type AdCampaignRow } from '@/lib/ads/campaigns'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { isUuid } from '@/lib/ads/policy'
import { verifyAdListingOwnership } from '@/lib/ads/ownership'
import { validateAdCampaignMediaUpload } from '@/lib/ads/media-server'
import { createAdminClient } from '@/lib/supabase/admin'

const PLACEMENT_FIELDS = [
  'id, created_by, owner_type, owner_id, billing_mode, campaign_name, objective, cta_action, headline, description',
  'media_url, ad_media_storage_path, media_type, destination_url, listing_id, targeting, start_at, end_at',
  'daily_budget_cents, lifetime_budget_cents, cost_per_click_cents, funded_balance_cents',
  'total_funded_cents, spent_cents, status, pause_reason, approved_by, approved_at, rejection_reason, created_at, updated_at',
].join(', ')

export async function PATCH(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)
  if (!isUuid(params.id)) return privateJson({ error: 'Invalid placement id' }, 400)

  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)

  try {
    const admin = createAdminClient()
    const { data: rawCampaign, error: lookupError } = await admin
      .from('ad_campaigns')
      .select(PLACEMENT_FIELDS)
      .eq('id', params.id)
      .eq('billing_mode', 'admin_free')
      .maybeSingle()
    if (lookupError) {
      console.error('[PATCH /api/admin/ads/placements/[id]] lookup failed:', lookupError.message)
      return privateJson({ error: 'Admin placement is temporarily unavailable' }, 503)
    }
    if (!rawCampaign) return privateJson({ error: 'Admin placement not found' }, 404)
    const campaign = rawCampaign as unknown as AdCampaignRow

    if (parsed.value.action === 'approve' || parsed.value.action === 'resume') {
      const readiness = validateAdCampaignForPublication(campaign, { allowZeroBudget: true })
      if (!readiness.ok) return privateJson({ error: readiness.error }, 409)
      if (readiness.value.listingId) {
        const listing = await verifyAdListingOwnership(admin, readiness.value.listingId, campaign.owner_type, campaign.owner_id)
        if (!listing.ok) {
          return privateJson({ error: listing.reason === 'lookup_failed'
            ? 'Placement listing ownership is temporarily unavailable'
            : 'Placement listing must still be active and owned by this account' }, listing.reason === 'lookup_failed' ? 503 : 409)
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
            ? 'Placement media verification is temporarily unavailable'
            : media.message }, media.kind === 'lookup_failed' ? 503 : 409)
        }
      }
    }

    const update = buildAdminFreePlacementAction(parsed.value, campaign, auth.user.id, new Date())
    if (!update.ok) return privateJson({ error: update.error }, 400)
    const { data, error } = await admin
      .from('ad_campaigns')
      .update(update.value)
      .eq('id', campaign.id)
      .eq('billing_mode', 'admin_free')
      .eq('status', campaign.status)
      .eq('updated_at', campaign.updated_at)
      .select(PLACEMENT_FIELDS)
      .maybeSingle()
    if (error) {
      console.error('[PATCH /api/admin/ads/placements/[id]] update failed:', error.message)
      return privateJson({ error: 'Admin placement could not be updated' }, 503)
    }
    if (!data) return privateJson({ error: 'Placement changed while this action was processed; refresh and retry' }, 409)
    return privateJson({ campaign: data })
  } catch (error) {
    console.error('[PATCH /api/admin/ads/placements/[id]] unexpected:', error)
    return privateJson({ error: 'Admin placement could not be updated' }, 503)
  }
}
