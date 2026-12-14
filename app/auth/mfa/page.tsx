'use client'

import { Suspense, useEffect, useRef, useState, type FormEvent } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { hasKnownAuthenticatorAssurance, requiresAuthenticatorChallenge, safePostAuthRedirect } from '@/lib/auth/security'

function MfaChallengeForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = useRef(createClient()).current
  const redirectTo = safePostAuthRedirect(searchParams.get('redirect'))
  const [factorId, setFactorId] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [checking, setChecking] = useState(true)
  const [verifying, setVerifying] = useState(false)
  const [error, setError] = useState('')
  const [retryCount, setRetryCount] = useState(0)

  useEffect(() => {
    let cancelled = false

    const prepareChallenge = async () => {
      setChecking(true)
      try {
        const { data: { user }, error: userError } = await supabase.auth.getUser()
        if (userError || !user) {
          router.replace(`/login?redirect=${encodeURIComponent(redirectTo)}`)
          return
        }

        const { data: assurance, error: assuranceError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
        if (assuranceError) throw assuranceError
        if (!assurance || !hasKnownAuthenticatorAssurance(assurance.currentLevel, assurance.nextLevel)) {
          throw new Error('Authenticator assurance could not be confirmed.')
        }
        if (!requiresAuthenticatorChallenge(assurance.currentLevel, assurance.nextLevel)) {
          router.replace(redirectTo)
          router.refresh()
          return
        }

        const { data: factors, error: factorsError } = await supabase.auth.mfa.listFactors()
        if (factorsError) throw factorsError
        const activeTotp = (factors?.totp ?? []).find(factor => factor.status === 'verified')
        if (!activeTotp) {
          throw new Error('No verified authenticator app is available for this account.')
        }
        if (!cancelled) setFactorId(activeTotp.id)
      } catch {
        if (!cancelled) setError('Could not prepare your authenticator check. Please try again or sign out.')
      } finally {
        if (!cancelled) setChecking(false)
      }
    }

    void prepareChallenge()
    return () => { cancelled = true }
  }, [redirectTo, retryCount, router, supabase])

  const verifyCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!factorId || !/^\d{6}$/.test(code) || verifying) return
    setVerifying(true)
    setError('')
    try {
      const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({ factorId })
      if (challengeError || !challenge?.id) {
        setError('Could not request a new code check. Please try again.')
        return
      }

      const { error: verifyError } = await supabase.auth.mfa.verify({
        factorId,
        challengeId: challenge.id,
        code,
      })
      if (verifyError) {
        setError('That code was not correct. Check your authenticator app and try again.')
        setCode('')
        return
      }

      const { data: assurance, error: assuranceError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
      if (assuranceError || assurance.currentLevel !== 'aal2') {
        setError('Your code was accepted, but we could not confirm the secure session. Please try again.')
        setCode('')
        return
      }

      router.replace(redirectTo)
      router.refresh()
    } catch {
      setError('Could not verify that code. Please try again.')
    } finally {
      setVerifying(false)
    }
  }

  const signOut = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' })
    } finally {
      router.replace('/login')
      router.refresh()
    }
  }

  return (
    <main style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px 16px', background: 'var(--ft-bg, #0f172a)', color: 'var(--ft-text, #f1f5f9)' }}>
      <section style={{ width: '100%', maxWidth: 420, padding: '28px 22px', borderRadius: 18, background: 'var(--ft-surface, #1e293b)', border: '1px solid var(--ft-border, #334155)', boxShadow: '0 20px 52px rgba(0,0,0,0.26)' }} aria-labelledby="mfa-title">
        <div aria-hidden="true" style={{ width: 46, height: 46, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 14, marginBottom: 18, color: '#7dd3fc', background: 'rgba(56,189,248,0.12)', border: '1px solid rgba(56,189,248,0.26)', fontSize: 22 }}>🔐</div>
        <h1 id="mfa-title" style={{ margin: '0 0 8px', fontSize: 23, fontWeight: 800, letterSpacing: '-0.3px' }}>Verify it&apos;s you</h1>
        <p style={{ margin: '0 0 20px', color: 'var(--ft-text-secondary, #94a3b8)', fontSize: 14, lineHeight: 1.55 }}>
          Enter the code from your authenticator app to finish signing in.
        </p>

        {error && <div role="alert" style={{ marginBottom: 16, padding: '11px 12px', borderRadius: 9, color: '#fecaca', background: 'rgba(239,68,68,0.09)', border: '1px solid rgba(239,68,68,0.25)', fontSize: 13, lineHeight: 1.5 }}>{error}</div>}
        {!checking && error && !factorId && (
          <button type="button" onClick={() => { setError(''); setChecking(true); setRetryCount(count => count + 1) }} style={{ width: '100%', minHeight: 44, marginBottom: 12, padding: '10px 14px', borderRadius: 9, border: '1px solid #475569', background: 'transparent', color: 'var(--ft-text)', fontSize: 14, fontWeight: 700, cursor: 'pointer' }}>
            Retry security check
          </button>
        )}

        {checking ? (
          <div role="status" style={{ color: 'var(--ft-text-secondary, #94a3b8)', fontSize: 14 }}>Preparing your secure sign-in…</div>
        ) : (
          <form onSubmit={verifyCode}>
            <label htmlFor="mfa-code" style={{ display: 'block', marginBottom: 7, color: 'var(--ft-text-secondary, #cbd5e1)', fontSize: 13, fontWeight: 600 }}>6-digit code</label>
            <input
              id="mfa-code"
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              autoFocus
              value={code}
              onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              aria-describedby="mfa-code-help"
              style={{ width: '100%', minHeight: 52, padding: '12px 14px', borderRadius: 10, border: '1px solid #475569', background: 'var(--ft-bg, #0f172a)', color: 'var(--ft-text, #f1f5f9)', outline: 'none', fontSize: 20, letterSpacing: '0.28em', textAlign: 'center', boxSizing: 'border-box' }}
              disabled={!factorId || verifying}
            />
            <span id="mfa-code-help" style={{ display: 'block', marginTop: 7, color: 'var(--ft-text-tertiary, #64748b)', fontSize: 12 }}>Codes refresh every few seconds.</span>
            <button type="submit" disabled={!factorId || code.length !== 6 || verifying} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', minHeight: 48, marginTop: 18, padding: '12px 16px', border: 0, borderRadius: 11, color: '#082f49', background: 'linear-gradient(135deg,#7dd3fc,#38bdf8)', fontSize: 15, fontWeight: 800, cursor: !factorId || code.length !== 6 || verifying ? 'not-allowed' : 'pointer', opacity: !factorId || code.length !== 6 || verifying ? 0.55 : 1 }}>
              {verifying ? 'Checking code…' : 'Verify code'}
            </button>
          </form>
        )}

        <button type="button" onClick={signOut} style={{ minHeight: 44, marginTop: 12, padding: '8px 10px', border: 0, background: 'transparent', color: 'var(--ft-text-secondary, #94a3b8)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
          Sign out
        </button>
      </section>
    </main>
  )
}

export default function MfaChallengePage() {
  return (
    <Suspense fallback={<main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#0f172a', color: '#94a3b8', padding: 24 }}>Preparing your secure sign-in…</main>}>
      <MfaChallengeForm />
    </Suspense>
  )
}
