'use client'

import { useEffect, useRef, useState } from 'react'
import Script from 'next/script'
import { usePathname } from 'next/navigation'
import { Analytics, type BeforeSendEvent } from '@vercel/analytics/next'
import { useNativePlatform } from '@/lib/nativeApp'
import {
  ANALYTICS_CONSENT_CHANGE_EVENT,
  ANALYTICS_CONSENT_PENDING_STORAGE_KEY,
  ANALYTICS_CONSENT_STORAGE_KEY,
  getStoredAnalyticsConsentState,
  isAnalyticsConsentGateOpen,
  resolveBrowserAnalyticsConsent,
} from '@/lib/analytics-consent'
import {
  applyGoogleAnalyticsConsent,
  sendGoogleAnalyticsPageView,
  type GoogleAnalyticsTarget,
} from '@/lib/analytics-vendors'

function filterVercelAnalyticsEvent(event: BeforeSendEvent): BeforeSendEvent | null {
  return isAnalyticsConsentGateOpen() ? event : null
}

/**
 * Optional vendor analytics are mounted only after an explicit, verified
 * choice. A live gate also filters Vercel events and sends GA4 a runtime
 * consent denial plus its global disable flag if consent is withdrawn after
 * gtag has already loaded.
 */
export default function NativePrivacyGate({ gaId }: { gaId?: string }) {
  const platform = useNativePlatform()
  const pathname = usePathname()
  const [consented, setConsented] = useState(false)
  const [gaReady, setGaReady] = useState(false)
  const lastPagePath = useRef<string | null>(null)
  const safeGaId = gaId && /^[A-Za-z0-9-]{6,64}$/.test(gaId) ? gaId : null

  useEffect(() => {
    if (platform === null) return

    const target = window as unknown as GoogleAnalyticsTarget
    const sync = () => {
      const allowed = platform === 'web' && isAnalyticsConsentGateOpen()
      setConsented(allowed)

      if (safeGaId) applyGoogleAnalyticsConsent(target, safeGaId, allowed)
      if (allowed && target.__FREETRUST_GA_INITIALIZED__) setGaReady(true)
      if (!allowed) lastPagePath.current = null
    }

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== ANALYTICS_CONSENT_STORAGE_KEY && event.key !== ANALYTICS_CONSENT_PENDING_STORAGE_KEY) return
      const state = getStoredAnalyticsConsentState()
      resolveBrowserAnalyticsConsent(state.pendingChoice === null && state.choice === true)
    }

    sync()
    window.addEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, sync)
    window.addEventListener('storage', handleStorage)
    return () => {
      window.removeEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, sync)
      window.removeEventListener('storage', handleStorage)
    }
  }, [platform, safeGaId])

  useEffect(() => {
    if (!consented || !safeGaId || !gaReady || !isAnalyticsConsentGateOpen()) {
      if (!consented) lastPagePath.current = null
      return
    }
    if (lastPagePath.current === pathname) return

    const sent = sendGoogleAnalyticsPageView(window as unknown as GoogleAnalyticsTarget, safeGaId, {
      path: pathname,
      location: window.location.href,
      title: document.title,
    })
    if (sent) lastPagePath.current = pathname
  }, [consented, gaReady, pathname, safeGaId])

  const handleGaReady = () => {
    const target = window as unknown as GoogleAnalyticsTarget
    target.__FREETRUST_GA_INITIALIZED__ = true
    applyGoogleAnalyticsConsent(target, safeGaId ?? '', consented && isAnalyticsConsentGateOpen())
    setGaReady(true)
  }

  if (platform !== 'web' || !consented) return null

  return (
    <>
      <Analytics beforeSend={filterVercelAnalyticsEvent} />
      {safeGaId && (
        <>
          <Script id="ga4-consent-init" strategy="afterInteractive">
            {`window.dataLayer=window.dataLayer||[];window.gtag=window.gtag||function(){window.dataLayer.push(arguments);};window['ga-disable-'+${JSON.stringify(safeGaId)}]=window.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__!==true;window.gtag('consent','default',{analytics_storage:'denied',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});window.gtag('js',new Date());window.gtag('consent','update',{analytics_storage:window.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__===true?'granted':'denied',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});window.gtag('config',${JSON.stringify(safeGaId)},{send_page_view:false,allow_google_signals:false,allow_ad_personalization_signals:false});window.__FREETRUST_GA_INITIALIZED__=true;`}
          </Script>
          <Script
            src={`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(safeGaId)}`}
            strategy="afterInteractive"
            onReady={handleGaReady}
          />
        </>
      )}
    </>
  )
}
