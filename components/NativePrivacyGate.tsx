'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { useNativePlatform } from '@/lib/nativeApp'
import {
  ANALYTICS_CONSENT_CHANGE_EVENT,
  isAnalyticsConsentGateOpen,
} from '@/lib/analytics-consent'

/**
 * Keeps optional analytics and tracking integrations out of the native
 * wrapper. The wrapper still uses the web app's required auth/session
 * cookies, but no optional analytics scripts are mounted there.
 */
export default function NativePrivacyGate({ children }: { children: ReactNode }) {
  const platform = useNativePlatform()
  const [consented, setConsented] = useState(false)

  useEffect(() => {
    const sync = () => setConsented(isAnalyticsConsentGateOpen())
    sync()
    window.addEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, sync)
    return () => window.removeEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, sync)
  }, [])

  if (platform !== 'web' || !consented) return null
  return <>{children}</>
}
