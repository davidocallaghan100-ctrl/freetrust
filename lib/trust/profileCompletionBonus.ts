import { createAdminClient } from '@/lib/supabase/admin'
import { TRUST_REWARDS } from '@/lib/trust/rewards'

// Keep the secure claim path aligned with the approved central reward schedule.
const PROFILE_COMPLETION_BONUS_AMOUNT = TRUST_REWARDS.COMPLETE_PROFILE

export type ProfileCompletionBonusResult = {
  awarded: boolean
  amount: number
  reason: string
}

/**
 * Claims the one-time profile reward through a service-role-only database RPC.
 * The RPC locks and verifies the stored profile before writing the ledger
 * and balance.
 */
export async function claimProfileCompletionBonus(userId: string): Promise<ProfileCompletionBonusResult> {
  if (!userId) throw new Error('Missing profile owner')

  const { data, error } = await createAdminClient().rpc('claim_profile_completion_bonus', {
    p_user_id: userId,
    p_amount: PROFILE_COMPLETION_BONUS_AMOUNT,
  })

  if (error) {
    console.error('[claimProfileCompletionBonus] RPC failed:', {
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    })
    throw new Error('Profile bonus claim failed')
  }

  const result = data && typeof data === 'object' ? data as Record<string, unknown> : {}
  const awarded = result.awarded === true
  return {
    awarded,
    amount: awarded ? PROFILE_COMPLETION_BONUS_AMOUNT : 0,
    reason: typeof result.reason === 'string'
      ? result.reason
      : awarded ? 'awarded' : 'already_claimed',
  }
}
