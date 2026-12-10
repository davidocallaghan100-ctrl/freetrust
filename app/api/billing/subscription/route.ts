export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { canManageMonetizationOwner, isUuid, type MonetizationOwner } from '@/lib/monetization/access'
import { getAccountEntitlements, MonetizationAccessError, MonetizationDataError } from '@/lib/monetization/entitlements'
import { isOwnerType } from '@/lib/monetization/plans'
import { getStoredSubscription, toPublicSubscription } from '@/lib/monetization/subscriptions'

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const ownerTypeValue = request.nextUrl.searchParams.get('ownerType')
    const ownerId = request.nextUrl.searchParams.get('ownerId')
    if (!isOwnerType(ownerTypeValue) || !isUuid(ownerId)) {
      return NextResponse.json({ error: 'ownerType and ownerId are required' }, { status: 400 })
    }

    const owner: MonetizationOwner = { ownerType: ownerTypeValue, ownerId }
    if (!await canManageMonetizationOwner(user.id, owner.ownerType, owner.ownerId)) {
      return NextResponse.json({ error: 'You are not authorised to manage this account' }, { status: 403 })
    }

    const [subscription, entitlements] = await Promise.all([
      getStoredSubscription(owner),
      getAccountEntitlements(user.id, owner),
    ])

    return NextResponse.json({
      subscription: toPublicSubscription(subscription),
      entitlements,
    }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    if (error instanceof MonetizationAccessError) {
      return NextResponse.json({ error: error.message }, { status: 403 })
    }
    if (error instanceof MonetizationDataError) {
      return NextResponse.json({ error: error.message }, { status: 503 })
    }
    console.error('[GET /api/billing/subscription] unhandled:', error)
    return NextResponse.json({ error: 'Subscription information is temporarily unavailable' }, { status: 503 })
  }
}
