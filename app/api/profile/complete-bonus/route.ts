export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { claimProfileCompletionBonus } from '@/lib/trust/profileCompletionBonus'

export async function POST() {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const result = await claimProfileCompletionBonus(user.id)
    return NextResponse.json({
      awarded: result.awarded,
      bonus: result.amount,
      claimed: result.awarded,
      alreadyClaimed: result.reason === 'already_claimed',
      reason: result.reason,
    })
  } catch (err) {
    console.error('[complete-bonus] profile bonus failed:', err)
    return NextResponse.json({ error: 'Could not verify profile-completion award' }, { status: 500 })
  }
}
