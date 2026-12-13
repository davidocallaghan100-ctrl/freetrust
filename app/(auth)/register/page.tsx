'use client'

import { useState, useEffect, type ReactNode } from 'react'
import Link from 'next/link'
import Image from 'next/image'
import { createClient } from '@/lib/supabase/client'
import { useRouter } from 'next/navigation'
import { detectInAppBrowser, type InAppBrowserInfo } from '@/lib/auth/in-app-browser'
import OpenInBrowserModal from '@/components/OpenInBrowserModal'
import { useNativePlatform } from '@/lib/nativeApp'

type OAuthProvider = 'apple' | 'google' | 'facebook' | 'linkedin_oidc'

const OAUTH_PROVIDERS: Array<{
  provider: OAuthProvider
  label: string
  icon: ReactNode
  queryParams?: Record<string, string>
  enabled?: boolean
}> = [
  {
    provider: 'apple',
    label: 'Continue with Apple',
    icon: <span style={{ fontSize: 19, lineHeight: 1 }}></span>,
  },
  {
    provider: 'google',
    label: 'Continue with Google',
    icon: (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
        <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
        <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" fill="#FBBC05"/>
        <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
      </svg>
    ),
    queryParams: { prompt: 'select_account', access_type: 'offline' },
  },
  {
    provider: 'facebook',
    label: 'Continue with Facebook',
    icon: <span aria-hidden="true" style={{ color: '#1877F2', fontSize: 18, fontWeight: 800, lineHeight: 1 }}>f</span>,
    enabled: process.env.NEXT_PUBLIC_ENABLE_FACEBOOK_OAUTH === 'true',
  },
  {
    provider: 'linkedin_oidc',
    label: 'Continue with LinkedIn',
    icon: <span aria-hidden="true" style={{ color: '#0A66C2', fontSize: 14, fontWeight: 800, lineHeight: 1 }}>in</span>,
    enabled: process.env.NEXT_PUBLIC_ENABLE_LINKEDIN_OIDC === 'true',
  },
]

const VISIBLE_OAUTH_PROVIDERS = OAUTH_PROVIDERS.filter(({ enabled = true }) => enabled)

