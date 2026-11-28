import type { NextRequest } from 'next/server'
import { canManageCampaignOwner } from '@/lib/ads/access'
import { isAdOwnerType } from '@/lib/ads/campaigns'
import { validateAdReportBody } from '@/lib/ads/api-contracts'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { isUuid } from '@/lib/ads/policy'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

/** Shared authenticated handler for both campaign-report URL spellings. */
export async function submitAdCampaignReport(request: NextRequest, campaignId: string) {
  if (!isUuid(campaignId)) return privateJson({ error: 'Invalid campaign id' }, 400)

  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return privateJson({ error: 'Unauthorized' }, 401)

  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
  const validation = validateAdReportBody(parsed.value)
  if (!validation.ok) return privateJson({ error: validation.error }, 400)

  try {
    const admin = createAdminClient()
    const { data: campaign, error: campaignError } = await admin
      .from('ad_campaigns')
      .select('id, created_by, owner_type, owner_id, status')
      .eq('id', campaignId)
      .in('status', ['active', 'paused'])
      .maybeSingle()
    if (campaignError) {
      console.error('[POST /api/ads/campaigns/[id]/reports] campaign lookup failed:', campaignError.message)
      return privateJson({ error: 'Campaign reporting is temporarily unavailable' }, 503)
    }
    if (!campaign) return privateJson({ error: 'Campaign is not available for reporting' }, 404)

    const ownerType = campaign.owner_type
    const ownerId = campaign.owner_id
    if (!isAdOwnerType(ownerType) || typeof ownerId !== 'string') {
      console.error('[POST /api/ads/campaigns/[id]/reports] campaign ownership is invalid')
      return privateJson({ error: 'Campaign reporting is temporarily unavailable' }, 503)
    }

    if (
      campaign.created_by === user.id
      || await canManageCampaignOwner(admin, user.id, ownerType, ownerId)
    ) {
      return privateJson({ error: 'Campaign owners and managers cannot report their own campaign' }, 403)
    }

    const { data, error } = await admin
      .from('ad_campaign_reports')
      .insert({
        campaign_id: campaign.id,
        reporter_id: user.id,
        reason: validation.value.reason,
        details: validation.value.details,
      })
      .select('id, campaign_id, reason, status, created_at')
      .single()

    if (error?.code === '23505') {
      return privateJson({ error: 'You have already reported this campaign' }, 409)
    }
    if (error || !data) {
      console.error('[POST /api/ads/campaigns/[id]/reports] report insert failed:', error?.message ?? 'no row returned')
      return privateJson({ error: 'Campaign report could not be submitted' }, 503)
    }
    return privateJson({ report: data }, 201)
  } catch (error) {
    console.error('[POST /api/ads/campaigns/[id]/reports] unexpected:', error)
    return privateJson({ error: 'Campaign report could not be submitted' }, 503)
  }
}
