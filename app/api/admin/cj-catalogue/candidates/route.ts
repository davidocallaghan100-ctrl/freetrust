import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  isCjCandidateCategory,
  isCjCandidateStatus,
  parseCreateCandidateInput,
} from '@/lib/fulfillment/cj-candidate-review'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const NO_STORE = { headers: { 'Cache-Control': 'no-store, private' } }
const CANDIDATE_COLUMNS = [
  'id', 'cj_product_id', 'cj_variant_id', 'cj_variant_sku', 'title', 'variant_label',
  'category', 'destination_country_code', 'status', 'created_by', 'updated_by',
  'first_seen_at', 'last_seen_at', 'created_at', 'updated_at',
].join(',')

export async function GET(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response

  const params = request.nextUrl.searchParams
  const page = Number(params.get('page') ?? '1')
  const pageSize = Number(params.get('pageSize') ?? '25')
  const status = params.get('status')
  const category = params.get('category')
  if (!Number.isInteger(page) || page < 1 || page > 1000
    || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    return NextResponse.json({ error: 'Invalid page or pageSize.' }, { status: 400, ...NO_STORE })
  }
  if (status && !isCjCandidateStatus(status)) {
    return NextResponse.json({ error: 'Invalid candidate status filter.' }, { status: 400, ...NO_STORE })
  }
  if (category && !isCjCandidateCategory(category)) {
    return NextResponse.json({ error: 'Invalid approved category filter.' }, { status: 400, ...NO_STORE })
  }

  try {
    const admin = createAdminClient()
    let query = admin
      .from('cj_catalogue_candidates')
      .select(CANDIDATE_COLUMNS, { count: 'exact' })
      .order('updated_at', { ascending: false })
      .order('id', { ascending: true })

    if (status) query = query.eq('status', status)
    if (category) query = query.eq('category', category)

    const from = (page - 1) * pageSize
    const { data, error, count } = await query.range(from, from + pageSize - 1)
    if (error) {
      console.error('[admin/cj-catalogue/candidates] list failed', { code: error.code })
      return NextResponse.json({ error: 'Candidate queue could not be loaded.' }, { status: 500, ...NO_STORE })
    }

    return NextResponse.json({
      candidates: data ?? [],
      page,
      pageSize,
      total: count ?? 0,
      destinationCountryCode: 'IE',
      note: 'Candidate observations are private and unverified until a reviewer examines their evidence.',
    }, NO_STORE)
  } catch {
    return NextResponse.json({ error: 'Candidate queue could not be loaded.' }, { status: 500, ...NO_STORE })
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response

  const body: unknown = await request.json().catch(() => null)
  const parsed = parseCreateCandidateInput(body)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, ...NO_STORE })

  try {
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('create_cj_catalogue_candidate', {
      p_cj_product_id: parsed.value.cjProductId,
      p_cj_variant_id: parsed.value.cjVariantId,
      p_cj_variant_sku: parsed.value.cjVariantSku,
      p_title: parsed.value.title,
      p_variant_label: parsed.value.variantLabel,
      p_category: parsed.value.category,
      p_observed_snapshot: parsed.value.observedSnapshot,
      p_actor_id: auth.user.id,
    })

    if (error) {
      console.error('[admin/cj-catalogue/candidates] create failed', { code: error.code })
      return NextResponse.json({ error: 'Candidate could not be saved.' }, { status: 500, ...NO_STORE })
    }

    const result = data as {
      result?: string
      candidate?: Record<string, unknown>
      catalogueId?: string
    } | null
    if (result?.result === 'already_in_catalogue') {
      return NextResponse.json({
        error: 'This exact CJ variant already exists in the supplier catalogue.',
        duplicate: true,
      }, { status: 409, ...NO_STORE })
    }
    if (result?.result === 'duplicate' && result.candidate) {
      return NextResponse.json({ duplicate: true, candidate: result.candidate }, NO_STORE)
    }
    if (result?.result !== 'created' || !result.candidate) {
      return NextResponse.json({ error: 'Candidate could not be saved.' }, { status: 500, ...NO_STORE })
    }

    return NextResponse.json({
      duplicate: false,
      candidate: result.candidate,
      note: 'Saved for human review only. No CJ request, catalogue import, publication, or order was performed.',
    }, { status: 201, ...NO_STORE })
  } catch {
    return NextResponse.json({ error: 'Candidate could not be saved.' }, { status: 500, ...NO_STORE })
  }
}