export default function RegisterPage() {
  const router = useRouter()
  const supabase = createClient()
  const nativePlatform = useNativePlatform()
  const isNativeApp = nativePlatform !== null && nativePlatform !== 'web'
  const visibleOauthProviders = isNativeApp ? [] : VISIBLE_OAUTH_PROVIDERS
  const [signupIntent, setSignupIntent] = useState<'individual' | 'business'>('individual')
  const [agentReturnPath, setAgentReturnPath] = useState<string | null>(null)

  // Re-stamp the ft_ref cookie from the ?ref= URL param if it's present.
  // This recovers referral attribution when the user opens the confirmation
  // email link in a different tab/session (where the original cookie is gone).
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search)
      const ref = params.get('ref')
      const intent = (params.get('type') || params.get('account_type') || params.get('intent') || '').toLowerCase()
      const requestedNext = params.get('next') || ''
      const requestedAgent = params.get('agent') || 'generalResearch'
      const requestedPrompt = params.get('prompt')?.trim() || ''
      if (requestedNext === '/agents?resume=1' || requestedNext === '/agents') {
        const agentParams = new URLSearchParams({ agent: requestedAgent, ...(requestedPrompt ? { prompt: requestedPrompt.slice(0, 2_000) } : { resume: '1' }) })
        setAgentReturnPath(`/agents?${agentParams.toString()}`)
      }
      if (intent === 'business' || intent === 'organisation' || intent === 'organization') {
        setSignupIntent('business')
        localStorage.setItem('ft_signup_intent', 'business')
        document.cookie = `ft_signup_intent=business; max-age=${30 * 60}; path=/; samesite=lax${window.location.protocol === 'https:' ? '; secure' : ''}`
      }
      if (ref) {
        const code = ref.toUpperCase().trim()
        // Cookie — 30 days, read by auth/callback server-side
        document.cookie = `ft_ref=${code}; max-age=${30 * 24 * 60 * 60}; path=/; samesite=lax${window.location.protocol === 'https:' ? '; secure' : ''}`
        // localStorage backup — read by onboarding page client-side
        localStorage.setItem('ft_ref', code)
      }
    } catch {
      // Non-fatal — cookie/localStorage may be blocked (e.g. private browsing)
    }
  }, [])

  const setIntent = (intent: 'individual' | 'business') => {
    setSignupIntent(intent)
    try {
      if (intent === 'business') {
        localStorage.setItem('ft_signup_intent', 'business')
        document.cookie = `ft_signup_intent=business; max-age=${30 * 60}; path=/; samesite=lax${window.location.protocol === 'https:' ? '; secure' : ''}`
      } else {
        localStorage.removeItem('ft_signup_intent')
        document.cookie = `ft_signup_intent=; max-age=0; path=/; samesite=lax${window.location.protocol === 'https:' ? '; secure' : ''}`
      }
    } catch {
      // Non-fatal: auth metadata and the callback next URL still carry intent.
    }
  }

  const onboardingDestination = signupIntent === 'business'
    ? '/organisations/new?welcome=1'
    : '/onboarding?welcome=1'
  const postSignupDestination = agentReturnPath && signupIntent === 'individual'
    ? `/onboarding?welcome=1&next=${encodeURIComponent(agentReturnPath)}`
    : onboardingDestination
  const encodedOnboardingDestination = encodeURIComponent(postSignupDestination)

  const [form, setForm] = useState({ full_name: '', email: '', password: '', website_url: '' })
  const [loading, setLoading] = useState(false)
  const [oauthLoading, setOauthLoading] = useState<OAuthProvider | null>(null)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)
  // True when signUp returned without a session — user must click the link in
  // their confirmation email to activate the account. We show a distinct UI
  // for this case and DON'T auto-redirect to a protected route (which is gated by
  // middleware and would bounce the user back to /login).
  const [needsConfirmation, setNeedsConfirmation] = useState(false)
  const [confirmationEmail, setConfirmationEmail] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [trustToast, setTrustToast] = useState(false)
  const [inAppInfo, setInAppInfo] = useState<InAppBrowserInfo | null>(null)

  // Auto-redirect to onboarding after success — ONLY when we have a session.
  // With email confirmation enabled, signUp returns session=null and we show
  // the confirmation UI instead.
  useEffect(() => {
    if (!success || needsConfirmation) return
    const t = setTimeout(() => router.push(onboardingDestination), 1500)
    return () => clearTimeout(t)
  }, [success, needsConfirmation, router, onboardingDestination])

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm({ ...form, [e.target.name]: e.target.value })
    setError('')
  }

  const issueSignupBonus = async () => {
    try {
      const res = await fetch('/api/auth/signup-bonus', { method: 'POST' })
      const data = await res.json().catch(() => ({})) as {
        issued?: boolean
        balance?: number
        error?: string
        detail?: { code?: string | null; message?: string | null; hint?: string | null }
      }
      if (!res.ok) {
        // Log the full server response so future zero-coin bugs are
        // diagnosable from the browser console instead of being silent.
        // This was the original root cause of the production trust
        // bug — the old catch {} swallowed everything.
        console.error('[register] signup-bonus failed:', res.status, data)
        return
      }
      if (data.issued) {
        setTrustToast(true)
        setTimeout(() => setTrustToast(false), 4000)
      } else {
        // issued=false usually means "already awarded" (idempotent
        // replay). Log for visibility but no UI noise.
        console.log('[register] signup-bonus already issued, balance:', data.balance)
      }
    } catch (err) {
      // Network error — still non-fatal to signup itself, but log so
      // we can see it in the browser console. Used to be silent.
      console.error('[register] signup-bonus network error:', err)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    const fullName = form.full_name.trim()
    const nameParts = fullName.split(/\s+/).filter(Boolean)
    const email = form.email.trim()
    if (nameParts.length < 2) { setError('Please enter your full name.'); return }
    if (!email) { setError('Please enter your email address.'); return }
    if (!form.password) { setError('Please choose a password.'); return }
    if (form.password.length < 8) { setError('Please use at least 8 characters for your password.'); return }

    // Quiet honeypot check; keep the field hidden from normal visitors.
    if (form.website_url) {
      // Silently discard the submission without exposing the check.
      setSuccess(true)
      return
    }
    setLoading(true)
    try {
      const firstName = nameParts[0]
      const lastName = nameParts.slice(1).join(' ')
      const { data: signUpData, error } = await supabase.auth.signUp({
        email,
        password: form.password,
        options: {
          // handle_new_user() reads the name fields from raw_user_meta_data.
          // account_type preserves whether this signup should continue into
          // member-profile onboarding or organisation creation.
          data: { first_name: firstName, last_name: lastName, full_name: fullName, account_type: signupIntent },
          emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodedOnboardingDestination}`,
        },
      })
      if (error) {
        // Surface the full Supabase error object in DevTools so the next
        // debug cycle shows exactly what Postgres/trigger said. The friendly
        // messages below are for the user — the console.error is for us.
        console.error('[register] supabase.signUp error:', {
          message: error.message,
          status: (error as unknown as { status?: number }).status,
          code: (error as unknown as { code?: string }).code,
          name: error.name,
          raw: error,
        })

        const msg = error.message || ''
        if (msg.includes('already registered') || msg.includes('User already registered') || msg.includes('already been registered')) {
          throw new Error('An account with this email already exists. Try signing in instead.')
        }
        if (msg.includes('rate limit') || msg.includes('over_email_send_rate_limit')) {
          throw new Error('Too many attempts. Please wait a minute and try again.')
        }
        if (msg.includes('Database error') || msg.includes('unexpected_failure')) {
          // A trigger is failing during profile creation. Show the friendly
          // message but also print the actual cause to the console for
          // the developer to see. The defensive triggers in
          // supabase/migrations/20260412_signup_defensive.sql should prevent
          // this from ever happening — if you're seeing this, run that
          // migration in the Supabase SQL editor.
          console.error('[register] Database error during signup — likely a trigger failure. Run supabase/migrations/20260412_signup_defensive.sql to install the self-healing trigger.')
          throw new Error('We\'re setting things up — please try again in a moment.')
        }
        throw new Error(msg || 'Something went wrong. Please try again.')
      }

      // Supabase anti-enumeration: for an already-registered email, signUp
      // can silently return success with an empty identities array instead
      // of an error. Detect that here so the user isn't left thinking they
      // created a new account.
      const identities = (signUpData.user as any)?.identities
      if (signUpData.user && Array.isArray(identities) && identities.length === 0) {
        throw new Error('An account with this email already exists. Try signing in instead.')
      }

      // Branch on whether signUp returned a live session:
      //   - session present  → email confirmation disabled; auto-sign-in.
      //     Award the ₮200 bonus now and redirect to onboarding (handled by
      //     the useEffect via setSuccess(true)).
      //   - session missing  → email confirmation required. Show the
      //     "check your email" UI and DON'T call the bonus route (it would
      //     401 since there's no session); the auth/callback route awards
      //     the bonus after the user clicks the confirmation link.
      if (signUpData.session) {
        void issueSignupBonus()
        setSuccess(true)
      } else {
        setConfirmationEmail(email)
        setNeedsConfirmation(true)
        setSuccess(true)
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  const handleOAuthSignup = async (provider: OAuthProvider, queryParams?: Record<string, string>) => {
    // Google returns Error 403: disallowed_useragent inside WebViews.
    // Detect the in-app browser BEFORE starting OAuth and show an
    // instructional modal instead — no code change makes OAuth work
    // inside Facebook/Instagram/TikTok/etc. in-app browsers.
    if (provider === 'google') {
      const info = detectInAppBrowser()
      if (!isNativeApp && info.isInApp) {
        console.warn('[register] blocked Google OAuth — in-app browser detected:', info.browserName)
        setInAppInfo(info)
        return
      }
    }

    setError('')
    setOauthLoading(provider)
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider,
        options: {
          redirectTo: `${window.location.origin}/auth/callback?next=${encodedOnboardingDestination}`,
          ...(queryParams ? { queryParams } : {}),
          // Explicit default — Supabase performs the window.location.href
          // navigation internally. We could set this to true to get the
          // URL back and navigate ourselves, but the default works fine
          // for normal browsers.
          skipBrowserRedirect: false,
        },
      })
      if (error) {
        console.error(`[register] ${provider} OAuth error:`, error)
        setError(error.message || 'Social sign-in failed. Please try again.')
        setOauthLoading(null)
      }
      // If no error, Supabase has already navigated away — nothing more to do
    } catch (err) {
      console.error(`[register] ${provider} OAuth threw:`, err)
      const msg = err instanceof Error ? err.message : 'Social sign-in failed'
      setError(msg)
      setOauthLoading(null)
    }
  }

  return (
    <>
      <style>{`
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
        .auth-page {
          min-height: 100vh;
          padding: 0 28px 36px;
          background: #f7faff;
          color: #102142;
          position: relative;
          overflow-x: hidden;
          font-family: inherit;
        }
        .signup-header {
          max-width: 1320px;
          min-height: 78px;
          margin: 0 auto;
          display: grid;
          grid-template-columns: auto 1fr auto;
          align-items: center;
          gap: 30px;
          border-bottom: 1px solid #e8edf5;
        }
        .auth-logo {
          display: flex;
          align-items: center;
          gap: 9px;
          text-decoration: none;
          white-space: nowrap;
        }
        .auth-logo-mark {
          width: 40px;
          height: 40px;
          border-radius: 10px;
          display: block;
          object-fit: contain;
          flex-shrink: 0;
          filter: drop-shadow(0 3px 8px rgba(20,100,220,0.14));
        }
        .auth-logo-text { font-size: 19px; font-weight: 800; color: #122449; letter-spacing: -0.35px; }
        .auth-logo-text span { color: #0b6be8; }
        .signup-nav { display: flex; align-items: center; justify-content: center; gap: 30px; }
        .signup-nav a { color: #52617b; font-size: 14px; font-weight: 550; transition: color 0.15s; }
        .signup-nav a:hover { color: #0b67df; }
        .signup-header-actions { display: flex; align-items: center; gap: 12px; }
        .signup-header-hint { color: #64728a; font-size: 13px; white-space: nowrap; }
        .header-login {
          display: inline-flex;
          min-height: 42px;
          align-items: center;
          justify-content: center;
          padding: 0 18px;
          color: #0a5fce;
          background: #fff;
          border: 1px solid #b7c9e5;
          border-radius: 999px;
          font-size: 14px;
          font-weight: 650;
          text-decoration: none;
          transition: background 0.15s, border-color 0.15s;
        }
        .header-login:hover { background: #f1f7ff; border-color: #83a9e3; }
        .signup-main {
          width: 100%;
          max-width: 1240px;
          min-height: calc(100vh - 115px);
          margin: 0 auto;
          padding: 42px 0 46px;
          display: grid;
          grid-template-columns: minmax(0, 1.12fr) minmax(390px, 0.88fr);
          align-items: center;
          gap: clamp(36px, 6vw, 82px);
        }
        .signup-hero { min-width: 0; }
        .hero-heading {
          max-width: 700px;
          margin: 0 0 18px;
          color: #102143;
          font-size: clamp(42px, 5.1vw, 64px);
          font-weight: 820;
          line-height: 1.06;
          letter-spacing: -0.055em;
        }
        .hero-heading span { color: #0b6be8; }
        .hero-sub {
          max-width: 590px;
          color: #33415d;
          font-size: clamp(16px, 1.35vw, 19px);
          line-height: 1.55;
        }
        .benefit-list { display: grid; gap: 14px; margin: 24px 0 24px; }
        .benefit-item { display: flex; align-items: center; gap: 12px; }
        .benefit-icon {
          display: flex;
          width: 44px;
          height: 44px;
          flex: 0 0 44px;
          align-items: center;
          justify-content: center;
          color: #0b68e5;
          background: #eaf2ff;
          border-radius: 50%;
        }
        .benefit-icon svg { width: 23px; height: 23px; }
        .benefit-copy strong { display: block; color: #132448; font-size: 15px; font-weight: 750; line-height: 1.3; }
        .benefit-copy span { display: block; margin-top: 2px; color: #64728a; font-size: 13px; line-height: 1.4; }
        .community-photo {
          display: block;
          position: relative;
          width: 100%;
          height: 260px;
          overflow: hidden;
          border-radius: 20px;
          box-shadow: 0 12px 28px rgba(20,45,90,0.12);
        }
        .community-photo img { width: 100%; height: 100%; object-fit: cover; object-position: center 48%; }
        .auth-card {
          position: relative;
          z-index: 1;
          width: 100%;
          max-width: 480px;
          justify-self: end;
          padding: 30px;
          background: #fff;
          border: 1px solid #e2e9f3;
          border-radius: 22px;
          box-shadow: 0 20px 60px rgba(19,42,81,0.10);
        }
        .trust-toast {
          position: fixed;
          bottom: 24px;
          right: 24px;
          background: #edf5ff;
          border: 1px solid #b9d5ff;
          border-radius: 12px;
          padding: 12px 18px;
          font-size: 14px;
          font-weight: 600;
          color: #075bc8;
          z-index: 9999;
          animation: slideIn 0.3s ease;
          display: flex;
          align-items: center;
          gap: 8px;
          box-shadow: 0 8px 24px rgba(20,45,90,0.12);
        }
        @keyframes slideIn {
          from { transform: translateY(20px); opacity: 0; }
          to { transform: translateY(0); opacity: 1; }
        }

        .auth-heading { color: #122449; font-size: 25px; font-weight: 780; letter-spacing: -0.035em; margin-bottom: 4px; }
        .auth-sub { color: #68758b; font-size: 14px; line-height: 1.5; margin-bottom: 18px; }
        .account-type-label { color: #62718b; font-size: 12px; font-weight: 600; margin-bottom: 6px; }
        .intent-switch {
          display: flex;
          gap: 4px;
          padding: 4px;
          margin-bottom: 16px;
          background: #f4f7fc;
          border: 1px solid #e4eaf3;
          border-radius: 10px;
        }
        .intent-btn {
          flex: 1;
          min-height: 40px;
          border: 1px solid transparent;
          background: transparent;
          color: #64728a;
          border-radius: 7px;
          padding: 8px 12px;
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
          font-family: inherit;
          transition: background 0.15s, color 0.15s, border-color 0.15s;
        }
        .intent-btn.active {
          color: #075bc8;
          background: #fff;
          border-color: #d2e2fa;
          box-shadow: 0 1px 3px rgba(16,47,91,0.07);
        }
        .auth-field { margin-bottom: 11px; }
        .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
        .auth-input-wrap { position: relative; }
        .field-icon { position: absolute; left: 14px; top: 50%; width: 18px; height: 18px; transform: translateY(-50%); color: #1568d6; pointer-events: none; }
        .field-icon svg { width: 100%; height: 100%; }
        .auth-input {
          width: 100%;
          min-height: 50px;
          padding: 12px 14px;
          background: #fff;
          border: 1px solid #d7e0ed;
          border-radius: 10px;
          color: #172847;
          font-family: inherit;
          font-size: 16px;
          outline: none;
          transition: border-color 0.18s, box-shadow 0.18s;
          -webkit-appearance: none;
        }
        .auth-input.has-leading-icon { padding-left: 43px; }
        .auth-input.has-toggle { padding-right: 48px; }
        .auth-input::placeholder { color: #8793a6; }
        .auth-input:focus { border-color: #4d91ef; box-shadow: 0 0 0 3px rgba(25,111,231,0.12); }
        .pw-toggle {
          position: absolute;
          top: 50%;
          right: 3px;
          display: flex;
          width: 44px;
          height: 44px;
          align-items: center;
          justify-content: center;
          transform: translateY(-50%);
          color: #64728a;
          background: none;
          border: none;
          cursor: pointer;
        }
        .pw-toggle svg { width: 19px; height: 19px; }
        .pw-toggle:hover { color: #0b66dc; }
        .auth-error {
          display: flex;
          align-items: flex-start;
          gap: 8px;
          margin-bottom: 12px;
          padding: 10px 12px;
          color: #9d2f27;
          background: #fff4f2;
          border: 1px solid #f2c7c2;
          border-radius: 9px;
          font-size: 13px;
          line-height: 1.45;
        }
        .btn-primary {
          display: flex;
          width: 100%;
          min-height: 50px;
          align-items: center;
          justify-content: center;
          gap: 7px;
          padding: 12px 16px;
          color: #fff;
          background: #0b6bea;
          border: 0;
          border-radius: 10px;
          box-shadow: 0 5px 13px rgba(11,107,234,0.18);
          font-family: inherit;
          font-size: 15px;
          font-weight: 700;
          cursor: pointer;
          transition: background 0.15s, transform 0.15s, box-shadow 0.15s;
        }
        .btn-primary:hover:not(:disabled) { background: #075bc9; transform: translateY(-1px); box-shadow: 0 8px 18px rgba(11,107,234,0.22); }
        .btn-primary:disabled { opacity: 0.58; cursor: not-allowed; }
        .auth-divider { display: flex; align-items: center; gap: 11px; margin: 17px 0 13px; }
        .auth-divider-line { flex: 1; height: 1px; background: #e4eaf2; }
        .auth-divider-text { color: #7a879b; font-size: 12px; white-space: nowrap; }
        .oauth-list { display: grid; gap: 9px; }
        .btn-oauth {
          display: flex;
          width: 100%;
          min-height: 46px;
          align-items: center;
          justify-content: center;
          gap: 10px;
          padding: 11px 16px;
          background: #fff;
          border: 1px solid #d8e1ed;
          border-radius: 10px;
          color: #263651;
          font-size: 14px;
          font-weight: 600;
          cursor: pointer;
          transition: background 0.15s, border-color 0.15s;
          font-family: inherit;
        }
        .btn-oauth:hover:not(:disabled) { background: #f6faff; border-color: #b6cce9; }
        .btn-oauth:disabled { opacity: 0.6; cursor: not-allowed; }
        .spinner {
          display: inline-block;
          width: 15px; height: 15px;
          border: 2px solid rgba(255,255,255,0.25);
          border-top-color: #fff;
          border-radius: 50%;
          animation: spin 0.6s linear infinite;
          flex-shrink: 0;
        }
        @keyframes spin { to { transform: rotate(360deg); } }

        .auth-terms {
          margin-top: 12px;
          color: #78859a;
          font-size: 11px;
          text-align: center;
          line-height: 1.6;
        }
        .auth-terms a { color: #075fcf; text-decoration: none; font-weight: 600; }
        .auth-terms a:hover { text-decoration: underline; }
        .success-box { text-align: center; padding: 12px 0; }
        .success-icon {
          width: 64px; height: 64px;
          background: #eaf2ff;
          border: 1px solid #c9dcf8;
          border-radius: 50%;
          display: flex; align-items: center; justify-content: center;
          font-size: 28px;
          margin: 0 auto 18px;
        }
        .success-heading { color: #122449; font-size: 22px; font-weight: 800; margin-bottom: 8px; }
        .success-sub { color: #68758b; font-size: 14px; line-height: 1.65; margin-bottom: 20px; }
        @media (max-width: 1020px) {
          .signup-header { gap: 18px; }
          .signup-nav { gap: 18px; }
          .signup-header-hint { display: none; }
          .signup-main { grid-template-columns: minmax(0, 1fr) minmax(360px, 0.92fr); gap: 32px; }
          .hero-heading { font-size: clamp(40px, 5.5vw, 56px); }
          .community-photo { height: 230px; }
        }
        @media (max-width: 760px) {
          .auth-page { padding: 0 16px 28px; }
          .signup-header { min-height: 68px; grid-template-columns: 1fr auto; gap: 12px; }
          .auth-logo-mark { width: 36px; height: 36px; }
          .auth-logo-text { font-size: 18px; }
          .signup-nav { display: none; }
          .signup-header-actions { gap: 8px; }
          .header-login { min-height: 40px; padding: 0 15px; }
          .signup-main { min-height: auto; display: flex; flex-direction: column; align-items: stretch; gap: 18px; padding: 25px 0 12px; }
          .hero-heading { max-width: 520px; margin-bottom: 9px; font-size: clamp(30px, 8vw, 38px); line-height: 1.08; letter-spacing: -0.045em; }
          .hero-sub { max-width: 540px; font-size: 15px; line-height: 1.45; }
          .benefit-list, .community-photo { display: none; }
          .auth-card { max-width: none; justify-self: stretch; padding: 23px 20px 20px; border-radius: 18px; }
          .auth-heading { font-size: 23px; }
          .auth-sub { margin-bottom: 15px; font-size: 13px; }
          .intent-switch { margin-bottom: 13px; }
          .auth-field { margin-bottom: 10px; }
          .auth-input { min-height: 49px; font-size: 16px; }
          .btn-primary { min-height: 49px; }
          .btn-oauth { min-height: 45px; font-size: 14px; }
          .trust-toast { right: 16px; bottom: 16px; left: 16px; }
        }
        @media (max-width: 360px) {
          .auth-page { padding-right: 12px; padding-left: 12px; }
          .auth-card { padding-right: 16px; padding-left: 16px; }
        }
      `}</style>

      {trustToast && (
        <div className="trust-toast">
          <span>₮</span>
          <span>₮200 Trust awarded! Welcome to FreeTrust 🎉</span>
        </div>
      )}

      {inAppInfo && (
        <OpenInBrowserModal
          info={inAppInfo}
          onClose={() => setInAppInfo(null)}
          onContinueWithEmail={() => {
            setInAppInfo(null)
            // Defer so the modal unmounts before we scroll
            setTimeout(() => {
              document.getElementById('email-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              // Focus the first text field inside the form for instant typing
              const firstInput = document.querySelector<HTMLInputElement>('#email-form input[type="text"], #email-form input:not([type="hidden"])')
              firstInput?.focus()
            }, 50)
          }}
        />
      )}

      <div className="auth-page">
        <header className="signup-header">
          <Link href="/" className="auth-logo">
            <Image className="auth-logo-mark" src="/icons/freetrust-rings-mark-20261213.webp" alt="FreeTrust" width={40} height={40} unoptimized />
            <span className="auth-logo-text">Free<span>Trust</span></span>
          </Link>
          <nav className="signup-nav" aria-label="Main navigation">
            <Link href="/">Explore</Link>
            <Link href="/services">Services</Link>
            <Link href="/products">Products</Link>
            <Link href="/communities">Community</Link>
          </nav>
          <div className="signup-header-actions">
            <span className="signup-header-hint">Already have an account?</span>
            <Link href="/login" className="header-login">Log in</Link>
          </div>
        </header>

        <main className="signup-main">
          <section className="signup-hero" aria-labelledby="signup-headline">
            <h1 className="hero-heading" id="signup-headline">
              Connect. Collaborate.<br />
              <span>Grow together.</span>
            </h1>
            <p className="hero-sub">
              Discover useful services, products and people in a community built on trust.
            </p>

            <div className="benefit-list">
              <div className="benefit-item">
                <span className="benefit-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2.5 4h2l2.2 11h11.6l2.2-7.5H6" />
                    <circle cx="9" cy="19" r="1.25" />
                    <circle cx="18" cy="19" r="1.25" />
                  </svg>
                </span>
                <span className="benefit-copy">
                  <strong>Buy &amp; sell</strong>
                  <span>Explore products and services.</span>
                </span>
              </div>
              <div className="benefit-item">
                <span className="benefit-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 3 19 6v5c0 4.5-2.8 7.8-7 10-4.2-2.2-7-5.5-7-10V6l7-3Z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                </span>
                <span className="benefit-copy">
                  <strong>Build trust</strong>
                  <span>Clear profiles and transparent reviews.</span>
                </span>
              </div>
              <div className="benefit-item">
                <span className="benefit-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="9" cy="8" r="3" />
                    <circle cx="17" cy="9" r="2.5" />
                    <path d="M3.5 19c.4-3.1 2.2-5 5.5-5s5.1 1.9 5.5 5" />
                    <path d="M15 14c2.9-.2 4.7 1.4 5.2 4" />
                  </svg>
                </span>
                <span className="benefit-copy">
                  <strong>Grow your network</strong>
                  <span>Meet people and organisations with shared interests.</span>
                </span>
              </div>
            </div>

            <div className="community-photo">
              <Image src="/signup-assets/community-collaboration.webp" alt="People sharing ideas around a laptop" width={1000} height={500} priority />
            </div>
          </section>

          <div className="auth-card">

          {success && needsConfirmation ? (
            <div className="success-box">
              <div className="success-icon">📬</div>
              <div className="success-heading">Check your email</div>
              <p className="success-sub">
                We&rsquo;ve sent a confirmation link to
                <br />
                <strong style={{ color: '#14264a' }}>{confirmationEmail}</strong>
              </p>
              <div style={{
                background: '#f1f7ff',
                border: '1px solid #d6e6fb',
                borderRadius: 10,
                padding: '14px 16px',
                margin: '20px 0 16px',
                fontSize: 13,
                color: '#43536e',
                lineHeight: 1.6,
                textAlign: 'left',
              }}>
                Click the link in that email to finish creating your account. We&rsquo;ll then guide you through
                {' '}{signupIntent === 'business' ? 'setting up your organisation' : 'setting up your profile'}.
              </div>
              <p style={{ fontSize: 12, color: '#64748b', textAlign: 'center', margin: 0 }}>
                Can&rsquo;t find it? Check your spam folder or{' '}
                <Link href="/login" style={{ color: '#0b65d9' }}>sign in</Link>
                {' '}if you already have an account.
              </p>
            </div>
          ) : success ? (
            <div className="success-box">
              <div className="success-icon">🎉</div>
              <div className="success-heading">You&apos;re in!</div>
              <p className="success-sub">
                Account created. Taking you to {signupIntent === 'business' ? 'set up your organisation' : 'set up your profile'}…
              </p>
              <div style={{ display: 'flex', justifyContent: 'center', marginTop: '1rem' }}>
                <span className="spinner" style={{ width: '24px', height: '24px', borderWidth: '3px' }} />
              </div>
            </div>
          ) : (
            <>
              <div className="auth-heading">Create your account</div>
              <p className="auth-sub">A thoughtful community to connect and grow.</p>

              <div className="account-type-label">I&rsquo;m joining as</div>
              <div className="intent-switch" role="group" aria-label="Account type">
                <button
                  type="button"
                  className={`intent-btn${signupIntent === 'individual' ? ' active' : ''}`}
                  aria-pressed={signupIntent === 'individual'}
                  onClick={() => setIntent('individual')}
                >
                  Personal
                </button>
                <button
                  type="button"
                  className={`intent-btn${signupIntent === 'business' ? ' active' : ''}`}
                  aria-pressed={signupIntent === 'business'}
                  onClick={() => setIntent('business')}
                >
                  Business
                </button>
              </div>

              <form id="email-form" onSubmit={handleSubmit} noValidate>
                <div className="auth-field">
                  <label className="sr-only" htmlFor="reg-full-name">Full name</label>
                  <div className="auth-input-wrap">
                    <span className="field-icon" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="8" r="3.2" />
                        <path d="M5 20c.5-3.4 2.8-5.4 7-5.4s6.5 2 7 5.4" />
                      </svg>
                    </span>
                    <input
                      id="reg-full-name"
                      className="auth-input has-leading-icon"
                      name="full_name"
                      type="text"
                      autoComplete="name"
                      autoCapitalize="words"
                      placeholder="Full name"
                      value={form.full_name}
                      onChange={handleChange}
                      required
                    />
                  </div>
                </div>
                <div className="auth-field">
                  <label className="sr-only" htmlFor="reg-email">Email address</label>
                  <div className="auth-input-wrap">
                    <span className="field-icon" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="5" width="18" height="14" rx="2" />
                        <path d="m4 7 8 6 8-6" />
                      </svg>
                    </span>
                    <input
                      id="reg-email"
                      className="auth-input has-leading-icon"
                      name="email"
                      type="email"
                      inputMode="email"
                      autoComplete="email"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck="false"
                      placeholder="Email address"
                      value={form.email}
                      onChange={handleChange}
                      required
                    />
                  </div>
                </div>
                <div className="auth-field">
                  <label className="sr-only" htmlFor="reg-password">Password (at least 8 characters)</label>
                  <div className="auth-input-wrap">
                    <span className="field-icon" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="4" y="10" width="16" height="11" rx="2" />
                        <path d="M8 10V7a4 4 0 0 1 8 0v3" />
                        <path d="M12 14v3" />
                      </svg>
                    </span>
                    <input
                      id="reg-password"
                      className="auth-input has-leading-icon has-toggle"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      placeholder="Password (8+ characters)"
                      minLength={8}
                      value={form.password}
                      onChange={handleChange}
                      required
                    />
                    <button
                      type="button"
                      className="pw-toggle"
                      onClick={() => setShowPassword(p => !p)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M2.5 12s3.3-6.2 9.5-6.2 9.5 6.2 9.5 6.2-3.3 6.2-9.5 6.2S2.5 12 2.5 12Z" />
                        <circle cx="12" cy="12" r="2.8" />
                        {showPassword && <path d="m4 4 16 16" />}
                      </svg>
                    </button>
                  </div>
                </div>
                {/* Hidden honeypot for quiet abuse filtering. */}
                <div style={{ position: 'absolute', left: '-9999px', opacity: 0, pointerEvents: 'none', tabIndex: -1 } as React.CSSProperties} aria-hidden="true">
                  <input
                    name="website_url"
                    type="text"
                    autoComplete="off"
                    tabIndex={-1}
                    value={form.website_url}
                    onChange={handleChange}
                  />
                </div>

                {error && (
                  <div className="auth-error">
                    <span>⚠️</span>
                    <span>{error}</span>
                  </div>
                )}

                <button type="submit" className="btn-primary" disabled={loading}>
                  {loading && <span className="spinner" />}
                  {loading ? 'Creating account…' : 'Create account'}
                </button>

                <p className="auth-terms">
                  By creating an account, you agree to our{' '}
                  <Link href="/terms">Terms of Service</Link> and{' '}
                  <Link href="/privacy">Privacy Policy</Link>.
                </p>
              </form>

              {visibleOauthProviders.length > 0 && (
                <>
                  <div className="auth-divider">
                    <div className="auth-divider-line" />
                    <span className="auth-divider-text">or continue with</span>
                    <div className="auth-divider-line" />
                  </div>
                  <div className="oauth-list" aria-label="Social sign-up options">
                    {visibleOauthProviders.map(({ provider, label, icon, queryParams }) => {
                      const isLoading = oauthLoading === provider
                      return (
                        <button
                          key={provider}
                          className="btn-oauth"
                          type="button"
                          onClick={() => handleOAuthSignup(provider, queryParams)}
                          disabled={oauthLoading !== null}
                        >
                          {isLoading ? (
                            <span className="spinner" style={{ borderColor: 'rgba(30,41,59,0.2)', borderTopColor: '#1e293b' }} />
                          ) : icon}
                          {isLoading ? 'Redirecting…' : label}
                        </button>
                      )
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </div>
        </main>
      </div>
    </>
  )
}
