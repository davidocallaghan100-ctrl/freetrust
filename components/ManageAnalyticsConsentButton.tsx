'use client'

import { ANALYTICS_CONSENT_OPEN_EVENT } from '@/lib/analytics-consent'

export default function ManageAnalyticsConsentButton() {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new CustomEvent(ANALYTICS_CONSENT_OPEN_EVENT))}
      className="mt-4 inline-flex min-h-11 items-center justify-center rounded-xl border border-[var(--ft-border-strong)] bg-[var(--ft-surface)] px-4 py-2 text-sm font-semibold text-[var(--ft-text)] transition hover:border-[var(--ft-accent)] hover:text-[var(--ft-accent)]"
    >
      Cookie preferences
    </button>
  )
}
