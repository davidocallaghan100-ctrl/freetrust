export const ANALYTICS_CONSENT_COOKIE = 'ft_consent_v2'
export const ANALYTICS_CONSENT_STORAGE_KEY = 'ft_analytics_consent_v2'
export const ANALYTICS_CONSENT_VERSION = 2
export const ANALYTICS_CONSENT_CHANGE_EVENT = 'freetrust:analytics-consent-change'
export const ANALYTICS_CONSENT_OPEN_EVENT = 'freetrust:open-analytics-consent'

declare global {
  interface Window {
    __FREETRUST_ANALYTICS_CONSENT_READY__?: boolean
    __FREETRUST_ANALYTICS_CONSENT_ALLOWED__?: boolean
  }
}

type ConsentPayload = {
  analytics?: unknown
  adMeasurement?: unknown
  version?: unknown
}

function parseConsentPayload(raw: string | null | undefined): ConsentPayload | null {
  if (!raw || raw.length > 256) return null
  try {
    const decoded = decodeURIComponent(raw)
    const parsed = JSON.parse(decoded) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as ConsentPayload
  } catch {
    return null
  }
}

export function parseAnalyticsConsentCookieValue(raw: string | null | undefined): boolean | null {
  const parsed = parseConsentPayload(raw)
  if (!parsed || Number(parsed.version) !== ANALYTICS_CONSENT_VERSION || typeof parsed.analytics !== 'boolean') return null
  return parsed.analytics
}

export function getAnalyticsConsentCookieValue(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null
  const prefix = `${ANALYTICS_CONSENT_COOKIE}=`
  const item = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))
  return item ? item.slice(prefix.length) : null
}

export function hasAnalyticsConsentCookieValue(raw: string | null | undefined): boolean {
  return parseAnalyticsConsentCookieValue(raw) === true
}

export function getMemberAnalyticsConsent(privacySettings: unknown): boolean | null {
  if (!privacySettings || typeof privacySettings !== 'object' || Array.isArray(privacySettings)) return null
  const settings = privacySettings as Record<string, unknown>
  if (Number(settings.analytics_consent_version) !== ANALYTICS_CONSENT_VERSION) return null
  return typeof settings.analytics_consent === 'boolean' ? settings.analytics_consent : null
}

export function hasMemberAnalyticsConsent(privacySettings: unknown): boolean {
  return getMemberAnalyticsConsent(privacySettings) === true
}

export function getStoredAnalyticsConsentChoice(): boolean | null {
  if (typeof window === 'undefined') return null

  try {
    const cookieValue = getAnalyticsConsentCookieValue(document.cookie)
    const cookieChoice = parseAnalyticsConsentCookieValue(cookieValue)
    if (cookieChoice !== null) return cookieChoice
  } catch {
    // Fall through to localStorage when document.cookie is unavailable.
  }

  try {
    const value = window.localStorage.getItem(ANALYTICS_CONSENT_STORAGE_KEY)
    return value === 'true' ? true : value === 'false' ? false : null
  } catch {
    return null
  }
}

export function hasBrowserAnalyticsConsent(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return hasAnalyticsConsentCookieValue(getAnalyticsConsentCookieValue(document.cookie))
  } catch {
    return false
  }
}

export function resolveBrowserAnalyticsConsent(allowed: boolean): void {
  if (typeof window === 'undefined') return
  window.__FREETRUST_ANALYTICS_CONSENT_READY__ = true
  window.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__ = allowed
  window.dispatchEvent(new CustomEvent(ANALYTICS_CONSENT_CHANGE_EVENT, { detail: { analytics: allowed, ready: true } }))
}

export function isAnalyticsConsentGateOpen(): boolean {
  if (typeof window === 'undefined') return false
  return window.__FREETRUST_ANALYTICS_CONSENT_READY__ === true
    && window.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__ === true
    && hasBrowserAnalyticsConsent()
}

export function setAnalyticsConsentChoice(analytics: boolean): void {
  if (typeof window === 'undefined') return

  const payload = encodeURIComponent(JSON.stringify({
    analytics,
    adMeasurement: false,
    version: ANALYTICS_CONSENT_VERSION,
  }))
  const secure = window.location.protocol === 'https:' ? '; Secure' : ''

  try {
    document.cookie = `${ANALYTICS_CONSENT_COOKIE}=${payload}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
  } catch {
    // Analytics stays disabled if the browser cannot persist its server-visible consent cookie.
  }

  try {
    window.localStorage.setItem(ANALYTICS_CONSENT_STORAGE_KEY, analytics ? 'true' : 'false')
  } catch {
    // The member preference remains server-persisted when the member is signed in.
  }

  window.dispatchEvent(new CustomEvent(ANALYTICS_CONSENT_CHANGE_EVENT, { detail: { analytics } }))
}
