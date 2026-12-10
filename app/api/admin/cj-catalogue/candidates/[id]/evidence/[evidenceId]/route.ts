import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { parseCandidateEvidenceReviewInput } from '@/lib/fulfillment/cj-candidate-review'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const NO_STORE = { headers: { 'Cache-Control': 'no-store, private' } }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type RouteContext = { params: { id: string; evidenceId: string } }

export async function PATCH(request: NextRequest, { params }: RouteContext) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response
  if (!UUID_RE.test(params.id) || !UUID_RE.test(params.evidenceId)) {
    return NextResponse.json({ error: 'Invalid candidate or evidence id.' }, { status: 400, ...NO_STORE })
  }

  const body: unknown = await request.json().catch(() => null)
  const parsed = parseCandidateEvidenceReviewInput(body)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, ...NO_STORE })

  try {
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('review_cj_catalogue_candidate_evidence', {
      p_candidate_id: params.id,
      p_evidence_id: params.evidenceId,
      p_expected_updated_at: parsed.value.expectedUpdatedAt,
      p_review_status: parsed.value.reviewStatus,
      p_reason: parsed.value.reason,
      p_actor_id: auth.user.id,
    })
    if (error) {
      const status = error.code === 'P0002' ? 404 : error.code === '40001' ? 409 : error.code === '22023' ? 409 : 500
      console.error('[admin/cj-catalogue/candidates/evidence] review failed', { code: error.code })
      return NextResponse.json({
        error: status === 404 ? 'Candidate or evidence not found.'
          : status === 409 ? 'Evidence changed or this review transition is not allowed.'
            : 'Evidence review could not be saved.',
      }, { status, ...NO_STORE })
    }

    return NextResponse.json({
      result: data,
      note: 'Evidence review recorded. This status is not a legal or publication approval.',
    }, NO_STORE)
  } catch {
    return NextResponse.json({ error: 'Evidence review could not be saved.' }, { status: 500, ...NO_STORE })
  }
}
