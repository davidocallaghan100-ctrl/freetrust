export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import {
  buildPlatformCostReport,
  dublinCalendarMonth,
  validateNewPlatformCostPeriod,
  type PlatformCostPeriod,
} from '@/lib/admin/analytics/platform-costs'
import { createAdminClient } from '@/lib/supabase/admin'

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }
const MAX_COST_PERIODS = 500
const COST_PERIOD_FIELDS = 'id,subscription_id,service_name,category,monthly_amount,currency,effective_from_month,effective_to_month,notes,created_at'

function denied(response: NextResponse) {
  response.headers.set('Cache-Control', NO_STORE['Cache-Control'])
  return response
}

export async function GET() {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return denied(auth.response)

  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('admin_platform_subscription_costs')
      .select(COST_PERIOD_FIELDS)
      .order('effective_from_month', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(MAX_COST_PERIODS + 1)

    if (error) {
      console.error('[admin/platform-costs] history query failed:', error.message)
      return NextResponse.json({ error: 'Subscription cost history is unavailable' }, { status: 503, headers: NO_STORE })
    }
    if ((data ?? []).length > MAX_COST_PERIODS) {
      return NextResponse.json({ error: 'Subscription history exceeds the safe reporting limit; totals are withheld' }, { status: 503, headers: NO_STORE })
    }

    const report = buildPlatformCostReport((data ?? []) as PlatformCostPeriod[], dublinCalendarMonth())
    if (!report.ok) {
      console.error('[admin/platform-costs] report withheld:', report.error)
      return NextResponse.json({ error: 'Subscription totals are withheld because stored history needs review' }, { status: 503, headers: NO_STORE })
    }

    return NextResponse.json({ available: true, source: 'owner_entered_recurring_run_rate', ...report.report }, { headers: NO_STORE })
  } catch (error) {
    console.error('[admin/platform-costs] unexpected read failure:', error)
    return NextResponse.json({ error: 'Subscription cost history is unavailable' }, { status: 500, headers: NO_STORE })
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return denied(auth.response)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400, headers: NO_STORE })
  }
  const validated = validateNewPlatformCostPeriod(body)
  if (!validated.ok) return NextResponse.json({ error: validated.error }, { status: 400, headers: NO_STORE })

  try {
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('record_admin_platform_subscription_cost_rate', {
      p_subscription_id: validated.value.subscriptionId,
      p_service_name: validated.value.serviceName,
      p_category: validated.value.category,
      p_monthly_amount: validated.value.monthlyAmount,
      p_currency: validated.value.currency,
      p_effective_from_month: validated.value.effectiveFromMonth,
      p_notes: validated.value.notes,
      p_created_by: auth.user.id,
      p_is_initial_create: validated.value.operation === 'create',
    })
    if (error) {
      console.error('[admin/platform-costs] rate write failed:', error.message)
      const status = error.code === 'P0002' || error.code === '23505' ? 409 : 400
      return NextResponse.json({ error: 'The subscription rate could not be saved; review its start month and existing history' }, { status, headers: NO_STORE })
    }

    const row = Array.isArray(data) ? data[0] : data
    if (!row || typeof row !== 'object' || !('subscription_id' in row) || !('period_id' in row)) {
      console.error('[admin/platform-costs] rate write returned no period identifiers')
      return NextResponse.json({ error: 'The subscription rate could not be confirmed' }, { status: 500, headers: NO_STORE })
    }
    return NextResponse.json({ saved: true, subscriptionId: row.subscription_id, periodId: row.period_id }, { status: 201, headers: NO_STORE })
  } catch (error) {
    console.error('[admin/platform-costs] unexpected write failure:', error)
    return NextResponse.json({ error: 'The subscription rate could not be saved' }, { status: 500, headers: NO_STORE })
  }
}
