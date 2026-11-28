export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { POST as createFundingCheckout } from '../funding/route'

/**
 * Keep the original `/fund` path as a compatibility alias, but route every
 * request through the canonical `/funding` implementation. Separate checkout
 * implementations could otherwise reserve competing Stripe sessions for one
 * pending funding intent.
 */
export async function POST(
  request: NextRequest,
  context: { params: { id: string } },
) {
  const response = await createFundingCheckout(request, context)
  if (!response.ok) return response

  const payload = await response.json() as Record<string, unknown>
  return NextResponse.json({
    ...payload,
    fundingId: payload.fundingIntentId,
  }, { status: response.status, headers: response.headers })
}
