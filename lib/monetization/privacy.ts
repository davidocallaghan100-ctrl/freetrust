import { createHmac, randomUUID } from 'node:crypto'
import type { NextRequest } from 'next/server'
import {
  ANALYTICS_CONSENT_COOKIE as SHARED_ANALYTICS_CONSENT_COOKIE,
  hasAnalyticsConsentCookieValue,
} from '../analytics-consent.ts'

export const ANALYTICS_CONSENT_COOKIE = SHARED_ANALYTICS_CONSENT_COOKIE
export const ANONYMOUS_PROFILE_VIEWS_DEFAULT = true

export const PROFILE_VIEW_OWNER_TYPES = ['personal', 'business', 'organisation'] as const
export type ProfileViewOwnerType = typeof PROFILE_VIEW_OWNER_TYPES[number]

export type ProfileViewRequest = {
  ownerType: ProfileViewOwnerType
  ownerId: string
  viewToken: string
}

type ConsentPayload = { analytics?: boolean; adMeasurement?: boolean; version?: number }

export function getConsentFromRequest(request: NextRequest): ConsentPayload {
  const raw = request.cookies.get(ANALYTICS_CONSENT_COOKIE)?.value
  if (!raw || raw.length > 256) return {}
  try {
    const decoded = decodeURIComponent(raw)
    const value = JSON.parse(decoded) as ConsentPayload
    const currentVersion = Number(value.version) === 2
    return {
      analytics: currentVersion && value.analytics === true,
      adMeasurement: currentVersion && value.adMeasurement === true,
      version: currentVersion ? 2 : undefined,
    }
  } catch {
    return {}
  }
}

export function hasAnalyticsConsent(request: NextRequest): boolean {
  return hasAnalyticsConsentCookieValue(request.cookies.get(ANALYTICS_CONSENT_COOKIE)?.value)
}

export function hasAdMeasurementConsent(request: NextRequest): boolean {
  return getConsentFromRequest(request).adMeasurement === true
}

function getDigestSecret(): string {
  const secret = process.env.ANALYTICS_HASH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret || secret.length < 24) throw new Error('Analytics digest secret is not configured')
  return secret
}

export function hashVisitorKey(value: string): string {
  return createHmac('sha256', getDigestSecret()).update(value).digest('hex')
}

export function newSessionKey(): string {
  return randomUUID()
}

export function isKnownCrawler(userAgent: string | null): boolean {
  if (!userAgent) return true
  return /bot|crawler|spider|slurp|facebookexternalhit|whatsapp|preview|headless|monitoring|uptime|google-inspectiontool/i.test(userAgent)
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isProfileViewOwnerType(value: unknown): value is ProfileViewOwnerType {
  return typeof value === 'string' && PROFILE_VIEW_OWNER_TYPES.includes(value as ProfileViewOwnerType)
}

/**
 * Parse only the public target and a short-lived dedupe token from the body.
 * Visitor identity is deliberately not an accepted input; callers must derive
 * it from the authenticated server session and persisted privacy preference.
 */
export function parseProfileViewRequest(value: unknown): ProfileViewRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (!isProfileViewOwnerType(body.ownerType)) return null
  if (typeof body.ownerId !== 'string' || !UUID_RE.test(body.ownerId)) return null
  if (typeof body.viewToken !== 'string' || !UUID_RE.test(body.viewToken)) return null
  return { ownerType: body.ownerType, ownerId: body.ownerId, viewToken: body.viewToken }
}

/**
 * Use only an authenticated session user ID, and only when that user's current
 * persisted preference explicitly opts out of anonymous profile viewing.
 */
export function getOptedInProfileVisitorId(
  sessionUserId: string | null | undefined,
  privacySettings: unknown,
): string | null {
  if (typeof sessionUserId !== 'string' || !UUID_RE.test(sessionUserId)) return null
  if (!privacySettings || typeof privacySettings !== 'object' || Array.isArray(privacySettings)) return null

  const settings = privacySettings as Record<string, unknown>
  if (settings.anonymous_profile_views !== false) return null
  if (settings.profile_visibility !== undefined && settings.profile_visibility !== 'public') return null
  return sessionUserId
}
