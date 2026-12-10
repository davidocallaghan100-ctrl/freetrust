import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { parseAddCandidateEvidenceInput } from '@/lib/fulfillment/cj-candidate-review'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const NO_STORE = { headers: { 'Cache-Control': 'no-store, private' } }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type RouteContext = { params: { id: string } }

export async function POST(request: NextRequest, { params }: RouteContext) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response
  if (!UUID_RE.test(params.id)) return NextResponse.json({ error: 'Invalid candidate id.' }, { status: 400, ...NO_STORE })

  const body: unknown = await request.json().catch(() => null)
  const parsed = parseAddCandidateEvidenceInput(body)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, ...NO_STORE })

  try {
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('add_cj_catalogue_candidate_evidence', {
      p_candidate_id: params.id,
      p_evidence_type: parsed.value.evidenceType,
      p_source_label: parsed.value.sourceLabel,
      p_source_url: parsed.value.sourceUrl,
      p_summary: parsed.value.summary,
      p_actor_id: auth.user.id,
    })
    if (error) {
      const status = error.code === 'P0002' ? 404 : error.code === '23514' ? 400 : 500
      console.error('[admin/cj-catalogue/candidates/evidence] add failed', { code: error.code })
      return NextResponse.json({
        error: status === 404 ? 'Candidate not found.'
          : status === 400 ? 'Evidence details did not pass validation.'
            : 'Evidence could not be saved.',
      }, { status, ...NO_STORE })
    }

    return NextResponse.json({
      evidence: data,
      note: 'Evidence was added as unreviewed. No evidence status or product approval was inferred.',
    }, { status: 201, ...NO_STORE })
  } catch {
    return NextResponse.json({ error: 'Evidence could not be saved.' }, { status: 500, ...NO_STORE })
  }
}
