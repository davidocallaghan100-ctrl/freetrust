export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { TRUST_REWARDS, TRUST_LEDGER_TYPES } from '@/lib/trust/rewards'
import { sendEmail } from '@/lib/email/send'
import { insertNotification } from '@/lib/notifications/insert'

// POST /api/auth/signup-bonus — issue the welcome bonus (idempotent)
//
// The amount is read from TRUST_REWARDS.SIGNUP_BONUS (currently ₮200).
// This file previously hardcoded `25` in ~10 places, which meant new
// members received ₮25 even though the catalogue said ₮200. That bug
// is fixed here — every amount is read from the single source of
// truth in lib/trust/rewards.ts.
//
// Grant policy:
//
//   CASE A — existing signup grants already total the canonical amount.
//            Return issued=false with the current balance.
//
//   CASE B — existing or partial wallet state needs reconciliation. Never
//            top up historical grants from a member-callable endpoint.
//
//   CASE C — a rollout-eligible account with no wallet or signup grant gets
//            the full canonical amount through the atomic claim RPC.
//
// In every success path the response includes `amount` so the frontend
// toast can render the correct number instead of a hardcoded string.
// Every write uses the service-role-only atomic claim RPC.
export async function POST() {
  const expectedAmount = TRUST_REWARDS.SIGNUP_BONUS
  try {
    const authClient = await createClient()
    const { data: { user }, error: authError } = await authClient.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const admin = createAdminClient()

    // The database owns the cutoff and verifies auth.users.created_at. Do not
    // let a browser-supplied timestamp or metadata field decide eligibility.
    const { data: signupEligible, error: eligibilityError } = await admin.rpc(
      'signup_bonus_is_eligible',
      { p_user_id: user.id },
    )
    if (eligibilityError) {
      console.error('[signup-bonus] could not verify rollout eligibility:', {
        code: eligibilityError.code,
        message: eligibilityError.message,
      })
      return NextResponse.json(
        { error: 'Could not verify signup bonus eligibility', issued: false },
        { status: 503 },
      )
    }
    if (signupEligible !== true) {
      return NextResponse.json(
        { error: 'This account is not eligible for the signup bonus', issued: false, reason: 'ineligible' },
        { status: 403 },
      )
    }

    // Look up the current balance and all historical signup grants so
    // incomplete or inconsistent state fails closed for manual review.
    const [balanceRes, grantsRes] = await Promise.all([
      admin
        .from('trust_balances')
        .select('balance, lifetime')
        .eq('user_id', user.id)
        .maybeSingle(),
      admin
        .from('trust_ledger')
        .select('amount')
        .eq('user_id', user.id)
        .in('type', [
          TRUST_LEDGER_TYPES.SIGNUP_BONUS,
          'signup_bonus_topup',
        ]),
    ])

    if (balanceRes.error || grantsRes.error) {
      console.error('[signup-bonus] could not verify existing grant state:', {
        balanceError: balanceRes.error,
        grantsError: grantsRes.error,
      })
      return NextResponse.json(
        { error: 'Could not verify signup bonus status' },
        { status: 503 },
      )
    }

    const existingBalance = balanceRes.data
    const grantTotal = (grantsRes.data ?? []).reduce(
      (sum, row) => sum + Number(row.amount ?? 0),
      0,
    )

    if (!existingBalance && (grantsRes.data?.length ?? 0) > 0) {
      console.error('[signup-bonus] signup ledger rows exist without a balance; reconciliation required', {
        userId: user.id,
        grantTotal,
      })
      return NextResponse.json(
        { error: 'Signup bonus state needs reconciliation' },
        { status: 503 },
      )
    }

    // ── CASE A: already fully granted ──────────────────────────────────
    if (existingBalance && grantTotal >= expectedAmount) {
      return NextResponse.json({
        issued:         false,
        amount:         expectedAmount,
        balance:        existingBalance.balance  ?? 0,
        lifetime:       existingBalance.lifetime ?? 0,
        already_issued: true,
        message:        'Signup bonus already issued',
      })
    }

    // Any other existing-wallet state needs manual review. Never top up or
    // repair historical signup grants through this member-callable endpoint.
    if (existingBalance) {
      console.warn('[signup-bonus] existing wallet has no verified full signup grant; manual review required', {
        userId: user.id,
        grantTotal,
      })
      return NextResponse.json(
        { error: 'Signup bonus status requires review', issued: false, reason: 'manual_review' },
        { status: 409 },
      )
    }

    // ── CASE C: first-time, rollout-eligible grant ─────────────────────
    const description = `Welcome to FreeTrust! Here are your first ₮${expectedAmount} Trust tokens.`
    const { data: signupIssued, error: rpcError } = await admin.rpc('issue_trust_once', {
      p_claim_key: `signup-bonus:v1:${user.id}:${expectedAmount}`,
      p_user_id:   user.id,
      p_amount:    expectedAmount,
      p_type:      TRUST_LEDGER_TYPES.SIGNUP_BONUS,
      p_ref:       null,
      p_desc:      description,
    })

    if (!rpcError && signupIssued === true) {
      // Verify the ledger entry was actually written with the correct
      // amount. If it isn't, log a loud warning — the next bug report
      // can grep Vercel logs for '[signup-bonus] AMOUNT MISMATCH' and
      // immediately know what happened.
      const [{ data: ledgerCheck }, { data: balanceData }] = await Promise.all([
        admin
          .from('trust_ledger')
          .select('amount')
          .eq('user_id', user.id)
          .eq('type', TRUST_LEDGER_TYPES.SIGNUP_BONUS)
          .limit(1),
        admin
          .from('trust_balances')
          .select('balance, lifetime')
          .eq('user_id', user.id)
          .maybeSingle(),
      ])
      const ledgerAmount = Number(ledgerCheck?.[0]?.amount ?? 0)
      if (ledgerAmount !== expectedAmount) {
        console.error(
          `[signup-bonus] AMOUNT MISMATCH for user ${user.id}: ` +
          `ledger has ₮${ledgerAmount}, expected ₮${expectedAmount}`,
        )
      }

      // Fire the welcome email (non-blocking). sendEmail swallows
      // its own errors so a Resend outage can't crash the signup
      // flow — the bonus has already been credited, email is a
      // nice-to-have on top. Only fires for the successful atomic grant.
      void sendEmail({
        type:    'welcome',
        userId:  user.id,
        payload: { amount: expectedAmount },
      }).catch(err => {
        console.error('[signup-bonus] welcome email dispatch threw:', err)
      })

      // Fire-and-forget — don't block the signup response on notification insert
      void insertNotification({
        userId: user.id,
        type: 'welcome',
        title: 'Welcome to FreeTrust! 🎉',
        body: `₮${expectedAmount} TrustCoins added to your wallet. Explore the marketplace to start earning more.`,
        link: '/wallet',
      }).catch(e => console.error('[signup-bonus] welcome notification failed:', e))

      return NextResponse.json({
        issued:   true,
        amount:   expectedAmount,
        balance:  balanceData?.balance  ?? expectedAmount,
        lifetime: balanceData?.lifetime ?? expectedAmount,
        message:  `Welcome to FreeTrust! You've received ₮${expectedAmount} to get started`,
      })
    }

    if (rpcError) {
      console.error('[signup-bonus] issue_trust_once RPC failed:', {
        code: rpcError.code,
        message: rpcError.message,
        details: rpcError.details,
        hint: rpcError.hint,
      })
      return NextResponse.json(
        { error: 'Could not award signup bonus', issued: false },
        { status: 500 },
      )
    }

    if (signupIssued === false) {
      const { data: currentBalance, error: currentBalanceError } = await admin
        .from('trust_balances')
        .select('balance, lifetime')
        .eq('user_id', user.id)
        .maybeSingle()
      if (currentBalanceError) {
        console.error('[signup-bonus] could not verify balance after duplicate claim:', currentBalanceError)
        return NextResponse.json(
          { error: 'Could not verify signup bonus status', issued: false },
          { status: 503 },
        )
      }
      return NextResponse.json({
        issued: false,
        amount: 0,
        balance: currentBalance?.balance ?? 0,
        lifetime: currentBalance?.lifetime ?? 0,
        already_issued: true,
        message: 'Signup bonus already issued',
      })
    }

    console.error('[signup-bonus] issue_trust_once returned an unexpected result', {
      userId: user.id,
      signupIssued,
    })
    return NextResponse.json(
      { error: 'Could not confirm signup bonus result', issued: false },
      { status: 500 },
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const stack   = err instanceof Error ? err.stack   : undefined
    console.error('[signup-bonus] Unexpected error:', message, stack)
    return NextResponse.json(
      { error: `Internal server error: ${message}`, amount: expectedAmount },
      { status: 500 },
    )
  }
}
