export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

// The old PATCH resolver updated orders directly and was callable by any
// authenticated member. Decisions now go through the admin-only settlement
// workflow, which records the decision without bypassing provider settlement.
export async function PATCH(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  if (error || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await request.json().catch(() => null) as { action?: unknown } | null
  if (body?.action === 'resolve') {
    return NextResponse.json({
      error: 'Legacy dispute resolution is disabled. Use the admin settlement decision workflow.',
    }, { status: 410 })
  }

  return NextResponse.json({ error: 'Unsupported dispute action' }, { status: 400 })
}
