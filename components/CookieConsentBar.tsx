'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useNativePlatform } from '@/lib/nativeApp'
import { createClient } from '@/lib/supabase/client'
import {
  ANALYTICS_CONSENT_OPEN_EVENT,
  getAnalyticsConsentCookieValue,
  getMemberAnalyticsConsent,
  getStoredAnalyticsConsentState,
  parseAnalyticsConsentCookieState,
  resolveBrowserAnalyticsConsent,
  setAnalyticsConsentChoice,
} from '@/lib/analytics-consent'

type MemberState = 'unknown' | 'member' | 'guest'

export default function CookieConsentBar() {
  const nativePlatform = useNativePlatform()
  const mounted = useRef(false)
  const choiceRevision = useRef(0)
  const [visible, setVisible] = useState(false)
  const [memberState, setMemberState] = useState<MemberState>('unknown')
  const [choice, setChoice] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')

  const persistMemberChoice = async (analytics: boolean, revision = choiceRevision.current): Promise<boolean> => {
    setChoice(analytics)
    // Stage every account choice as pending first. A pending grant is also
    // fail-closed until the member preference is confirmed by the server.
    setAnalyticsConsentChoice(analytics, true)
    resolveBrowserAnalyticsConsent(false)
    setSaving(true)

    try {
      const response = await fetch('/api/settings/privacy', {
        method: 'PATCH',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ analytics_consent: analytics }),
      })
      if (!mounted.current || revision !== choiceRevision.current) return false

      if (response.status === 401) {
        // A definite signed-out response means this is a browser-level choice.
        setMemberState('guest')
        setAnalyticsConsentChoice(analytics)
        resolveBrowserAnalyticsConsent(analytics)
        setSaveError('')
        setVisible(false)
        return true
      }

      if (response.ok) {
        const data = await response.json().catch(() => null) as { privacy_settings?: unknown } | null
        if (getMemberAnalyticsConsent(data?.privacy_settings) !== analytics) {
          throw new Error('The saved preference did not match the requested choice')
        }
        setMemberState('member')
        setAnalyticsConsentChoice(analytics)
        resolveBrowserAnalyticsConsent(analytics)
        setSaveError('')
        setVisible(false)
        return true
      }

      // A denied cookie is returned by the API even when the database write
      // fails. Keep the local pending marker too, so reload cannot restore a
      // previous account grant while the member retries.
      setAnalyticsConsentChoice(analytics, true)
      resolveBrowserAnalyticsConsent(false)
      setSaveError('Couldn’t save your choice. Analytics remain paused until it’s saved.')
      setVisible(true)
      return false
    } catch {
      if (!mounted.current || revision !== choiceRevision.current) return false
      setAnalyticsConsentChoice(analytics, true)
      resolveBrowserAnalyticsConsent(false)
      setSaveError('Couldn’t save your choice. Analytics remain paused until it’s saved.')
      setVisible(true)
      return false
    } finally {
      if (mounted.current && revision === choiceRevision.current) setSaving(false)
    }
  }

  useEffect(() => {
    if (nativePlatform === null) return
    mounted.current = true
    let cancelled = false

    if (nativePlatform !== 'web') {
      resolveBrowserAnalyticsConsent(false)
      return () => { mounted.current = false }
    }

    const syncConsent = async () => {
      const revisionAtStart = choiceRevision.current
      const initialState = getStoredAnalyticsConsentState()
      resolveBrowserAnalyticsConsent(false)

      try {
        const response = await fetch('/api/settings/privacy', { cache: 'no-store' })
        if (cancelled || !mounted.current || revisionAtStart !== choiceRevision.current) return

        if (response.status === 401) {
          setMemberState('guest')
          const state = getStoredAnalyticsConsentState()
          const storedChoice = state.pendingChoice ?? state.choice
          if (storedChoice !== null) {
            setChoice(storedChoice)
            setAnalyticsConsentChoice(storedChoice)
            resolveBrowserAnalyticsConsent(storedChoice)
            setVisible(false)
            setSaveError('')
          } else {
            resolveBrowserAnalyticsConsent(false)
            setVisible(true)
            setSaveError('')
          }
          return
        }

        if (!response.ok) {
          resolveBrowserAnalyticsConsent(false)
          setVisible(true)
          setSaveError('We could not verify your saved choice. Analytics remain paused until your preference is confirmed.')
          return
        }

        setMemberState('member')
        const data = await response.json() as { privacy_settings?: unknown }
        if (cancelled || !mounted.current || revisionAtStart !== choiceRevision.current) return

        const state = getStoredAnalyticsConsentState()
        if (state.pendingChoice !== null) {
          void persistMemberChoice(state.pendingChoice, revisionAtStart)
          return
        }

        const memberChoice = getMemberAnalyticsConsent(data.privacy_settings)
        const cookieState = parseAnalyticsConsentCookieState(
          getAnalyticsConsentCookieValue(document.cookie),
        )

        if (memberChoice !== null) {
          // Preserve a browser's explicit rejection instead of reopening a
          // previously granted account preference on this device.
          if ((cookieState.choice === false || (cookieState.choice === null && state.choice === false))
            && memberChoice === true) {
            void persistMemberChoice(false, revisionAtStart)
            return
          }

          setChoice(memberChoice)
          setAnalyticsConsentChoice(memberChoice)
          resolveBrowserAnalyticsConsent(memberChoice)
          setVisible(false)
          setSaveError('')
          return
        }

        if (state.choice !== null) {
          // A prior browser choice can be carried into the member profile once.
          void persistMemberChoice(state.choice, revisionAtStart)
          return
        }

        setChoice(null)
        resolveBrowserAnalyticsConsent(false)
        setVisible(true)
        setSaveError('')
      } catch {
        if (cancelled || !mounted.current || revisionAtStart !== choiceRevision.current) return
        resolveBrowserAnalyticsConsent(false)
        setVisible(true)
        setSaveError(initialState.choice !== null
          ? 'We could not verify or sync your saved choice. Analytics remain paused; please retry your preference.'
          : 'We could not verify your saved choice. Analytics remain paused until your preference is confirmed.')
      }
    }

    const openPreferences = () => {
      setSaveError('')
      setVisible(true)
    }

    void syncConsent()
    window.addEventListener(ANALYTICS_CONSENT_OPEN_EVENT, openPreferences)

    // Auth can change without a full document reload. Re-check the member
    // preference on sign-in/out so an old browser choice cannot keep vendor
    // scripts enabled for a member whose saved choice is off.
    const supabase = createClient()
    const { data: { subscription } } = supabase.auth.onAuthStateChange(event => {
      if (event !== 'SIGNED_IN' && event !== 'SIGNED_OUT' && event !== 'USER_UPDATED') return
      choiceRevision.current += 1
      void syncConsent()
    })

    return () => {
      cancelled = true
      mounted.current = false
      subscription.unsubscribe()
      window.removeEventListener(ANALYTICS_CONSENT_OPEN_EVENT, openPreferences)
    }
  // persistMemberChoice intentionally reads only refs and state setters; keeping
  // it inside the component avoids a second consent persistence abstraction.
  }, [nativePlatform])

  const handleChoice = async (analytics: boolean) => {
    choiceRevision.current += 1
    const revision = choiceRevision.current
    setChoice(analytics)
    setSaveError('')

    if (memberState === 'guest') {
      setAnalyticsConsentChoice(analytics)
      resolveBrowserAnalyticsConsent(analytics)
      setVisible(false)
      return
    }

    await persistMemberChoice(analytics, revision)
  }

  if (nativePlatform !== 'web' || !visible) return null

  return (
    <>
      <style>{`
        @media (max-width: 767px) {
          .ft-cookie-bar { bottom: 60px !important; }
          .ft-cookie-actions { width: 100%; }
          .ft-cookie-actions button { flex: 1 1 145px; }
        }
      `}</style>
      <div
        className="ft-cookie-bar"
        role="region"
        aria-label="Privacy and analytics choices"
        style={{
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          zIndex: 10000,
          background: 'var(--ft-panel-bg, #0b1423)',
          borderTop: '1px solid var(--ft-panel-border, #334155)',
          padding: '14px 18px',
          paddingBottom: 'max(14px, env(safe-area-inset-bottom, 0px))',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '12px',
          boxShadow: '0 -8px 32px rgba(0,0,0,0.35)',
        }}
      >
        <div style={{ flex: '1 1 320px', minWidth: 0 }}>
          <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.5, color: 'var(--ft-text-secondary)' }}>
            Optional analytics measure profile, service, product, article, and post views and interactions to improve FreeTrust. They stay off unless you allow them. Your identity choice for profile visits is separate.{' '}
            <Link href="/settings?tab=privacy" style={{ color: 'var(--ft-accent)', textDecoration: 'underline' }}>
              Manage privacy settings
            </Link>
            {' '}·{' '}
            <Link href="/privacy#cookies" style={{ color: 'var(--ft-accent)', textDecoration: 'underline' }}>
              Privacy policy
            </Link>
            .
          </p>
          {saveError && (
            <div
              role="alert"
              aria-live="polite"
              style={{
                marginTop: 9,
                padding: '8px 10px',
                border: '1px solid rgba(249,115,22,0.7)',
                borderRadius: 9,
                background: 'rgba(124,45,18,0.18)',
                color: '#fbbf24',
                fontSize: 12,
                lineHeight: 1.45,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
              }}
            >
              <span>{saveError}</span>
              {choice !== null && (
                <button
                  type="button"
                  onClick={() => void handleChoice(choice)}
                  disabled={saving}
                  style={{ minHeight: 40, padding: '6px 11px', color: '#fbbf24', border: '1px solid rgba(245,158,11,0.65)', borderRadius: 8, background: 'transparent', font: 'inherit', fontWeight: 750, cursor: saving ? 'wait' : 'pointer', whiteSpace: 'nowrap' }}
                >
                  Retry save
                </button>
              )}
            </div>
          )}
        </div>
        <div className="ft-cookie-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, flexShrink: 0 }}>
          <button
            type="button"
            onClick={() => void handleChoice(false)}
            disabled={saving}
            style={{ background: 'transparent', color: 'var(--ft-text-secondary)', border: '1px solid var(--ft-panel-border, #475569)', borderRadius: 9, padding: '9px 14px', minHeight: 44, fontSize: 13, fontWeight: 700, cursor: saving ? 'wait' : 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' }}
          >
            {saving ? 'Saving…' : 'Reject optional analytics'}
          </button>
          <button
            type="button"
            onClick={() => void handleChoice(true)}
            disabled={saving}
            style={{ background: 'var(--ft-accent, #20c7ec)', color: 'var(--ft-bg, #07111f)', border: 'none', borderRadius: 9, padding: '9px 16px', minHeight: 44, fontSize: 13, fontWeight: 800, cursor: saving ? 'wait' : 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' }}
          >
            {saving ? 'Saving…' : 'Allow optional analytics'}
          </button>
        </div>
      </div>
    </>
  )
}
