'use client'

import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'

function getHashParams() {
  if (typeof window === 'undefined') return new URLSearchParams()
  const raw = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash
  return new URLSearchParams(raw)
}

function isProfileIncomplete(profile: Record<string, unknown> | null | undefined) {
  if (!profile) return true
  return profile.onboarding_complete !== true
}

function AuthSessionInner() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [message, setMessage] = useState('Securing your FreeTrust session…')

  useEffect(() => {
    let cancelled = false
    const supabase = createClient()
    const requestedNext = searchParams.get('next') || '/feed'
    const next = requestedNext.startsWith('/') && !requestedNext.startsWith('//') ? requestedNext : '/feed'

    async function finish() {
      try {
        const isBusinessDestination = next.startsWith('/organisations/new')
        const hash = getHashParams()
        const accessToken = hash.get('access_token')
        const refreshToken = hash.get('refresh_token')

        if (accessToken && refreshToken) {
          setMessage('Restoring your sign-in…')
          const { error } = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          })
          if (error) throw error
          // Remove tokens from the visible URL after the browser client stores
          // them in Supabase SSR cookies/local storage.
          window.history.replaceState(null, '', `/auth/session?next=${encodeURIComponent(next)}`)
        }

        const { data: { session } } = await supabase.auth.getSession()
        if (!session?.user) {
          router.replace('/login?error=auth_callback_failed')
          return
        }

        setMessage('Preparing your FreeTrust welcome…')
        // Idempotent: awards/corrects the welcome Trust grant when needed and
        // no-ops for existing users. This covers implicit-fragment callbacks
        // that bypass the server /auth/callback code path.
        const bonus = await fetch('/api/auth/signup-bonus', { method: 'POST', cache: 'no-store' })
          .then(res => res.ok ? res.json() : null)
          .catch(() => null) as { issued?: boolean; topup?: number } | null
        const firstSignupBonusIssued = bonus?.issued === true && typeof bonus.topup !== 'number'

        let destination = next
        try {
          const res = await fetch('/api/profile', { cache: 'no-store' })
          if (res.ok) {
            const data = await res.json() as { profile?: Record<string, unknown> | null }
            const requestedOnboardingNext = next.startsWith('/onboarding') ? new URL(next, window.location.origin).searchParams.get('next') : null
            const hasAgentContinuation = typeof requestedOnboardingNext === 'string' && requestedOnboardingNext.startsWith('/agents') && !requestedOnboardingNext.startsWith('//')
            if (!isBusinessDestination && firstSignupBonusIssued && isProfileIncomplete(data.profile)) destination = hasAgentContinuation ? next : '/onboarding?welcome=1'
          } else if (res.status === 404) {
            const requestedOnboardingNext = next.startsWith('/onboarding') ? new URL(next, window.location.origin).searchParams.get('next') : null
            const hasAgentContinuation = typeof requestedOnboardingNext === 'string' && requestedOnboardingNext.startsWith('/agents') && !requestedOnboardingNext.startsWith('//')
            if (!isBusinessDestination && firstSignupBonusIssued) destination = hasAgentContinuation ? next : '/onboarding?welcome=1'
          }
        } catch {
          // Non-fatal — if the profile check fails, continue to the intended route.
        }

        if (!cancelled) router.replace(destination)
      } catch (err) {
        console.error('[auth/session] handoff failed:', err)
        if (!cancelled) router.replace('/login?error=auth_callback_failed')
      }
    }

    void finish()
    return () => { cancelled = true }
  }, [router, searchParams])

  return (
    <div className="auth-session-page" style={{ minHeight: '100vh', background: 'var(--session-bg)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ width: '100%', maxWidth: 420, background: 'var(--session-card-bg)', border: '1px solid var(--session-card-border)', borderRadius: 22, padding: 28, textAlign: 'center', boxShadow: 'var(--session-card-shadow)' }}>
        <div style={{ width: 44, height: 44, borderRadius: 14, margin: '0 auto 18px', background: 'var(--session-brand)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--session-mark-color)', fontWeight: 900 }}>FT</div>
        <h1 style={{ margin: '0 0 8px', color: 'var(--session-title)', fontSize: 22, fontWeight: 850 }}>Signing you in</h1>
        <p style={{ margin: 0, color: 'var(--ft-text-secondary)', fontSize: 15, lineHeight: 1.55 }}>{message}</p>
      </div>
    </div>
  )
}

export default function AuthSessionPage() {
  return (
    <>
      <style>{`
        .auth-session-page {
          --session-bg: #0a0f1e;
          --session-card-bg: rgba(15,23,42,0.92);
          --session-card-border: rgba(0,194,203,0.22);
          --session-card-shadow: 0 24px 60px rgba(0,0,0,0.45);
          --session-brand: linear-gradient(135deg,#00c2cb,var(--ft-accent));
          --session-mark-color: #0a0f1e;
          --session-title: #fff;
        }
        [data-theme="light"] .auth-session-page {
          --session-bg: #f8fbff;
          --session-card-bg: #fff;
          --session-card-border: #bfdbfe;
          --session-card-shadow: 0 18px 48px rgba(15,23,42,0.10);
          --session-brand: linear-gradient(135deg,#38bdf8,#0284c7);
          --session-mark-color: #0f172a;
          --session-title: #0f172a;
        }
      `}</style>
      <Suspense fallback={
        <div className="auth-session-page" style={{ minHeight: '100vh', background: 'var(--session-bg)', color: 'var(--ft-text-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif' }}>
          Securing your FreeTrust session…
        </div>
      }>
        <AuthSessionInner />
      </Suspense>
    </>
  )
}
