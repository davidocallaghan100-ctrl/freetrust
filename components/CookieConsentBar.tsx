'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useNativePlatform } from '@/lib/nativeApp'
import {
  ANALYTICS_CONSENT_OPEN_EVENT,
  getMemberAnalyticsConsent,
  getStoredAnalyticsConsentChoice,
  resolveBrowserAnalyticsConsent,
  setAnalyticsConsentChoice,
} from '@/lib/analytics-consent'

type MemberState = 'unknown' | 'member' | 'guest'

export default function CookieConsentBar() {
  const nativePlatform = useNativePlatform()
  const [visible, setVisible] = useState(false)
  const [memberState, setMemberState] = useState<MemberState>('unknown')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (nativePlatform === null) return
    let cancelled = false

    const syncConsent = async () => {
      const storedChoice = getStoredAnalyticsConsentChoice()
      try {
        const response = await fetch('/api/settings/privacy', { cache: 'no-store' })
        if (cancelled) return

        if (response.ok) {
          setMemberState('member')
          const data = await response.json() as { privacy_settings?: unknown }
          if (cancelled) return

          const memberChoice = getMemberAnalyticsConsent(data.privacy_settings)
          if (memberChoice !== null) {
            setAnalyticsConsentChoice(memberChoice)
            resolveBrowserAnalyticsConsent(memberChoice)
            setVisible(false)
            return
          }

          if (storedChoice !== null) {
            setAnalyticsConsentChoice(storedChoice)
            const saved = await fetch('/api/settings/privacy', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ analytics_consent: storedChoice }),
            }).then(result => result.ok).catch(() => false)
            if (!cancelled) {
              resolveBrowserAnalyticsConsent(saved && storedChoice)
              setVisible(false)
            }
            return
          }

          resolveBrowserAnalyticsConsent(false)
          setVisible(true)
          return
        }

        if (response.status === 401) {
          setMemberState('guest')
          if (storedChoice !== null) setAnalyticsConsentChoice(storedChoice)
          resolveBrowserAnalyticsConsent(storedChoice === true)
          setVisible(storedChoice === null)
          return
        }

        resolveBrowserAnalyticsConsent(false)
        setVisible(storedChoice === null)
      } catch {
        if (cancelled) return
        resolveBrowserAnalyticsConsent(false)
        setVisible(storedChoice === null)
      }
    }

    void syncConsent()
    const openPreferences = () => setVisible(true)
    window.addEventListener(ANALYTICS_CONSENT_OPEN_EVENT, openPreferences)
    return () => {
      cancelled = true
      window.removeEventListener(ANALYTICS_CONSENT_OPEN_EVENT, openPreferences)
    }
  }, [nativePlatform])

  const handleChoice = async (analytics: boolean) => {
    setAnalyticsConsentChoice(analytics)
    setVisible(false)

    if (memberState === 'guest') {
      resolveBrowserAnalyticsConsent(analytics)
      return
    }

    setSaving(true)
    try {
      const response = await fetch('/api/settings/privacy', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ analytics_consent: analytics }),
      })

      if (response.ok || response.status === 401) {
        if (response.status === 401) setMemberState('guest')
        resolveBrowserAnalyticsConsent(analytics)
      } else {
        // Keep the local choice to avoid repeating the prompt, but fail closed
        // for member analytics until the account preference can be saved.
        resolveBrowserAnalyticsConsent(false)
      }
    } catch {
      // A later visit retries member sync from the saved local choice.
      resolveBrowserAnalyticsConsent(false)
    } finally {
      setSaving(false)
    }
  }

  if (nativePlatform === null || !visible) return null

  return (
    <>
      <style>{`
        @media (max-width: 767px) {
          .ft-cookie-bar { bottom: 60px !important; }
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
          background: 'var(--ft-surface)',
          borderTop: '1px solid var(--ft-border-strong)',
          padding: '12px 16px',
          paddingBottom: 'max(12px, env(safe-area-inset-bottom, 0px))',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '10px',
          boxShadow: '0 -4px 20px rgba(0,0,0,0.25)',
        }}
      >
        <p style={{ margin: 0, flex: '1 1 260px', fontSize: '13px', lineHeight: 1.45, color: 'var(--ft-text-secondary)' }}>
          Optional analytics help us understand profile, service, product, and post views and interactions. They stay off unless you allow them. Your choice is saved to your account when signed in, or this browser otherwise.{' '}
          Profile visitor identity is controlled separately in{' '}
          <Link href="/settings?tab=privacy" style={{ color: 'var(--ft-accent)', textDecoration: 'underline' }}>
            Privacy settings
          </Link>
          {' '}·{' '}
          <Link href="/privacy#cookies" style={{ color: 'var(--ft-accent)', textDecoration: 'underline' }}>
            Privacy policy
          </Link>
          .
        </p>
        <button
          type="button"
          onClick={() => void handleChoice(false)}
          disabled={saving}
          style={{
            background: 'transparent',
            color: 'var(--ft-text-secondary)',
            border: '1px solid var(--ft-border-strong)',
            borderRadius: '8px',
            padding: '10px 14px',
            minHeight: 44,
            fontSize: '13px',
            fontWeight: 650,
            cursor: saving ? 'wait' : 'pointer',
            fontFamily: 'inherit',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          Reject optional analytics
        </button>
        <button
          type="button"
          onClick={() => void handleChoice(true)}
          disabled={saving}
          style={{
            background: 'var(--ft-accent)',
            color: 'var(--ft-bg)',
            border: 'none',
            borderRadius: '8px',
            padding: '10px 16px',
            minHeight: 44,
            fontSize: '13px',
            fontWeight: 750,
            cursor: saving ? 'wait' : 'pointer',
            fontFamily: 'inherit',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          Allow optional analytics
        </button>
      </div>
    </>
  )
}
