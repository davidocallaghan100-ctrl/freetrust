export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { dublinCalendarMonth, validateEndMonth } from '@/lib/admin/analytics/platform-costs'
import { createAdminClient } from '@/lib/supabase/admin'

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function denied(response: NextResponse) {
  response.headers.set('Cache-Control', NO_STORE['Cache-Control'])
  return response
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ subscriptionId: string }> },
) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return denied(auth.response)

  const { subscriptionId } = await context.params
  if (!UUID.test(subscriptionId)) {
    return NextResponse.json({ error: 'Invalid subscription reference' }, { status: 400, headers: NO_STORE })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400, headers: NO_STORE })
  }
  const effectiveToMonth = body && typeof body === 'object' && !Array.isArray(body)
    ? validateEndMonth((body as Record<string, unknown>).effectiveToMonth)
    : null
  if (!effectiveToMonth) {
    return NextResponse.json({ error: 'Choose a valid end month' }, { status: 400, headers: NO_STORE })
  }
  if (effectiveToMonth !== `${dublinCalendarMonth()}-01`) {
    return NextResponse.json({ error: 'Subscriptions can only be ended at the current Dublin calendar month' }, { status: 400, headers: NO_STORE })
  }

  try {
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('end_admin_platform_subscription_cost', {
      p_subscription_id: subscriptionId,
      p_effective_to_month: effectiveToMonth,
    })
    if (error) {
      console.error('[admin/platform-costs] end request failed:', error.message)
      const status = error.code === 'P0002' ? 404 : 409
      return NextResponse.json({ error: 'The subscription could not be ended; review its effective months' }, { status, headers: NO_STORE })
    }
    if (typeof data !== 'string') {
      console.error('[admin/platform-costs] end request returned no period identifier')
      return NextResponse.json({ error: 'The subscription end could not be confirmed' }, { status: 500, headers: NO_STORE })
    }
    return NextResponse.json({ ended: true, periodId: data, effectiveToMonth }, { headers: NO_STORE })
  } catch (error) {
    console.error('[admin/platform-costs] unexpected end failure:', error)
    return NextResponse.json({ error: 'The subscription could not be ended' }, { status: 500, headers: NO_STORE })
  }
}
