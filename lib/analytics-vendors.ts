export type GoogleAnalyticsTarget = Window & {
  dataLayer?: unknown[]
  gtag?: (...args: unknown[]) => void
  __FREETRUST_ANALYTICS_CONSENT_ALLOWED__?: boolean
  __FREETRUST_GA_INITIALIZED__?: boolean
  [key: string]: unknown
}

const GA_MEASUREMENT_ID_RE = /^[A-Za-z0-9-]{6,64}$/

export function applyGoogleAnalyticsConsent(
  target: GoogleAnalyticsTarget,
  measurementId: string,
  allowed: boolean,
): void {
  if (!GA_MEASUREMENT_ID_RE.test(measurementId)) return

  target[`ga-disable-${measurementId}`] = !allowed
  target.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__ = allowed

  if (typeof target.gtag !== 'function') return
  target.gtag('consent', 'update', {
    analytics_storage: allowed ? 'granted' : 'denied',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  })
}

export function sendGoogleAnalyticsPageView(
  target: GoogleAnalyticsTarget,
  measurementId: string,
  page: { path: string; location: string; title: string },
): boolean {
  if (!GA_MEASUREMENT_ID_RE.test(measurementId)
    || target[`ga-disable-${measurementId}`] === true
    || target.__FREETRUST_ANALYTICS_CONSENT_ALLOWED__ !== true
    || typeof target.gtag !== 'function') {
    return false
  }

  target.gtag('event', 'page_view', {
    page_path: page.path,
    page_location: page.location,
    page_title: page.title,
  })
  return true
}
