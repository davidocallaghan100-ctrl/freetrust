export const ANALYTICS_CONSENT_COOKIE = 'ft_consent_v2'
export const ANALYTICS_CONSENT_STORAGE_KEY = 'ft_analytics_consent_v2'
export const ANALYTICS_CONSENT_PENDING_STORAGE_KEY = 'ft_analytics_consent_pending_v2'
export const ANALYTICS_CONSENT_VERSION = 2
export const ANALYTICS_CONSENT_CHANGE_EVENT = 'freetrust:analytics-consent-change'
export const ANALYTICS_CONSENT_OPEN_EVENT = 'freetrust:open-analytics-consent'

export type AnalyticsConsentChangeDetail = {
  analytics: boolean
  pending?: boolean
  ready?: boolean
}

declare global {
  interface Window {
    __FREETRUST_ANALYTICS_CONSENT_READY__?: boolean
    __FREETRUST_ANALYTICS_CONSENT_ALLOWED__?: boolean
  }
}

type ConsentPayload = {
  analytics?: unknown
  adMeasurement?: unknown
  pending?: unknown
  version?: unknown
}

export type ParsedAnalyticsConsent = {
  choice: boolean | null
  pendingChoice: boolean | null
}

function parseConsentPayload(raw: string | null | undefined): ConsentPayload | null {
  if (!raw || raw.length > 256) return null
  try {
    const parsed = JSON.parse(decodeURIComponent(raw)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as ConsentPayload
  } catch {
    return null
  }
}

export function parseAnalyticsConsentCookieState(raw: string | null | undefined): ParsedAnalyticsConsent {
  const parsed = parseConsentPayload(raw)
  if (!parsed || Number(parsed.version) !== ANALYTICS_CONSENT_VERSION || typeof parsed.analytics !== 'boolean') {
    return { choice: null, pendingChoice: null }
  }
  return {
    choice: parsed.analytics,
    pendingChoice: parsed.pending === true ? parsed.analytics : null,
  }
}

export function parseAnalyticsConsentCookieValue(raw: string | null | undefined): boolean | null {
  return parseAnalyticsConsentCookieState(raw).choice
}

export function createAnalyticsConsentCookieValue(analytics: boolean, pending = false): string {
  return encodeURIComponent(JSON.stringify({
    analytics,
    adMeasurement: false,
    ...(pending ? { pending: true } : {}),
    version: ANALYTICS_CONSENT_VERSION,
  }))
}

export function getAnalyticsConsentCookieValue(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null
  const prefix = `${ANALYTICS_CONSENT_COOKIE}=`
  const item = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))
  return item ? item.slice(prefix.length) : null
}

export function hasAnalyticsConsentCookieValue(raw: string | null | undefined): boolean {
  const state = parseAnalyticsConsentCookieState(raw)
  return state.choice === true && state.pendingChoice === null
}

export function isAnalyticsConsentCookieDeniedOrPending(raw: string | null | undefined): boolean {
  const state = parseAnalyticsConsentCookieState(raw)
  return state.choice === false || state.pendingChoice !== null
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

export function isMissingAuthSessionError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'name' in error
    && (error as { name?: unknown }).name === 'AuthSessionMissingError',
  )
}

export function subscribeToAnalyticsConsentChanges(
  listener: (detail: AnalyticsConsentChangeDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}

  const handler = (event: Event) => {
    const detail = (event as CustomEvent<AnalyticsConsentChangeDetail>).detail
    if (!detail || typeof detail.analytics !== 'boolean') return
    listener(detail)
  }

  window.addEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, handler)
  return () => window.removeEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, handler)
}

function dispatchAnalyticsConsentChange(detail: AnalyticsConsentChangeDetail): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(ANALYTICS_CONSENT_CHANGE_EVENT, { detail }))
}

function readLocalChoice(): boolean | null {
  try {
    const value = window.localStorage.getItem(ANALYTICS_CONSENT_STORAGE_KEY)
    return value === 'true' ? true : value === 'false' ? false : null
  } catch {
    return null
  }
}

function readLocalPendingChoice(): boolean | null {
  try {
    const value = window.localStorage.getItem(ANALYTICS_CONSENT_PENDING_STORAGE_KEY)
    return value === 'true' ? true : value === 'false' ? false : null
  } catch {
    return null
  }
}

export function getStoredAnalyticsConsentState(): ParsedAnalyticsConsent {
  if (typeof window === 'undefined') return { choice: null, pendingChoice: null }

  let cookieState: ParsedAnalyticsConsent = { choice: null, pendingChoice: null }
  try {
    cookieState = parseAnalyticsConsentCookieState(getAnalyticsConsentCookieValue(document.cookie))
  } catch {
    // Fall through to localStorage when document.cookie is unavailable.
  }

  const localChoice = readLocalChoice()
  const localPendingChoice = readLocalPendingChoice()
  const pendingChoice = cookieState.pendingChoice ?? localPendingChoice
  return {
    choice: cookieState.choice ?? localChoice ?? pendingChoice,
    pendingChoice,
  }
}

export function getStoredAnalyticsConsentChoice(): boolean | null {
  return getStoredAnalyticsConsentState().choice
}

export function getPendingAnalyticsConsentChoice(): boolean | null {
  return getStoredAnalyticsConsentState().pendingChoice
}

export function hasBrowserAnalyticsConsent(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const stored = getStoredAnalyticsConsentState()
    if (stored.pendingChoice !== null || stored.choice !== true) return false
    return hasAnalyticsConsentCookieValue(getAnalyticsConsentCookieValue(document.cookie))
  } catch {
    return false
  }
}

export function resolveBrowserAnalyticsConsent(allowed: boolean): void {
  if (typeof window === 'undefined') return
  const resolvedAllowed = allowed && hasBrowserAnalyticsConsent()
  window.__FREETRUST_ANALYTICS_CONSENT_READY__ = true
  window.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__ = resolvedAllowed
  dispatchAnalyticsConsentChange({ analytics: resolvedAllowed, ready: true })
}

export function isAnalyticsConsentGateOpen(): boolean {
  if (typeof window === 'undefined') return false
  return window.__FREETRUST_ANALYTICS_CONSENT_READY__ === true
    && window.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__ === true
    && hasBrowserAnalyticsConsent()
}

export function setAnalyticsConsentChoice(analytics: boolean, pending = false): void {
  if (typeof window === 'undefined') return

  const payload = createAnalyticsConsentCookieValue(analytics, pending)
  const secure = window.location.protocol === 'https:' ? '; Secure' : ''

  try {
    document.cookie = `${ANALYTICS_CONSENT_COOKIE}=${payload}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
  } catch {
    // Analytics stays disabled if the browser cannot persist its server-visible consent cookie.
  }

  try {
    window.localStorage.setItem(ANALYTICS_CONSENT_STORAGE_KEY, analytics ? 'true' : 'false')
    if (pending) {
      window.localStorage.setItem(ANALYTICS_CONSENT_PENDING_STORAGE_KEY, analytics ? 'true' : 'false')
    } else {
      window.localStorage.removeItem(ANALYTICS_CONSENT_PENDING_STORAGE_KEY)
    }
  } catch {
    // The cookie carries the choice and pending state when available.
  }

  dispatchAnalyticsConsentChange({ analytics, pending })
}
