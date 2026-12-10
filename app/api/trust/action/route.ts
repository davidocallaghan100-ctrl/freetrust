export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { TRUST_REWARDS, DELIVERY_TRUST_REWARDS } from '@/lib/trust/rewards'

// Qualifying actions and their Trust rewards.
// Every `amount` here references the canonical catalogue in
// lib/trust/rewards.ts so there is ONE source of truth for reward
// values. Previously this map had drifted: signup_bonus was 25
// (should be 200), complete_profile was 10 (should be 50),
// receive_review was 15 (should be 25), refer_member was 100
// (should be 150), post_article was 20 (should be 75), host_event
// was 15 (should be 50), join_community was 5 (should be 20).
// Every other trust-awarding code path already used TRUST_REWARDS;
// this file was the last hold-out.
const TRUST_ACTIONS: Record<string, { amount: number; label: string; repeatable?: boolean }> = {
  signup_bonus:      { amount: TRUST_REWARDS.SIGNUP_BONUS,      label: 'Welcome bonus'                 },
  complete_profile:  { amount: TRUST_REWARDS.COMPLETE_PROFILE,  label: 'Profile completed to 100%'     },
  first_sale:        { amount: TRUST_REWARDS.COMPLETE_ORDER,    label: 'First completed transaction'   },
  receive_review:    { amount: TRUST_REWARDS.RECEIVE_REVIEW,    label: 'Received a review',       repeatable: true },
  refer_member:      { amount: TRUST_REWARDS.REFER_USER,        label: 'Referred a new member',   repeatable: true },
  post_article:      { amount: TRUST_REWARDS.PUBLISH_ARTICLE,   label: 'Published an article',    repeatable: true },
  host_event:        { amount: TRUST_REWARDS.CREATE_EVENT,      label: 'Hosted an event',         repeatable: true },
  join_community:    { amount: TRUST_REWARDS.JOIN_COMMUNITY,    label: 'Joined a community'            },
  leave_review:      { amount: TRUST_REWARDS.LEAVE_REVIEW,      label: 'Left a review',           repeatable: true },
  donate_impact:     { amount: TRUST_REWARDS.DONATE_IMPACT,     label: 'Donated to the Sustainability Fund', repeatable: true },
  post_liked:        { amount: TRUST_REWARDS.POST_LIKED,        label: 'Your post received a like',   repeatable: true },
  // Actions below are gamification milestones — not in TRUST_REWARDS
  // yet because the qualifying logic lives in the follower-count
  // triggers. Keeping them here as a flat record for now.
  get_10_followers:  { amount: 20,                              label: 'Reached 10 followers'          },
  get_50_followers:  { amount: 30,                              label: 'Reached 50 followers'          },
  get_100_followers: { amount: 50,                              label: 'Reached 100 followers'         },
  make_purchase:     { amount: 5,                               label: 'Made a purchase',         repeatable: true },
  daily_login:       { amount: 1,                               label: 'Daily check-in',          repeatable: true },
  // Delivery rewards — earned automatically on order completion
  delivered_on_time: { amount: DELIVERY_TRUST_REWARDS.DELIVERED_ON_TIME, label: '⚡ On-time delivery (seller)', repeatable: true },
  delivered_late:    { amount: DELIVERY_TRUST_REWARDS.DELIVERED_LATE,    label: '📦 Delivery completed (late)', repeatable: true },
  buyer_confirmed:   { amount: DELIVERY_TRUST_REWARDS.BUYER_CONFIRMED,   label: '✅ Buyer confirmed receipt',   repeatable: true },
  tracking_used:     { amount: DELIVERY_TRUST_REWARDS.TRACKING_USED,     label: '📍 Used live delivery tracking', repeatable: true },
}

// Awards are issued only by server-verified event handlers. This legacy
// client-facing endpoint accepts arbitrary action identifiers and references,
// so keep it closed until a specific action has a dedicated verifier.
export async function POST() {
  return NextResponse.json(
    { error: 'Trust awards are issued only for server-verified actions.' },
    { status: 403 },
  )
}

// GET /api/trust/action — list available actions and which ones this user has completed
export async function GET() {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { data: completed } = await supabase
      .from('trust_ledger')
      .select('type')
      .eq('user_id', user.id)

    const completedTypes = new Set((completed ?? []).map((e: { type: string }) => e.type))

    const actions = Object.entries(TRUST_ACTIONS).map(([key, def]) => ({
      key,
      amount: def.amount,
      label: def.label,
      repeatable: def.repeatable ?? false,
      done: !def.repeatable && completedTypes.has(key),
    }))

    return NextResponse.json({ actions })
  } catch (err) {
    console.error('[GET /api/trust/action]', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
