export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid } from '@/lib/ads/policy'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { transitionAdCampaignReport } from '@/lib/ads/report-moderation'

export async function PATCH(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  if (!isUuid(params.id)) return privateJson({ error: 'Invalid report id' }, 400)
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response

  const parsed = await readJsonObject(request, 4096)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
  const action = parsed.value.action

  try {
    const admin = createAdminClient()
    const { data: report, error: readError } = await admin
      .from('ad_campaign_reports')
      .select('id, status')
      .eq('id', params.id)
      .maybeSingle()
    if (readError) throw readError
    if (!report) return privateJson({ error: 'Ad report not found' }, 404)

    const transition = transitionAdCampaignReport(report.status, action)
    if (!transition.ok) {
      const status = transition.reason === 'invalid_action' ? 400 : transition.reason === 'transition_not_allowed' ? 409 : 503
      return privateJson({ error: 'The requested report moderation transition is not allowed' }, status)
    }

    const values = transition.clearReview
      ? { status: transition.status, reviewed_by: null, reviewed_at: null }
      : { status: transition.status, reviewed_by: auth.user.id, reviewed_at: new Date().toISOString() }
    const { data: updated, error: updateError } = await admin
      .from('ad_campaign_reports')
      .update(values)
      .eq('id', params.id)
      .eq('status', report.status)
      .select('id, campaign_id, reason, details, status, reviewed_by, reviewed_at, created_at')
      .maybeSingle()
    if (updateError) throw updateError
    if (!updated) return privateJson({ error: 'Report changed while moderating; reload and retry' }, 409)

    return privateJson({ report: updated })
  } catch (error) {
    console.error('[admin/ads/reports/:id] update failed:', error instanceof Error ? error.name : 'unknown')
    return privateJson({ error: 'Ad report moderation is temporarily unavailable' }, 503)
  }
}
