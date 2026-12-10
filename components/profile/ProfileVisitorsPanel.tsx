'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import type { ProfileViewOwnerType } from '@/lib/monetization/privacy'

type RangeDays = 7 | 30 | 90
type Visitor = {
  displayName: string
  username: string | null
  avatarUrl: string | null
  firstSeenAt: string
  lastSeenAt: string
  visitCount: number
}
type VisitorsResponse = {
  totalViews?: number
  visitors?: Visitor[]
  nextOffset?: number | null
  upgradeRequired?: boolean
  error?: string
}

const RANGE_OPTIONS: RangeDays[] = [7, 30, 90]
const DAY_LABELS: Record<RangeDays, string> = { 7: '7 days', 30: '30 days', 90: '90 days' }

function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map(part => part[0] ?? '').join('').toUpperCase() || 'FT'
}

function displayDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export default function ProfileVisitorsPanel({
  ownerType = 'personal',
  ownerId,
  variant = 'dark',
}: {
  ownerType?: ProfileViewOwnerType
  ownerId?: string
  variant?: 'light' | 'dark'
}) {
  const [days, setDays] = useState<RangeDays>(30)
  const [visitors, setVisitors] = useState<Visitor[]>([])
  const [totalViews, setTotalViews] = useState(0)
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [upgradeRequired, setUpgradeRequired] = useState(false)
  const [retryKey, setRetryKey] = useState(0)

  const colors = variant === 'light'
    ? {
        surface: '#FFFFFF', soft: '#F4F7FC', border: 'rgba(27,79,138,0.14)',
        text: '#0A1628', muted: '#6B7A90', accent: '#1B4F8A', teal: '#0D9488',
      }
    : {
        surface: 'var(--ft-surface)', soft: 'var(--ft-bg)', border: 'var(--ft-border-strong)',
        text: 'var(--ft-text)', muted: 'var(--ft-text-tertiary)', accent: 'var(--ft-accent)', teal: '#34d399',
      }

  const loadPage = useCallback(async (offset: number, append: boolean) => {
    if (ownerType !== 'personal' && !ownerId) {
      setLoading(false)
      setError('Choose an account before viewing its profile visitors.')
      return
    }

    if (append) setLoadingMore(true)
    else {
      setLoading(true)
      setError('')
      setUpgradeRequired(false)
    }

    try {
      const query = new URLSearchParams({ ownerType, days: String(days), offset: String(offset) })
      if (ownerId) query.set('ownerId', ownerId)
      const response = await fetch(`/api/analytics/visitors?${query.toString()}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      })
      const payload = await response.json().catch(() => ({})) as VisitorsResponse

      if (!response.ok) {
        if (response.status === 402 && payload.upgradeRequired) setUpgradeRequired(true)
        throw new Error(payload.error ?? 'Profile visitor analytics could not be loaded.')
      }

      const nextVisitors = Array.isArray(payload.visitors) ? payload.visitors : []
      setVisitors(current => append ? [...current, ...nextVisitors] : nextVisitors)
      setTotalViews(Number(payload.totalViews) || 0)
      setNextOffset(typeof payload.nextOffset === 'number' ? payload.nextOffset : null)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Profile visitor analytics could not be loaded.')
      if (!append) {
        setVisitors([])
        setTotalViews(0)
        setNextOffset(null)
      }
    } finally {
      setLoading(false)
      setLoadingMore(false)
    }
  }, [days, ownerId, ownerType])

  useEffect(() => {
    void loadPage(0, false)
  }, [loadPage, retryKey])

  const setRange = (range: RangeDays) => {
    if (range === days) return
    setDays(range)
    setVisitors([])
    setNextOffset(null)
  }

  return (
    <section
      aria-labelledby="profile-visitors-title"
      style={{
        background: colors.surface,
        border: `1px solid ${colors.border}`,
        borderRadius: 20,
        padding: 'clamp(16px, 3vw, 22px)',
        color: colors.text,
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0, flex: '1 1 260px' }}>
          <div style={{ color: colors.accent, fontSize: 11, fontWeight: 850, letterSpacing: '0.1em', textTransform: 'uppercase' }}>
            Profile analytics
          </div>
          <h2 id="profile-visitors-title" style={{ margin: '5px 0 4px', fontSize: 20, lineHeight: 1.2, letterSpacing: '-0.025em' }}>
            Profile visitors
          </h2>
          <p style={{ margin: 0, color: colors.muted, fontSize: 13, lineHeight: 1.55 }}>
            Anonymous views are included in the count. A visitor appears by name only while their public profile is visible and they have opted out of anonymous viewing.
          </p>
        </div>
        <div
          aria-label="Visitor history range"
          style={{ display: 'flex', gap: 4, padding: 4, borderRadius: 12, background: colors.soft, border: `1px solid ${colors.border}` }}
        >
          {RANGE_OPTIONS.map(option => (
            <button
              key={option}
              type="button"
              aria-pressed={days === option}
              onClick={() => setRange(option)}
              style={{
                minHeight: 40,
                padding: '7px 10px',
                border: 'none',
                borderRadius: 9,
                background: days === option ? colors.accent : 'transparent',
                color: days === option ? '#fff' : colors.muted,
                font: 'inherit',
                fontSize: 12,
                fontWeight: 800,
                cursor: 'pointer',
              }}
            >
              {option}d
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 16 }}>
        <div style={{ background: colors.soft, border: `1px solid ${colors.border}`, borderRadius: 12, padding: '10px 13px', minWidth: 120 }}>
          <div style={{ color: colors.muted, fontSize: 10, fontWeight: 800, letterSpacing: '0.08em', textTransform: 'uppercase' }}>Profile views</div>
          <div style={{ color: colors.text, fontSize: 23, fontWeight: 900, lineHeight: 1.15, marginTop: 4 }}>
            {loading ? '—' : totalViews.toLocaleString()}
          </div>
          <div style={{ color: colors.muted, fontSize: 11, marginTop: 3 }}>Last {DAY_LABELS[days]}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', flex: '1 1 260px', color: colors.muted, fontSize: 12, lineHeight: 1.55 }}>
          Names and visit timestamps are retained for up to 90 days. Older profile-view records are reduced to daily totals.
        </div>
      </div>

      <div style={{ marginTop: 16, borderTop: `1px solid ${colors.border}` }}>
        {loading ? (
          <div role="status" style={{ padding: '18px 2px', color: colors.muted, fontSize: 13 }}>Loading profile visitors…</div>
        ) : upgradeRequired ? (
          <div style={{ padding: '18px 2px' }}>
            <p style={{ margin: '0 0 12px', color: colors.muted, fontSize: 13, lineHeight: 1.55 }}>{error}</p>
            <Link href="/upgrade" style={{ display: 'inline-flex', minHeight: 44, alignItems: 'center', padding: '0 14px', borderRadius: 10, background: colors.accent, color: '#fff', fontSize: 13, fontWeight: 800, textDecoration: 'none' }}>
              View plans
            </Link>
          </div>
        ) : error ? (
          <div style={{ padding: '18px 2px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <p style={{ margin: 0, color: colors.muted, fontSize: 13 }}>{error}</p>
            <button type="button" onClick={() => setRetryKey(value => value + 1)} style={{ minHeight: 42, border: `1px solid ${colors.border}`, borderRadius: 10, padding: '0 13px', background: colors.soft, color: colors.text, font: 'inherit', fontSize: 12, fontWeight: 800, cursor: 'pointer' }}>
              Try again
            </button>
          </div>
        ) : visitors.length === 0 ? (
          <div style={{ padding: '18px 2px', color: colors.muted, fontSize: 13, lineHeight: 1.6 }}>
            {totalViews > 0
              ? 'No one in this period is currently sharing their identity. Your total still includes anonymous views.'
              : 'No profile views in this period yet.'}
          </div>
        ) : (
          <>
            <div style={{ display: 'grid', gap: 2 }}>
              {visitors.map((visitor, index) => (
                <article
                  key={`${visitor.username ?? visitor.displayName}:${visitor.lastSeenAt}:${index}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 2px', borderBottom: index === visitors.length - 1 ? 'none' : `1px solid ${colors.border}`, minWidth: 0 }}
                >
                  <div aria-hidden="true" style={{ width: 42, height: 42, flex: '0 0 42px', borderRadius: 14, overflow: 'hidden', background: colors.soft, border: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: colors.accent, fontSize: 12, fontWeight: 900 }}>
                    {visitor.avatarUrl
                      ? <img src={visitor.avatarUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      : initials(visitor.displayName)}
                  </div>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ color: colors.text, fontSize: 14, fontWeight: 850, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{visitor.displayName}</div>
                    <div style={{ color: colors.muted, fontSize: 12, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {visitor.username ? `@${visitor.username} · ` : ''}Last seen {displayDate(visitor.lastSeenAt)} · {visitor.visitCount} visit{visitor.visitCount === 1 ? '' : 's'} in 90 days
                    </div>
                  </div>
                  <span aria-hidden="true" style={{ width: 9, height: 9, flex: '0 0 9px', borderRadius: 999, background: colors.teal }} />
                </article>
              ))}
            </div>
            {nextOffset !== null && (
              <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 12 }}>
                <button
                  type="button"
                  onClick={() => void loadPage(nextOffset, true)}
                  disabled={loadingMore}
                  style={{ minHeight: 44, padding: '0 16px', borderRadius: 11, border: `1px solid ${colors.border}`, background: colors.soft, color: colors.text, font: 'inherit', fontSize: 12, fontWeight: 850, cursor: loadingMore ? 'wait' : 'pointer', opacity: loadingMore ? 0.7 : 1 }}
                >
                  {loadingMore ? 'Loading…' : 'Load more visitors'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}
