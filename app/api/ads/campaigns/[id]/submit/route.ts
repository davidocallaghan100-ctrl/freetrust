export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { isFreeTrustAdminEmail } from '@/lib/admin/emails'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canManageCampaignOwner } from '@/lib/ads/access'
import { canManageAdminFreePersonalCampaign } from '@/lib/ads/admin-placements'
import {
  AD_CAMPAIGN_SELECT,
  isAdOwnerType,
  listingBelongsToCampaignOwner,
  validateAdCampaignForPublication,
  type AdCampaignRow,
} from '@/lib/ads/campaigns'
import { isUuid } from '@/lib/ads/policy'
import { validateAdCampaignMediaUpload } from '@/lib/ads/media-server'

export async function POST(_request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  if (!isUuid(params.id)) return NextResponse.json({ error: 'Invalid campaign id' }, { status: 400 })

  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const isFreeTrustAdmin = isFreeTrustAdminEmail(user.email)
    const admin = createAdminClient()
    let campaignQuery = admin
      .from('ad_campaigns')
      .select(AD_CAMPAIGN_SELECT)
      .eq('id', params.id)
    campaignQuery = isFreeTrustAdmin
      ? campaignQuery.in('billing_mode', ['prepaid', 'admin_free'])
      : campaignQuery.eq('billing_mode', 'prepaid')
    const { data: rawCampaign, error: readError } = await campaignQuery.maybeSingle()
    if (readError) throw readError
    if (!rawCampaign) return NextResponse.json({ error: 'Campaign not found' }, { status: 404 })

    const campaign = rawCampaign as unknown as AdCampaignRow
    if (!isAdOwnerType(campaign.owner_type) || !(await canManageCampaignOwner(admin, user.id, campaign.owner_type, campaign.owner_id))) {
      return NextResponse.json({ error: 'You are not authorised to manage this campaign' }, { status: 403 })
    }
    if (campaign.billing_mode === 'admin_free'
      && !canManageAdminFreePersonalCampaign(user.email, user.id, campaign)) {
      return NextResponse.json({ error: 'Campaign not found' }, { status: 404 })
    }
    if (campaign.billing_mode !== 'prepaid' && campaign.billing_mode !== 'admin_free') {
      return NextResponse.json({ error: 'Campaign billing mode is unavailable' }, { status: 409 })
    }
    if (!['draft', 'rejected'].includes(campaign.status)) {
      return NextResponse.json({ error: 'Only draft or rejected campaigns can be submitted for approval' }, { status: 409 })
    }

    const validation = validateAdCampaignForPublication(campaign, {
      allowZeroBudget: campaign.billing_mode === 'admin_free',
    })
    if (!validation.ok) return NextResponse.json({ error: validation.error }, { status: 400 })
    if (validation.value.mediaStoragePath) {
      const media = await validateAdCampaignMediaUpload(
        admin,
        validation.value.mediaStoragePath,
        campaign.created_by,
        validation.value.mediaType,
      )
      if (!media.ok) {
        if (media.kind === 'lookup_failed') {
          console.error('[ads/campaigns/:id/submit] media verification failed:', media.message)
          return NextResponse.json({ error: 'Campaign media could not be verified; retry before submission' }, { status: 503 })
        }
        return NextResponse.json({ error: media.message }, { status: 409 })
      }
    }
    if (validation.value.listingId) {
      const { data: listing, error: listingError } = await admin
        .from('listings')
        .select('id, seller_id, business_id, organisation_id, status')
        .eq('id', validation.value.listingId)
        .maybeSingle()
      if (listingError) throw listingError
      if (!listingBelongsToCampaignOwner(listing, campaign.owner_type, campaign.owner_id)) {
        return NextResponse.json({ error: 'The campaign listing is no longer active or owned by this account' }, { status: 409 })
      }
    }

    const { data: updated, error: updateError } = await admin
      .from('ad_campaigns')
      .update({
        status: 'pending_approval',
        rejection_reason: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', campaign.id)
      .eq('status', campaign.status)
      .select(AD_CAMPAIGN_SELECT)
      .maybeSingle()
    if (updateError) throw updateError
    if (!updated) return NextResponse.json({ error: 'Campaign changed while submitting; reload and retry' }, { status: 409 })

    return NextResponse.json({ campaign: updated }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    console.error('[ads/campaigns/:id/submit] request failed:', error instanceof Error ? error.name : 'unknown')
    return NextResponse.json({ error: 'Campaign could not be submitted right now' }, { status: 503 })
  }
}
