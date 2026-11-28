export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/ads/policy'
import { safeCampaignDestination, type AdCampaignRow } from '@/lib/ads/campaigns'
import { canManageCampaignOwner, isMissingOptionalAdSession, type CampaignOwnerType } from '@/lib/ads/access'

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null) as { deliveryToken?: unknown; delivery_token?: unknown } | null
  const deliveryToken = body?.deliveryToken ?? body?.delivery_token
  if (!isUuid(deliveryToken)) return NextResponse.json({ error: 'A valid delivery token is required' }, { status: 400 })

  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError && !isMissingOptionalAdSession(authError)) {
      console.error('[ads/click] optional actor validation failed:', authError.message)
      return NextResponse.json({ error: 'Click authorization is temporarily unavailable' }, { status: 503 })
    }
    const userId = user?.id ?? null

    const admin = createAdminClient()
    const { data: delivery, error: deliveryError } = await admin
      .from('ad_deliveries')
      .select('campaign_id')
      .eq('delivery_token', deliveryToken)
      .maybeSingle()
    if (deliveryError) throw deliveryError
    if (!delivery) return NextResponse.json({ error: 'Ad delivery not found' }, { status: 404 })

    const { data: campaign, error: campaignError } = await admin
      .from('ad_campaigns')
      .select('id, created_by, owner_type, owner_id, status, approved_at, destination_url, listing_id')
      .eq('id', delivery.campaign_id)
      .maybeSingle()
    if (campaignError) throw campaignError
    if (!campaign) return NextResponse.json({ error: 'Campaign destination is unavailable' }, { status: 410 })

    let listing: { id: string; product_type?: string | null; status?: string | null } | null = null
    if (campaign.listing_id) {
      const { data, error } = await admin
        .from('listings')
        .select('id, product_type, status')
        .eq('id', campaign.listing_id)
        .maybeSingle()
      if (error) throw error
      listing = data
    }

    const destinationUrl = safeCampaignDestination(campaign as Pick<AdCampaignRow, 'destination_url' | 'listing_id'>, listing)
    if (!destinationUrl) return NextResponse.json({ error: 'Campaign destination is unavailable' }, { status: 410 })

    if (
      userId
      && (
        campaign.created_by === userId
        || await canManageCampaignOwner(admin, userId, campaign.owner_type as CampaignOwnerType, campaign.owner_id)
      )
    ) {
      return NextResponse.json({ error: 'Campaign owners and managers cannot bill clicks on their own campaign' }, { status: 403 })
    }
    if (campaign.status !== 'active' || !campaign.approved_at) {
      return NextResponse.json({ error: 'This campaign is no longer available' }, { status: 409 })
    }

    const { data: rawResult, error: clickError } = await admin.rpc('record_ad_click', {
      p_delivery_token: deliveryToken,
    })
    if (clickError) throw clickError

    const result = rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)
      ? rawResult as Record<string, unknown>
      : {}
    if (result.accepted === true) {
      return NextResponse.json({
        accepted: true,
        destinationUrl,
        chargedCents: typeof result.charged_cents === 'number' ? result.charged_cents : null,
        remainingCents: typeof result.remaining_cents === 'number' ? result.remaining_cents : null,
      }, { headers: { 'Cache-Control': 'no-store' } })
    }

    // A retry after the first billable click is safe and still allows the
    // original navigation to finish; it never creates another charge.
    if (result.reason === 'duplicate_click') {
      return NextResponse.json({ accepted: true, duplicate: true, destinationUrl }, { headers: { 'Cache-Control': 'no-store' } })
    }
    return NextResponse.json({ accepted: false, reason: 'click_not_billable' }, { status: 409 })
  } catch (error) {
    console.error('[ads/click] request failed:', error instanceof Error ? error.name : 'unknown')
    return NextResponse.json({ error: 'Ad click could not be recorded right now' }, { status: 503 })
  }
}
