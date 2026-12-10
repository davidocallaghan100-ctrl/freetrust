import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { listManagedMonetizationOwners } from '@/lib/monetization/access'
import { getMonetizationStripeLivemode } from '@/lib/monetization/stripe'

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const supabase = await createClient()
    const { data: { user }, error } = await supabase.auth.getUser()
    if (error || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const owners = await listManagedMonetizationOwners(user.id)
    const admin = createAdminClient()
    const livemode = getMonetizationStripeLivemode()
    const ownerIds = owners.map(owner => owner.ownerId)
    const rowsByOwner = new Map<string, Record<string, unknown>>()
    if (ownerIds.length) {
      const { data: subscriptions, error: subscriptionError } = await admin
        .from('monetization_subscriptions')
        .select('owner_type, owner_id, plan_key, billing_interval, status, current_period_end, cancel_at_period_end, payment_state')
        .in('owner_id', ownerIds)
        .eq('livemode', livemode)
        .in('status', ['incomplete', 'trialing', 'active', 'past_due', 'unpaid', 'paused'])
        .order('created_at', { ascending: false })
      if (subscriptionError) throw subscriptionError
      for (const row of subscriptions ?? []) {
        const key = `${row.owner_type}:${row.owner_id}`
        if (!rowsByOwner.has(key)) rowsByOwner.set(key, row as Record<string, unknown>)
      }
    }

    return NextResponse.json({ owners: owners.map(owner => ({
      ...owner,
      subscription: rowsByOwner.get(`${owner.ownerType}:${owner.ownerId}`) ?? null,
    })) }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    console.error('[GET /api/billing/owners]', error)
    return NextResponse.json({ error: 'Could not load the accounts you manage' }, { status: 503 })
  }
}
