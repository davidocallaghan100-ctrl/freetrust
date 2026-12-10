import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { parseCandidateReviewInput } from '@/lib/fulfillment/cj-candidate-review'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const NO_STORE = { headers: { 'Cache-Control': 'no-store, private' } }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type RouteContext = { params: { id: string } }

export async function GET(_request: NextRequest, { params }: RouteContext) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response
  if (!UUID_RE.test(params.id)) return NextResponse.json({ error: 'Invalid candidate id.' }, { status: 400, ...NO_STORE })

  try {
    const admin = createAdminClient()
    const [candidateResult, evidenceResult, eventsResult] = await Promise.all([
      admin.from('cj_catalogue_candidates').select('*').eq('id', params.id).maybeSingle(),
      admin.from('cj_catalogue_candidate_evidence').select('*').eq('candidate_id', params.id)
        .order('captured_at', { ascending: false }).order('id', { ascending: true }),
      admin.from('cj_catalogue_candidate_events').select('*').eq('candidate_id', params.id)
        .order('occurred_at', { ascending: false }).order('id', { ascending: false }),
    ])

    if (candidateResult.error || evidenceResult.error || eventsResult.error) {
      console.error('[admin/cj-catalogue/candidates] detail failed', {
        candidateCode: candidateResult.error?.code,
        evidenceCode: evidenceResult.error?.code,
        eventsCode: eventsResult.error?.code,
      })
      return NextResponse.json({ error: 'Candidate details could not be loaded.' }, { status: 500, ...NO_STORE })
    }
    if (!candidateResult.data) return NextResponse.json({ error: 'Candidate not found.' }, { status: 404, ...NO_STORE })

    return NextResponse.json({
      candidate: candidateResult.data,
      evidence: evidenceResult.data ?? [],
      events: eventsResult.data ?? [],
      note: 'Evidence reviewer status is an internal assessment only; it does not grant legal, tax, pricing, or publication approval.',
    }, NO_STORE)
  } catch {
    return NextResponse.json({ error: 'Candidate details could not be loaded.' }, { status: 500, ...NO_STORE })
  }
}

export async function PATCH(request: NextRequest, { params }: RouteContext) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response
  if (!UUID_RE.test(params.id)) return NextResponse.json({ error: 'Invalid candidate id.' }, { status: 400, ...NO_STORE })

  const body: unknown = await request.json().catch(() => null)
  const parsed = parseCandidateReviewInput(body)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, ...NO_STORE })

  try {
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('review_cj_catalogue_candidate', {
      p_candidate_id: params.id,
      p_expected_updated_at: parsed.value.expectedUpdatedAt,
      p_next_status: parsed.value.nextStatus,
      p_reason: parsed.value.reason,
      p_actor_id: auth.user.id,
    })

    if (error) {
      const status = error.code === 'P0002' ? 404 : error.code === '40001' ? 409 : error.code === '22023' ? 409 : 500
      console.error('[admin/cj-catalogue/candidates] review failed', { code: error.code })
      return NextResponse.json({
        error: status === 404 ? 'Candidate not found.'
          : status === 409 ? 'Candidate status changed or this review transition is not allowed.'
            : 'Candidate review could not be saved.',
      }, { status, ...NO_STORE })
    }

    return NextResponse.json({ result: data, note: 'Review recorded in the private audit history; publication remains separate and disabled.' }, NO_STORE)
  } catch {
    return NextResponse.json({ error: 'Candidate review could not be saved.' }, { status: 500, ...NO_STORE })
  }
}
