export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { listManagedMonetizationOwners } from '@/lib/monetization/access'

export async function GET() {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const owners = await listManagedMonetizationOwners(user.id)
    const entities = owners.map(({ ownerType, ownerId, name, availablePlans }) => ({
      ownerType,
      ownerId,
      label: `${ownerType === 'business' ? 'Business' : 'Organisation'} · ${name}`,
      availablePlans,
    })).sort((a, b) => a.label.localeCompare(b.label))
    return NextResponse.json(
      { entities },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  } catch (error) {
    console.error('[GET /api/billing/entities] unhandled:', error)
    return NextResponse.json({ error: 'Could not load billing accounts' }, { status: 503 })
  }
}
