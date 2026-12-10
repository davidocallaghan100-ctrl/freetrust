import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { sendWelcomeEmail } from '@/lib/resend'
import { sendEmail } from '@/lib/email/send'
import { createAdminClient } from '@/lib/supabase/admin'
import { TRUST_REWARDS, TRUST_LEDGER_TYPES } from '@/lib/trust/rewards'

// This route handles:
// 1. Email confirmation links
// 2. OAuth provider callbacks (Google, etc.)
// Supabase redirects here after authentication
export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url)
  const code = searchParams.get('code')
  const requestedNext = searchParams.get('next') ?? '/feed'
  const next = requestedNext.startsWith('/') && !requestedNext.startsWith('//') ? requestedNext : '/feed'

  if (code) {
    const cookieStore = await cookies()
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          getAll() { return cookieStore.getAll() },
          setAll(cookiesToSet) {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          },
        },
      }
    )

    const { error } = await supabase.auth.exchangeCodeForSession(code)
    if (!error) {
      // Check if this is a new user
      try {
        const { data: { user } } = await supabase.auth.getUser()
        if (user) {
          // Every write in this branch uses the admin (service-role) client.
          // The user-session client hit RLS denial on trust_balances /
          // trust_ledger INSERT and silently swallowed the error, which is
          // exactly the bug fixed here. Admin client bypasses RLS cleanly.
          //
          // Migration 20260413000004_trust_welcome_grant.sql adds an
          // explicit INSERT policy as belt-and-braces too, but we
          // prefer the admin path so this route works even if that
          // migration hasn't been applied yet.
          const admin = createAdminClient()

          const meta = user.user_metadata ?? {}
          const signupIntent = cookieStore.get('ft_signup_intent')?.value === 'business' || meta.account_type === 'business'
            ? 'business'
            : 'individual'
          const requestedOnboardingNext = next.startsWith('/onboarding')
            ? new URL(next, origin).searchParams.get('next')
            : null
          const hasAgentContinuation = typeof requestedOnboardingNext === 'string'
            && requestedOnboardingNext.startsWith('/agents')
            && !requestedOnboardingNext.startsWith('//')
          const postSignupDestination = hasAgentContinuation && signupIntent === 'individual'
            ? next
            : signupIntent === 'business'
            ? '/organisations/new?welcome=1'
            : '/onboarding?welcome=1'
          const fullName = typeof (meta.full_name ?? meta.name) === 'string'
            ? String(meta.full_name ?? meta.name).trim()
            : ''
          const avatarUrl = typeof (meta.avatar_url ?? meta.picture) === 'string'
            ? String(meta.avatar_url ?? meta.picture).trim()
            : ''
          const nameParts = fullName.split(/\s+/).filter(Boolean)
          const firstName = typeof meta.first_name === 'string' && meta.first_name.trim()
            ? meta.first_name.trim()
            : nameParts[0] ?? ''
          const lastName = typeof meta.last_name === 'string' && meta.last_name.trim()
            ? meta.last_name.trim()
            : nameParts.slice(1).join(' ')

          const { data: existingProfile, error: profileReadError } = await admin
            .from('profiles')
            .select('id,email,full_name,first_name,last_name,avatar_url,onboarding_complete')
            .eq('id', user.id)
            .maybeSingle()

          if (profileReadError) {
            console.error('[auth/callback] Profile read error:', profileReadError)
          }

          // OAuth users must have a profile row before they reach protected UI.
          // The DB trigger normally creates it, but this repair keeps Google/Apple
          // signups from bouncing back to login or landing on a sparse profile.
          try {
            if (!existingProfile) {
              await admin.from('profiles').upsert({
                id: user.id,
                email: user.email ?? null,
                first_name: firstName || null,
                last_name: lastName || null,
                full_name: fullName || user.email?.split('@')[0] || null,
                avatar_url: avatarUrl || null,
                onboarding_complete: false,
                updated_at: new Date().toISOString(),
              }, { onConflict: 'id' })
            } else {
              const profileUpdates: Record<string, unknown> = { updated_at: new Date().toISOString() }
              if (!existingProfile.email && user.email) profileUpdates.email = user.email
              if (!existingProfile.full_name && fullName) profileUpdates.full_name = fullName
              if (!existingProfile.first_name && firstName) profileUpdates.first_name = firstName
              if (!existingProfile.last_name && lastName) profileUpdates.last_name = lastName
              if (!existingProfile.avatar_url && avatarUrl) profileUpdates.avatar_url = avatarUrl
              if (Object.keys(profileUpdates).length > 1) {
                await admin.from('profiles').update(profileUpdates).eq('id', user.id)
              }
            }
            if (signupIntent === 'business') {
              const { error: accountTypeError } = await admin
                .from('profiles')
                .update({ account_type: 'business' })
                .eq('id', user.id)
              if (accountTypeError) console.error('[auth/callback] business account_type sync error:', accountTypeError.message)
            }
          } catch (err) {
            console.error('[auth/callback] Profile upsert/sync error:', err)
          }

          // Determine "new user" by whether a signup bonus has already been issued.
          // Time-based checks (e.g. 60s) fail for email signups — users typically
          // take 1–5+ minutes to confirm their email, blowing past any short window.
          const { data: existingBalance, error: existingBalanceError } = await admin
            .from('trust_balances')
            .select('user_id')
            .eq('user_id', user.id)
            .maybeSingle()
          const { data: signupEligible, error: signupEligibilityError } = await admin.rpc(
            'signup_bonus_is_eligible',
            { p_user_id: user.id },
          )
          if (signupEligibilityError) {
            console.error('[auth/callback] Could not verify signup eligibility; no automatic award:', {
              code: signupEligibilityError.code,
              message: signupEligibilityError.message,
            })
          }
          const isNewUser = !existingBalance && !existingBalanceError
          const mayIssueSignupBonus = !signupEligibilityError && signupEligible === true
          if (!signupEligibilityError && signupEligible !== true) {
            console.info('[auth/callback] Account predates the signup-bonus rollout; no signup award:', user.id)
          }

          if (isNewUser) {
            // Keep onboarding side effects independent of Trust eligibility:
            // older accounts can still finish referral/badge/welcome handling,
            // but the database cutoff must approve any automatic ₮200 grant.
            if (mayIssueSignupBonus) {
              // The stable claim key is authoritative when this callback races
              // /api/auth/signup-bonus. Amount comes from the shared schedule.
              const signupAmount = TRUST_REWARDS.SIGNUP_BONUS
              const signupDescription = `Welcome to FreeTrust! Founding Member bonus (₮${signupAmount}).`
              const { data: priorSignupGrants, error: priorSignupGrantsError } = await admin
                .from('trust_ledger')
                .select('id')
                .eq('user_id', user.id)
                .in('type', [TRUST_LEDGER_TYPES.SIGNUP_BONUS, 'signup_bonus_topup'])
                .limit(1)

              if (priorSignupGrantsError) {
                console.error('[auth/callback] Could not verify historical signup grant; no automatic award:', {
                  ledgerReadFailed: true,
                })
              } else if (priorSignupGrants?.length) {
                console.warn('[auth/callback] Historical signup grant exists without a balance row; reconciliation required:', user.id)
              } else {
                try {
                  const { data: signupIssued, error: rpcError } = await admin.rpc('issue_trust_once', {
                    p_claim_key: `signup-bonus:v1:${user.id}:${signupAmount}`,
                    p_user_id:   user.id,
                    p_amount:    signupAmount,
                    p_type:      TRUST_LEDGER_TYPES.SIGNUP_BONUS,
                    p_ref:       null,
                    p_desc:      signupDescription,
                  })
                  if (rpcError) {
                    // Do not fall back to split direct writes: the signup-bonus
                    // endpoint can retry this same stable claim after sign-in.
                    console.error('[auth/callback] issue_trust_once RPC failed; signup bonus can be retried:', {
                      code:    rpcError.code,
                      message: rpcError.message,
                      details: rpcError.details,
                      hint:    rpcError.hint,
                    })
                  } else if (signupIssued !== true && signupIssued !== false) {
                    console.error('[auth/callback] issue_trust_once returned unexpected result:', signupIssued)
                  }
                } catch (err) {
                  const message = err instanceof Error ? err.message : String(err)
                  console.error('[auth/callback] Trust bonus unexpected error — continuing:', message)
                }
              }
            }

            // Award founding member badge
            try {
              await supabase.from('user_badges').insert({
                user_id: user.id,
                badge_slug: 'founding_member',
                awarded_at: new Date().toISOString(),
              })
            } catch {
              // table may not exist yet — ignore
            }

            // Link referral if a referral code cookie is present
            try {
              const refCode = cookieStore.get('ft_ref')?.value
              if (refCode) {
                const code = refCode.toUpperCase().trim()
                // Look up referrer by code
                const { data: referrer } = await supabase
                  .from('profiles')
                  .select('id')
                  .eq('referral_code', code)
                  .maybeSingle()

                if (referrer && referrer.id !== user.id) {
                  // Check we haven't already created a referral for this user
                  const { data: existing } = await supabase
                    .from('referrals')
                    .select('id')
                    .eq('referred_id', user.id)
                    .maybeSingle()

                  if (!existing) {
                    await supabase.from('referrals').insert({
                      referrer_id: referrer.id,
                      referred_id: user.id,
                      status: 'pending',
                      reward_credited: false,
                      reward_amount: 50,
                    })
                    await supabase
                      .from('profiles')
                      .update({ referred_by: referrer.id })
                      .eq('id', user.id)
                    await supabase.from('notifications').insert({
                      user_id: referrer.id,
                      type: 'referral',
                      title: '🎉 New referral!',
                      body: 'Someone joined FreeTrust using your referral link. Once they complete their first transaction, you\'ll earn ₮50 trust.',
                      link: '/settings?tab=referral',
                    })
                    // Email the referrer (preference-checked)
                    sendEmail({ type: 'referral_joined', userId: referrer.id }).catch(() => {})
                  }
                }
                // Clear the cookie — referral has been processed
                cookieStore.set('ft_ref', '', { maxAge: 0, path: '/' })
              }
            } catch (err) {
              console.error('[auth/callback] Referral link error:', err)
            }

            // Send welcome email via Resend
            try {
              const name = user.user_metadata?.full_name || user.user_metadata?.name || 'there'
              const email = user.email
              if (email) {
                await sendWelcomeEmail(email, name)
              }
            } catch (err) {
              console.error('[auth/callback] Failed to send welcome email:', err)
            }

            cookieStore.set('ft_signup_intent', '', { maxAge: 0, path: '/' })
            return NextResponse.redirect(`${origin}${postSignupDestination}`)
          }

          // Do not force existing users back through onboarding during login.
          // If their profile still needs details, AppShell shows a lightweight
          // profile-completion nudge after login instead of replaying signup.
        }
      } catch (err) {
        console.error('[auth/callback] Post-auth processing error:', err)
      }

      cookieStore.set('ft_signup_intent', '', { maxAge: 0, path: '/' })
      return NextResponse.redirect(`${origin}${next}`)
    }
    console.error('[auth/callback] exchangeCodeForSession error:', error)
  }

  // Some Supabase email/OAuth providers can land here with the auth tokens in
  // the URL fragment (`#access_token=...`) instead of a `?code=` query param.
  // The fragment is never sent to the server, but browsers preserve it across a
  // redirect when the Location has no fragment, so send the user to a client
  // handoff page that can store the session before routing onward.
  return NextResponse.redirect(`${origin}/auth/session?next=${encodeURIComponent(next)}`)
}
