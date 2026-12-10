export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { claimProfileCompletionBonus } from '@/lib/trust/profileCompletionBonus'

// The only client-callable award here is the server-verified profile claim.
// Request fields are ignored; the database locks the profile and checks its
// six required fields before the atomic ₮50 ledger/balance write.
export async function POST() {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const result = await claimProfileCompletionBonus(user.id)
    return NextResponse.json(result)
  } catch (err) {
    console.error('[POST /api/trust/award] profile bonus failed:', err)
    return NextResponse.json({ error: 'Could not verify profile-completion award' }, { status: 500 })
  }
}
