export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { buildAdminFreePlacementAction } from '@/lib/ads/admin-placements'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { isUuid } from '@/lib/ads/policy'
import { createAdminClient } from '@/lib/supabase/admin'

const PLACEMENT_FIELDS = [
  'id, created_by, owner_type, owner_id, billing_mode, campaign_name, objective, headline, description',
  'media_url, media_type, destination_url, listing_id, targeting, start_at, end_at',
  'daily_budget_cents, lifetime_budget_cents, cost_per_click_cents, funded_balance_cents',
  'total_funded_cents, spent_cents, status, pause_reason, approved_by, approved_at, rejection_reason, created_at, updated_at',
].join(', ')

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } },
) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)
  if (!isUuid(params.id)) return privateJson({ error: 'Invalid placement id' }, 400)

  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)

  try {
    const admin = createAdminClient()
    const { data: campaign, error: lookupError } = await admin
      .from('ad_campaigns')
      .select('id, billing_mode, status, start_at, end_at, approved_at, updated_at')
      .eq('id', params.id)
      .eq('billing_mode', 'admin_free')
      .maybeSingle()
    if (lookupError) {
      console.error('[PATCH /api/admin/ads/placements/[id]] lookup failed:', lookupError.message)
      return privateJson({ error: 'Admin placement is temporarily unavailable' }, 503)
    }
    if (!campaign) return privateJson({ error: 'Admin placement not found' }, 404)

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
