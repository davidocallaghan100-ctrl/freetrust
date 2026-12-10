export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { canManageMonetizationOwner, isUuid, type MonetizationOwner } from '@/lib/monetization/access'
import { MonetizationAccessError } from '@/lib/monetization/entitlements'
import { isOwnerType } from '@/lib/monetization/plans'
import { getStoredCustomerId } from '@/lib/monetization/subscriptions'
import { getFreeTrustBaseUrl, getMonetizationStripe, StripeConfigurationError } from '@/lib/monetization/stripe'

type PortalBody = { ownerType?: unknown; ownerId?: unknown }

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const body = await request.json().catch(() => null) as PortalBody | null
    if (!body || !isOwnerType(body.ownerType) || !isUuid(body.ownerId)) {
      return NextResponse.json({ error: 'Valid ownerType and ownerId are required' }, { status: 400 })
    }

    const owner: MonetizationOwner = { ownerType: body.ownerType, ownerId: body.ownerId }
    if (!await canManageMonetizationOwner(user.id, owner.ownerType, owner.ownerId)) {
      return NextResponse.json({ error: 'You are not authorised to manage this account' }, { status: 403 })
    }

    const customerId = await getStoredCustomerId(owner)
    if (!customerId) {
      return NextResponse.json({ error: 'No subscription billing account exists for this entity yet', code: 'billing_account_not_found' }, { status: 404 })
    }

    const stripe = getMonetizationStripe()
    const baseUrl = getFreeTrustBaseUrl()
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${baseUrl}/upgrade?billing=returned`,
    })
    return NextResponse.json({ url: session.url })
  } catch (error) {
    if (error instanceof MonetizationAccessError) {
      return NextResponse.json({ error: error.message }, { status: 403 })
    }
    if (error instanceof StripeConfigurationError) {
      return NextResponse.json({
        error: error.message,
        code: error.code,
        ...(error.requiredConfiguration ? { requiredConfiguration: error.requiredConfiguration } : {}),
      }, { status: 503 })
    }
    console.error('[POST /api/billing/portal] unhandled:', error)
    return NextResponse.json({ error: 'Could not open billing management' }, { status: 503 })
  }
}
