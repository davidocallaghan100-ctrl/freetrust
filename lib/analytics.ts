'use client'

import type { ProfileViewOwnerType } from '@/lib/monetization/privacy'
import { hasBrowserAnalyticsConsent } from '@/lib/analytics-consent'

export type AnalyticsEventType =
  | 'profile_view'
  | 'service_view'
  | 'product_view'
  | 'post_view'
  | 'post_like'
  | 'post_comment'
  | 'post_share'
  | 'service_enquiry'
  | 'product_enquiry'
  | 'message_received'
  | 'follower_gained'
  | 'profile_search_appearance'

export type AnalyticsEntityType =
  | 'profile'
  | 'service'
  | 'product'
  | 'post'
  | 'message'
  | 'follower'
  | 'search'

export type TrackEventInput = {
  userId: string | null | undefined
  eventType: Exclude<AnalyticsEventType, 'profile_view'>
  entityType?: AnalyticsEntityType | null
  entityId?: string | null
  metadata?: Record<string, unknown> | null
}

function isUuid(value: string | null | undefined): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

export async function trackEvent(input: TrackEventInput): Promise<string | null> {
  if (!isUuid(input.userId)) return null
  if (input.entityId && !isUuid(input.entityId)) return null
  if ((input.eventType as AnalyticsEventType) === 'profile_view') return null
  if (!hasBrowserAnalyticsConsent()) return null

  try {
    const response = await fetch('/api/analytics/events', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (!response.ok) return null
    const data = await response.json() as { id?: unknown }
    return typeof data.id === 'string' ? data.id : null
  } catch {
    return null
  }
}

export function trackEventOnce(sessionKey: string, input: TrackEventInput): void {
  if (typeof window === 'undefined') return
  if (!hasBrowserAnalyticsConsent()) return
  const key = `freetrust.analytics.${sessionKey}`
  try {
    if (window.sessionStorage.getItem(key)) return
    window.sessionStorage.setItem(key, '1')
  } catch {
    // If storage is blocked, still try the analytics write once for this render.
  }
  void trackEvent(input)
}

const profileViewInFlight = new Set<string>()
const profileViewCompleted = new Set<string>()
const profileViewTokens = new Map<string, string>()

function createProfileViewToken(): string | null {
  try {
    return window.crypto.randomUUID()
  } catch {
    return null
  }
}

/** Record a public profile view without sending visitor identity from the client. */
export function trackProfileViewOnce(ownerType: ProfileViewOwnerType, ownerId: string): void {
  if (typeof window === 'undefined' || !isUuid(ownerId)) return
  if (!hasBrowserAnalyticsConsent()) return

  const key = `freetrust.profile-view.v1.${ownerType}.${ownerId}`
  if (profileViewCompleted.has(key) || profileViewInFlight.has(key)) return

  let token: string | null = null
  try {
    if (window.sessionStorage.getItem(`${key}.sent`) === '1') {
      profileViewCompleted.add(key)
      return
    }
    token = window.sessionStorage.getItem(`${key}.token`)
    if (!token || !isUuid(token)) {
      token = createProfileViewToken()
      if (!token) return
      window.sessionStorage.setItem(`${key}.token`, token)
    }
  } catch {
    token = profileViewTokens.get(key) ?? createProfileViewToken()
  }

  if (!token) return
  profileViewTokens.set(key, token)
  profileViewInFlight.add(key)

  void fetch('/api/analytics/profile-view', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerType, ownerId, viewToken: token }),
  })
    .then(response => {
      if (!response.ok) return
      profileViewCompleted.add(key)
      try {
        window.sessionStorage.setItem(`${key}.sent`, '1')
      } catch {
        // The in-memory completion set still prevents repeated writes this tab.
      }
    })
    .catch(() => {
      // Keep the same token for a safe retry on a later render.
    })
    .finally(() => profileViewInFlight.delete(key))
}
