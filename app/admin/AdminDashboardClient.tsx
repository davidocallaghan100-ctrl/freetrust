'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import AdsAdminSection from './AdsAdminSection'
import { GrowthPerformance, PaidAdsPerformance } from './AdminDashboardVisuals'
import { FINANCE_METRICS, type FinanceMetric } from '@/lib/admin/analytics/finance'
import { formatMonthlyAmount, type PlatformCostReport } from '@/lib/admin/analytics/platform-costs'
import PlatformSubscriptionCosts from './PlatformSubscriptionCosts'

type ChartPoint = { label: string; value: number }
type NamedCount = { name: string; count: number }
type OverviewSeriesPoint = { day: string; value: number }
type OverviewCoverage = { label: string; available: boolean; detail: string }
type PaidAdsSummary = {
  available: boolean
  note?: string
  currency?: 'eur'
  period?: { start: string; end: string; startDate: string; endDateExclusive: string }
  campaigns?: {
    totalLivePaid: number
    activeLivePaid: number
    pendingApprovalLivePaid: number
    paidFundingRecordsCents: number
    paidFundingRecordCount: number
    reconciliationRequiredFundingAmountCents: number
    reconciliationRequiredFundingRecordCount: number
    campaignFundingLedgerCents: number
    currentUnspentBalanceCents: number
    campaignSpendLedgerCents: number
    fundingReconciled: boolean
  }
  selectedPeriod?: {
    impressions: number
    clicks: number
    spendCents: number
    clickLogCount: number
    clickLogSpendCents: number
    clickCountReconciled: boolean
    spendReconciled: boolean
    daily: {
      day: string
      impressions: number
      clicks: number
      spendCents: number
      clickCountReconciled: boolean
      spendReconciled: boolean
    }[]
  }
}
type ModerationProfile = { id: string; full_name: string | null; username?: string | null; avatar_url: string | null }
type ModerationReport = {
  id: string
  reporter_id: string
  reported_user_id: string | null
  post_id: string | null
  content_type: string
  reason: string
  details: string | null
  status: 'open' | 'reviewing' | 'resolved' | 'dismissed'
  created_at: string
  resolved_at: string | null
  resolution: string | null
  reporter: ModerationProfile | null
  reported_user: ModerationProfile | null
}

type AdminPayload = {
  queriedAt: string
  adminEmail: string
  adminAccess: {
    owner: string
    mode: string
    approvedEmails: string[]
    currentEmail: string
    nonAdminPageBehavior: string
    nonAdminApiBehavior: string
    protectionLayers: { layer: string; behavior: string }[]
  }
  dataSource: {
    supabaseProjectRef: string
    emailTablesFound: Record<string, boolean>
    emailDeliveryQuery: string
    errors: { source: string; error: string }[]
  }
  website: {
    tokenConfigured: boolean
    consentVerified: boolean
    metricsAvailable: boolean
    gateStatus: 'withheld' | 'available'
    dashboardUrl: string
    note: string
    dailyPageViews: number | null
    weeklyPageViews: number | null
    monthlyPageViews: number | null
    uniqueVisitors: number | null
    topPages: NamedCount[]
    bounceIndicators: NamedCount[]
  }
  users: {
    total: number | null
    new7: number
    new30: number
    byCountry: NamedCount[]
    byRegion: NamedCount[]
    signupSeries: ChartPoint[]
    verified: number | null
    unverified: number | null
    withTrustCoin: number
    withoutTrustCoin: number
  }
  trustScores: {
    available: boolean
    note: string
    average: number | null
    histogram: ChartPoint[]
    topUsers: { name: string; score: number }[]
    trend: ChartPoint[]
  }
  marketplace: {
    totalActive: number | null
    new7: number
    new30: number
    byCategory: NamedCount[]
    byLocation: NamedCount[]
    topListings: { id: string; title: string; views: number; saves: number; status: string; productType: string }[]
    externalProductClicks: number
  }
  messaging: { total: number; last7: number; last30: number; activeThreads: NamedCount[]; averagePerUser: number }
  emailNotifications: {
    totalSent: number
    sent7: number
    sent30: number
    successRate: number
    typeBreakdown: NamedCount[]
    mostTriggeredType: NamedCount | null
    optInEnabled: number
    optInDisabled: number
    optInRate: number
    recent: { type: string; sentAt: string; status: string }[]
    dedicatedLoggingImplemented: boolean
    emptyStateSchema: string
  }
  engagement: {
    dau: number | null
    wau: number | null
    mau: number | null
    eventSeries: ChartPoint[]
    eventsByType: NamedCount[]
    lastLoginBuckets: NamedCount[]
    averageSessionCountPerUser: number | null
    sessionMetricsAvailable: boolean
    sessionMetricsNote: string
  }
  trustCoin: {
    inCirculation: number
    transactions30: number
    byType: NamedCount[]
    trend: ChartPoint[]
    topEarners: { userId: string; name: string; balance: number; lifetime: number }[]
    topSpenders: { userId: string; name: string; spent: number }[]
  }
  platformHealth: {
    databaseConnected: boolean
    authActive: boolean
    majorTables: { table: string; count: number; error: string | null }[]
    recentAuthErrors: unknown[]
    failedSignups: unknown[]
  }
  contentActivity: { feedPosts: number; feedComments: number; feedPostTypes: NamedCount[] }
  orders: { total: number; last30: number; byStatus: NamedCount[] }
  overview: {
    period: {
      key: string
      label: string
      timeZone: string
      start: string
      end: string
      previousStart: string
      previousEnd: string
      startDate: string
      endDateExclusive: string
      dayCount: number
    }
    members: {
      total: number | null
      verified: number | null
      verifiedRate: number | null
      newRegistrations: number | null
      previousRegistrations: number | null
      growthPercent: number | null
      seriesAvailable: boolean
      seriesNote: string | null
      series: OverviewSeriesPoint[]
    }
    listings: {
      active: number | null
      created: number | null
      previousCreated: number | null
      growthPercent: number | null
      seriesAvailable: boolean
      seriesNote: string | null
      series: OverviewSeriesPoint[]
    }
    unavailable: {
      activeUsers: string
      organisations: string
      orders: string
      revenue: string
      costs: string
      websiteTraffic: string
    }
    coverage: OverviewCoverage[]
  }
  paidAds: PaidAdsSummary
}

const SECTIONS = [
  ['overview', 'Overview'],
  ['finance', 'Financial Intelligence'],
  ['platform-costs', 'Monthly subscriptions'],
  ['growth', 'Growth'],
  ['website-traffic', 'Website traffic'],
  ['paid-ads', 'Paid ads'],
  ['marketplace', 'Marketplace'],
  ['users', 'Members'],
  ['moderation', 'Moderation'],
  ['david-only', 'Access & audit'],
  ['trust', 'Trust & Trust Coin'],
  ['messaging', 'Messaging'],
  ['email', 'Email & support'],
  ['engagement', 'Engagement'],
  ['health', 'Platform health'],
  ['ads', 'Ads & placements'],
] as const

function fmt(value: number | null | undefined): string {
  if (value == null) return '—'
  return value.toLocaleString('en-IE')
}

function fmtEurCents(value: number | null | undefined): string {
  if (value == null || !Number.isSafeInteger(value)) return '—'
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(value / 100)
}

function fmtDate(value: string): string {
  if (!value) return '—'
  return new Date(value).toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Dublin' })
}

function StatCard({ label, value, sub, accent = 'var(--ft-accent)' }: { label: string; value: string; sub?: string; accent?: string }) {
  return (
    <div className="ft-admin-card ft-admin-stat" style={{ borderColor: `${accent}33` }}>
      <div className="ft-admin-stat-value" style={{ color: accent }}>{value}</div>
      <div className="ft-admin-stat-label">{label}</div>
      {sub ? <div className="ft-admin-stat-sub">{sub}</div> : null}
    </div>
  )
}

function EmptyState({ children }: { children: React.ReactNode }) {
  return <div className="ft-admin-empty">{children}</div>
}

function SectionCard({ id, title, updatedAt, onRefresh, loading, children }: {
  id: string
  title: string
  updatedAt: string
  onRefresh: () => void
  loading: boolean
  children: React.ReactNode
}) {
  return (
    <section id={id} className="ft-admin-section">
      <div className="ft-admin-section-head">
        <div>
          <h2>{title}</h2>
          <p>Last updated {fmtDate(updatedAt)}</p>
        </div>
        <button type="button" onClick={onRefresh} disabled={loading} className="ft-admin-refresh">
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      {children}
    </section>
  )
}

function ChartShell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="ft-admin-card ft-admin-chart-card">
      <h3>{title}</h3>
      {children}
    </div>
  )
}

function FinanceMetricCard({ metric, statusOverride, noteOverride, valueOverride }: {
  metric: FinanceMetric
  statusOverride?: string
  noteOverride?: string
  valueOverride?: string
}) {
  const status = statusOverride ?? metric.status
  return (
    <article className="ft-admin-finance-metric">
      <div className="ft-admin-finance-metric-head">
        <span className="ft-admin-finance-icon" aria-hidden="true">{metric.symbol}</span>
        <h3>{metric.label}</h3>
      </div>
      <strong className="ft-admin-finance-value" aria-label={`${metric.label}: ${valueOverride ?? 'unavailable'}`}>{valueOverride ?? '—'}</strong>
      <span className="ft-admin-finance-status" data-state={status} role="status">{status}</span>
      <small>{noteOverride ?? metric.note}</small>
    </article>
  )
}

function ExecutiveMetricCard({
  label,
  value,
  status,
  note,
  symbol,
  accent,
}: {
  label: string
  value: string
  status: string
  note: string
  symbol: string
  accent: string
}) {
  return (
    <article className="ft-admin-executive-card" style={{ '--executive-accent': accent } as React.CSSProperties}>
      <div className="ft-admin-executive-head">
        <span className="ft-admin-executive-icon" aria-hidden="true">{symbol}</span>
        <h3>{label}</h3>
      </div>
      <strong className="ft-admin-executive-value">{value}</strong>
      <span className="ft-admin-executive-status" data-state={status}>{status}</span>
      <small>{note}</small>
    </article>
  )
}

function platformCostRunRate(report: PlatformCostReport | null): string {
  if (!report?.currentRunRate.length) return '—'
  return report.currentRunRate
    .map(total => formatMonthlyAmount(total.amountMinor, total.currency))
    .join(' · ')
}

function BarViz({ data, color = 'var(--ft-accent)' }: { data: ChartPoint[]; color?: string }) {
  if (!data.some(point => point.value > 0)) return <EmptyState>No data yet.</EmptyState>
  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
        <CartesianGrid stroke="rgba(148,163,184,0.12)" strokeDasharray="3 3" />
        <XAxis dataKey="label" tick={{ fill: 'var(--ft-text-tertiary)', fontSize: 10 }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
        <YAxis tick={{ fill: 'var(--ft-text-tertiary)', fontSize: 10 }} tickLine={false} axisLine={false} allowDecimals={false} />
        <Tooltip contentStyle={{ background: 'var(--ft-bg)', border: '1px solid rgba(56,189,248,0.25)', borderRadius: 10, color: '#e2e8f0' }} />
        <Bar dataKey="value" fill={color} radius={[6, 6, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  )
}

function LineViz({ data, color = '#34d399' }: { data: ChartPoint[]; color?: string }) {
  if (!data.some(point => point.value > 0)) return <EmptyState>No data yet.</EmptyState>
  return (
    <ResponsiveContainer width="100%" height={220}>
      <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
        <CartesianGrid stroke="rgba(148,163,184,0.12)" strokeDasharray="3 3" />
        <XAxis dataKey="label" tick={{ fill: 'var(--ft-text-tertiary)', fontSize: 10 }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
        <YAxis tick={{ fill: 'var(--ft-text-tertiary)', fontSize: 10 }} tickLine={false} axisLine={false} allowDecimals={false} />
        <Tooltip contentStyle={{ background: 'var(--ft-bg)', border: '1px solid rgba(52,211,153,0.25)', borderRadius: 10, color: '#e2e8f0' }} />
        <Line type="monotone" dataKey="value" stroke={color} strokeWidth={2.5} dot={false} />
      </LineChart>
    </ResponsiveContainer>
  )
}

function CountList({ rows, limit = 8 }: { rows: NamedCount[]; limit?: number }) {
  const visible = rows.slice(0, limit)
  if (!visible.length) return <EmptyState>No data yet.</EmptyState>
  const max = Math.max(...visible.map(row => row.count), 1)
  return (
    <div className="ft-admin-count-list">
      {visible.map(row => (
        <div key={row.name} className="ft-admin-count-row">
          <span>{row.name}</span>
          <div><i style={{ width: `${Math.max((row.count / max) * 100, 5)}%` }} /></div>
          <strong>{fmt(row.count)}</strong>
        </div>
      ))}
    </div>
  )
}

function DataTable({ headers, rows }: { headers: string[]; rows: React.ReactNode[][] }) {
  if (!rows.length) return <EmptyState>No data yet.</EmptyState>
  return (
    <div className="ft-admin-table-wrap">
      <table className="ft-admin-table">
        <thead><tr>{headers.map(header => <th key={header}>{header}</th>)}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  )
}

export default function AdminDashboardClient() {
  const [data, setData] = useState<AdminPayload | null>(null)
  const [platformCosts, setPlatformCosts] = useState<PlatformCostReport | null>(null)
  const [platformCostsLoading, setPlatformCostsLoading] = useState(true)
  const [platformCostsError, setPlatformCostsError] = useState('')
  const [moderationReports, setModerationReports] = useState<ModerationReport[]>([])
  const [loading, setLoading] = useState(true)
  const [moderationLoading, setModerationLoading] = useState(true)
  const [error, setError] = useState('')
  const [moderationError, setModerationError] = useState('')
  const [now, setNow] = useState(() => new Date())
  const [overviewRange, setOverviewRange] = useState('30d')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const overviewRequestId = useRef(0)
  const platformCostsRequestId = useRef(0)

  const loadData = useCallback(async () => {
    if (overviewRange === 'custom' && (!customFrom || !customTo)) {
      setError('Choose both a start and end date to load a custom overview.')
      return
    }

    const requestId = ++overviewRequestId.current
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams({ range: overviewRange })
      if (overviewRange === 'custom') {
        params.set('from', customFrom)
        params.set('to', customTo)
      }
      const res = await fetch(`/api/admin/analytics?${params.toString()}`, { cache: 'no-store' })
      if (!res.ok) throw new Error(`Admin analytics failed with ${res.status}`)
      const payload = await res.json() as AdminPayload
      if (requestId === overviewRequestId.current) setData(payload)
    } catch (err) {
      if (requestId === overviewRequestId.current) setError(err instanceof Error ? err.message : 'Unable to load admin analytics')
    } finally {
      if (requestId === overviewRequestId.current) setLoading(false)
    }
  }, [overviewRange, customFrom, customTo])

  const loadPlatformCosts = useCallback(async () => {
    const requestId = ++platformCostsRequestId.current
    setPlatformCostsLoading(true)
    setPlatformCostsError('')
    try {
      const response = await fetch('/api/admin/platform-costs', { cache: 'no-store' })
      const payload = await response.json() as PlatformCostReport & { available?: boolean; error?: string }
      if (!response.ok || payload.available !== true) {
        throw new Error(payload.error ?? 'Subscription cost history is unavailable')
      }
      if (requestId === platformCostsRequestId.current) setPlatformCosts(payload)
    } catch (cause) {
      if (requestId === platformCostsRequestId.current) {
        setPlatformCosts(null)
        setPlatformCostsError(cause instanceof Error ? cause.message : 'Subscription cost history is unavailable')
      }
    } finally {
      if (requestId === platformCostsRequestId.current) setPlatformCostsLoading(false)
    }
  }, [])

  const loadModeration = useCallback(async () => {
    setModerationLoading(true)
    setModerationError('')
    try {
      const res = await fetch('/api/admin/moderation', { cache: 'no-store' })
      if (!res.ok) throw new Error(`Moderation queue failed with ${res.status}`)
      const payload = await res.json() as { reports?: ModerationReport[] }
      setModerationReports(payload.reports ?? [])
    } catch (err) {
      setModerationError(err instanceof Error ? err.message : 'Unable to load moderation queue')
    } finally {
      setModerationLoading(false)
    }
  }, [])

  const resolveModerationReport = useCallback(async (reportId: string, status: 'reviewing' | 'resolved' | 'dismissed') => {
    const resolution = status === 'reviewing' ? 'Under review' : window.prompt(status === 'resolved' ? 'Resolution note' : 'Dismissal note', status === 'resolved' ? 'Reviewed and actioned.' : 'Reviewed and dismissed.')
    if (resolution === null) return
    try {
      const res = await fetch(`/api/admin/moderation/${reportId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, resolution }),
      })
      if (!res.ok) throw new Error('Could not update moderation report')
      await loadModeration()
    } catch (err) {
      setModerationError(err instanceof Error ? err.message : 'Could not update moderation report')
    }
  }, [loadModeration])

  useEffect(() => {
    if (overviewRange !== 'custom' || (customFrom && customTo)) loadData()
  }, [loadData, overviewRange, customFrom, customTo])
  useEffect(() => { loadPlatformCosts() }, [loadPlatformCosts])
  useEffect(() => { loadModeration() }, [loadModeration])
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 30000)
    return () => window.clearInterval(id)
  }, [])

  const updatedAt = data?.queriedAt ?? new Date().toISOString()
  const nav = useMemo(() => SECTIONS, [])

  return (
    <main className="ft-admin-shell" id="main-content">
      <style>{`
        .ft-admin-shell{min-height:100vh;background:radial-gradient(circle at top left,rgba(56,189,248,.14),transparent 32rem),#07111f;color:#e2e8f0;font-family:var(--font-geist-sans),system-ui,sans-serif;display:grid;grid-template-columns:260px minmax(0,1fr)}
        .ft-admin-sidebar{position:sticky;top:0;height:100vh;border-right:1px solid rgba(56,189,248,.14);background:rgba(7,17,31,.86);backdrop-filter:blur(18px);padding:1.15rem;overflow:auto}
        .ft-admin-brand{display:flex;align-items:center;gap:.75rem;padding:.6rem .55rem 1.1rem;border-bottom:1px solid rgba(148,163,184,.1);margin-bottom:1rem}.ft-admin-logo{width:38px;height:38px;border-radius:14px;background:linear-gradient(135deg,var(--ft-accent),#00d4aa);display:grid;place-items:center;color:#06111f;font-weight:900}.ft-admin-brand strong{display:block}.ft-admin-brand span{display:block;color:var(--ft-text-tertiary);font-size:.78rem;margin-top:.1rem}
        .ft-admin-nav{display:grid;gap:.35rem}.ft-admin-nav a{display:block;padding:.72rem .78rem;border-radius:13px;color:var(--ft-text-secondary);font-size:.88rem;font-weight:750}.ft-admin-nav a:hover{background:rgba(56,189,248,.1);color:#e0f2fe}.ft-admin-secure{margin-top:1.25rem;padding:.8rem;border-radius:16px;border:1px solid rgba(52,211,153,.25);background:rgba(52,211,153,.07);font-size:.76rem;color:#86efac;line-height:1.5}
        .ft-admin-main{min-width:0;padding:1.25rem 1.4rem 3rem}.ft-admin-topbar{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1.2rem;padding:1rem 1.05rem;border:1px solid rgba(56,189,248,.13);border-radius:22px;background:rgba(15,23,42,.72);box-shadow:0 24px 80px rgba(0,0,0,.25)}.ft-admin-topbar h1{font-size:clamp(1.45rem,2.8vw,2.15rem);margin:0;letter-spacing:-.04em}.ft-admin-topbar p{margin:.25rem 0 0;color:var(--ft-text-tertiary);font-size:.88rem}.ft-admin-email{text-align:right;color:var(--ft-text-secondary);font-size:.82rem}.ft-admin-email strong{display:block;color:#e2e8f0;margin-bottom:.2rem}
        .ft-admin-section{scroll-margin-top:1rem;margin-bottom:1.25rem}.ft-admin-section-head{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin:1.4rem 0 .75rem}.ft-admin-section h2{margin:0;font-size:1.05rem}.ft-admin-section p{margin:.15rem 0 0;color:var(--ft-text-tertiary);font-size:.78rem}.ft-admin-refresh{min-height:44px;padding:.55rem .85rem;border-radius:12px;border:1px solid rgba(56,189,248,.22);background:rgba(56,189,248,.08);color:var(--ft-accent);font-weight:800;font-size:.82rem}.ft-admin-refresh:disabled{opacity:.6}
        .ft-admin-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.8rem}.ft-admin-two{display:grid;grid-template-columns:1fr 1fr;gap:.8rem}.ft-admin-three{display:grid;grid-template-columns:1fr 1fr 1fr;gap:.8rem}.ft-admin-card{background:linear-gradient(180deg,rgba(15,23,42,.92),rgba(15,23,42,.72));border:1px solid rgba(148,163,184,.14);border-radius:20px;padding:1rem;box-shadow:0 20px 70px rgba(0,0,0,.18);min-width:0}.ft-admin-card h3{font-size:.88rem;margin:0 0 .8rem;color:#f8fafc}.ft-admin-stat-value{font-size:1.75rem;font-weight:900;letter-spacing:-.04em;line-height:1}.ft-admin-stat-label{margin-top:.45rem;color:var(--ft-text-secondary);text-transform:uppercase;letter-spacing:.07em;font-size:.68rem;font-weight:900}.ft-admin-stat-sub{color:var(--ft-text-tertiary);font-size:.76rem;margin-top:.2rem}
        .ft-admin-range-row{display:flex;align-items:flex-end;justify-content:space-between;gap:1rem;margin:.4rem 0 1rem;padding:.85rem 1rem;border:1px solid rgba(148,163,184,.13);border-radius:18px;background:rgba(15,23,42,.54)}.ft-admin-range-controls{display:flex;align-items:flex-end;gap:.65rem;flex-wrap:wrap}.ft-admin-range-field{display:grid;gap:.32rem;color:var(--ft-text-tertiary);font-size:.7rem;font-weight:800;letter-spacing:.04em;text-transform:uppercase}.ft-admin-range-field select,.ft-admin-range-field input{min-height:44px;border:1px solid rgba(148,163,184,.2);border-radius:11px;background:#0b1728;color:#f8fafc;padding:.55rem .7rem;font:inherit;font-size:1rem;text-transform:none;letter-spacing:normal}.ft-admin-range-field select{min-width:170px}.ft-admin-range-field input{min-width:155px}.ft-admin-range-caption{color:var(--ft-text-tertiary);font-size:.76rem;line-height:1.45;text-align:right}.ft-admin-kpi-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.8rem}.ft-admin-kpi{min-height:142px;display:flex;flex-direction:column;justify-content:space-between;padding:1.05rem;border-color:rgba(56,189,248,.16)}.ft-admin-kpi-head{display:flex;align-items:center;justify-content:space-between;gap:.5rem}.ft-admin-kpi-label{color:var(--ft-text-secondary);font-size:.74rem;font-weight:850;letter-spacing:.055em;text-transform:uppercase;line-height:1.3}.ft-admin-kpi-dot{width:9px;height:9px;flex:0 0 9px;border-radius:50%;box-shadow:0 0 14px currentColor}.ft-admin-kpi-dot.is-muted{background:#64748b}.ft-admin-kpi-value{display:block;margin:.8rem 0 .55rem;color:#f8fafc;font-size:clamp(1.45rem,2vw,2rem);font-weight:900;letter-spacing:-.055em;line-height:1.05;overflow-wrap:anywhere}.ft-admin-kpi-foot{display:flex;align-items:center;justify-content:space-between;gap:.5rem;color:var(--ft-text-tertiary);font-size:.74rem;line-height:1.4}.ft-admin-kpi-change{flex:0 0 auto;border-radius:999px;padding:.25rem .45rem;font-size:.72rem;font-weight:850}.ft-admin-kpi-change.is-positive{color:#86efac;background:rgba(52,211,153,.1)}.ft-admin-kpi-change.is-negative{color:#fca5a5;background:rgba(248,113,113,.1)}.ft-admin-kpi-change.is-muted{color:#94a3b8;background:rgba(148,163,184,.1)}.ft-admin-kpi-unavailable{border-style:dashed;background:rgba(15,23,42,.48)}.ft-admin-kpi-unavailable .ft-admin-kpi-value{color:#94a3b8;font-size:1.25rem;letter-spacing:-.025em}.ft-admin-overview-panels{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(280px,.85fr);gap:.8rem;margin-top:.8rem}.ft-admin-overview-bottom{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:.8rem;margin-top:.8rem}.ft-admin-coverage-list{display:grid;gap:.65rem}.ft-admin-coverage-row{display:grid;grid-template-columns:10px minmax(0,1fr);gap:.65rem;align-items:start;padding:.65rem;border:1px solid rgba(148,163,184,.1);border-radius:13px;background:rgba(2,6,23,.2)}.ft-admin-coverage-indicator{width:8px;height:8px;margin-top:.28rem;border-radius:50%;background:#fbbf24}.ft-admin-coverage-indicator.is-available{background:#34d399;box-shadow:0 0 12px rgba(52,211,153,.55)}.ft-admin-coverage-row strong{display:block;color:#e2e8f0;font-size:.8rem}.ft-admin-coverage-row span{display:block;margin-top:.18rem;color:var(--ft-text-tertiary);font-size:.74rem;line-height:1.45}.ft-admin-overview-note{margin:.75rem 0 0;color:var(--ft-text-tertiary);font-size:.75rem;line-height:1.5}
        .ft-admin-chart-card{min-height:290px}.ft-admin-empty{border:1px dashed rgba(148,163,184,.22);border-radius:15px;color:var(--ft-text-tertiary);padding:1.2rem;font-size:.82rem;line-height:1.55;background:rgba(2,6,23,.22)}.ft-admin-note{color:var(--ft-text-secondary);font-size:.82rem;line-height:1.6}.ft-admin-note code,.ft-admin-code{font-family:var(--font-geist-mono),monospace;font-size:.75rem;color:#bae6fd;white-space:pre-wrap;word-break:break-word}.ft-admin-status{display:inline-flex;align-items:center;gap:.35rem;border:1px solid rgba(52,211,153,.22);background:rgba(52,211,153,.08);color:#86efac;border-radius:999px;padding:.28rem .55rem;font-size:.74rem;font-weight:800}.ft-admin-warn{border-color:rgba(251,191,36,.22);background:rgba(251,191,36,.08);color:#fde68a}
        .ft-admin-count-list{display:grid;gap:.72rem}.ft-admin-count-row{display:grid;grid-template-columns:minmax(88px,1.2fr) minmax(80px,2fr) auto;gap:.65rem;align-items:center;font-size:.8rem;color:var(--ft-text-secondary)}.ft-admin-count-row div{height:8px;border-radius:999px;background:rgba(148,163,184,.13);overflow:hidden}.ft-admin-count-row i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,var(--ft-accent),#00d4aa)}.ft-admin-count-row strong{color:#f8fafc}.ft-admin-table-wrap{overflow:auto}.ft-admin-table{width:100%;border-collapse:collapse;min-width:540px}.ft-admin-table th{text-align:left;color:var(--ft-text-tertiary);font-size:.68rem;text-transform:uppercase;letter-spacing:.08em;padding:.65rem;border-bottom:1px solid rgba(148,163,184,.12)}.ft-admin-table td{padding:.7rem .65rem;border-bottom:1px solid rgba(148,163,184,.08);font-size:.8rem;color:var(--ft-text-secondary)}.ft-admin-table tr:last-child td{border-bottom:0}.ft-admin-pill{display:inline-block;padding:.2rem .48rem;border-radius:999px;background:rgba(56,189,248,.1);color:var(--ft-accent);font-size:.72rem;font-weight:800}
        @media(max-width:1050px){.ft-admin-shell{grid-template-columns:1fr}.ft-admin-sidebar{position:relative;height:auto;border-right:0;border-bottom:1px solid rgba(56,189,248,.14)}.ft-admin-nav{display:flex;overflow:auto;padding-bottom:.25rem}.ft-admin-nav a{white-space:nowrap}.ft-admin-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.ft-admin-kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.ft-admin-overview-panels,.ft-admin-overview-bottom{grid-template-columns:1fr}.ft-admin-two,.ft-admin-three{grid-template-columns:1fr}.ft-admin-topbar{flex-direction:column}.ft-admin-email{text-align:left}}
        @media(max-width:560px){.ft-admin-main{padding:.8rem .8rem 2rem}.ft-admin-grid{grid-template-columns:1fr}.ft-admin-kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:.55rem}.ft-admin-kpi{min-height:132px;padding:.78rem;border-radius:15px}.ft-admin-kpi-value{font-size:1.38rem}.ft-admin-kpi-label{font-size:.64rem}.ft-admin-kpi-foot{align-items:flex-start;flex-direction:column;font-size:.7rem}.ft-admin-range-row{align-items:stretch;flex-direction:column;padding:.75rem}.ft-admin-range-controls{display:grid;grid-template-columns:1fr;gap:.55rem}.ft-admin-range-field select,.ft-admin-range-field input{width:100%;font-size:16px}.ft-admin-range-caption{text-align:left}.ft-admin-section-head{align-items:flex-start;flex-direction:column}.ft-admin-refresh{width:100%}.ft-admin-card{border-radius:16px}.ft-admin-count-row{grid-template-columns:1fr auto}.ft-admin-count-row div{grid-column:1/-1;order:3}.ft-admin-topbar{border-radius:18px}.ft-admin-sidebar{padding:.85rem}}
        @media(max-width:350px){.ft-admin-kpi-grid{grid-template-columns:1fr}}
      `}</style>

      <style>{`
        .ft-admin-shell{--ft-accent:#0b8277;--ft-danger:#b64045;--ft-bg:#fff;--ft-text-secondary:#40566d;--ft-text-tertiary:#738397;min-height:100vh;background:#f5f6f2;color:#172b43}
        .ft-admin-sidebar{--ft-accent:#55d2c0;--ft-text-secondary:#d6e2ec;--ft-text-tertiary:#aabccc;background:#09253e;border-right:1px solid #123b56;box-shadow:8px 0 28px rgba(12,34,55,.08)}
        .ft-admin-brand strong{color:#f8fbfc}.ft-admin-brand span{color:#adc0ce}.ft-admin-nav a{color:#cfdae3;text-decoration:none}.ft-admin-nav a:hover{background:rgba(76,202,188,.16);color:#f4fffd}.ft-admin-secure{color:#a7f3d0}
        .ft-admin-main{padding:1.15rem clamp(.9rem,2vw,1.75rem) 3rem}.ft-admin-topbar{background:#fff;border-color:#e1e7e5;box-shadow:0 12px 32px rgba(19,44,64,.06)}.ft-admin-topbar h1{color:#102b47}.ft-admin-topbar p,.ft-admin-email{color:#60748a}.ft-admin-email strong{color:#102b47}
        .ft-admin-section-head h2{color:#102b47}.ft-admin-section p{color:#6e7f90}.ft-admin-card,.ft-admin-finance-bridge,.ft-admin-finance-integrity{background:#fff!important;border-color:#dfe6e5;box-shadow:0 10px 28px rgba(21,47,67,.045);color:#263e56}
        .ft-admin-card h3,.ft-admin-finance-bridge h3,.ft-admin-finance-integrity h3{color:#15304d!important}.ft-admin-card[role=status]{background:#fff8e5!important;border-color:#f1d590!important;color:#805809!important}
        .ft-admin-stat-label,.ft-admin-kpi-label{color:#5c7085}.ft-admin-stat-sub,.ft-admin-kpi-foot{color:#718196}.ft-admin-kpi-value{color:#102b47}.ft-admin-kpi{border-color:#dce6e5}.ft-admin-kpi-change.is-positive{background:#e5f5ed;color:#14734b}.ft-admin-kpi-change.is-negative{background:#fff0ee;color:#a33f3a}
        .ft-admin-range-row{background:#fff;border-color:#dfe6e5;box-shadow:0 6px 18px rgba(21,47,67,.035)}.ft-admin-range-field{color:#687b8d}.ft-admin-range-field select,.ft-admin-range-field input{background:#fff;color:#152c46;border-color:#d4dedf}.ft-admin-range-caption{color:#718196}
        .ft-admin-chart-card{min-height:260px}.ft-admin-empty{background:#f8faf9;border-color:#d8e2e1;color:#6b7e92}.ft-admin-note{color:#50667d}.ft-admin-note code,.ft-admin-code{color:#176e71}.ft-admin-count-row{color:#53677e}.ft-admin-count-row strong{color:#17324e}.ft-admin-count-row div{background:#eaf0ef}.ft-admin-table th{color:#718196;border-color:#e7eceb}.ft-admin-table td{color:#41576d;border-color:#edf0ef}.ft-admin-pill{background:#e8f4f2;color:#126d69}.ft-admin-status{background:#eaf6ef;color:#24724b;border-color:#cce6d5}.ft-admin-warn{background:#fff5de;color:#855c0a;border-color:#f0d99c}
        .ft-admin-finance-disclaimer{display:flex;align-items:flex-start;gap:.65rem;margin:.25rem 0 .9rem;padding:.55rem .75rem;color:#4e4630}.ft-admin-finance-disclaimer p{margin:0;font-size:.86rem;line-height:1.5}.ft-admin-finance-disclaimer strong{color:#21374e}.ft-admin-finance-disclaimer-icon{display:grid;place-items:center;flex:0 0 24px;width:24px;height:24px;border-radius:50%;background:#f1c94b;color:#fff;font-weight:900}
        .ft-admin-finance-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.7rem}.ft-admin-finance-metric{min-height:142px;display:flex;flex-direction:column;align-items:flex-start;justify-content:space-between;gap:.48rem;padding:.9rem;border:1px solid #dce3e2;border-radius:16px;background:#fff;box-shadow:0 7px 18px rgba(21,47,67,.035)}.ft-admin-finance-metric-head{display:flex;align-items:center;gap:.6rem;width:100%;min-width:0}.ft-admin-finance-metric-head h3{margin:0;color:#183451;font-size:.88rem;line-height:1.3}.ft-admin-finance-icon{display:grid;place-items:center;flex:0 0 38px;width:38px;height:38px;border-radius:50%;background:#e6f5f2;color:#108176;font-size:1.05rem;font-weight:900}.ft-admin-finance-metric:nth-child(even) .ft-admin-finance-icon{background:#eaf1fa;color:#316caa}.ft-admin-finance-value{color:#183451;font-size:1.35rem;font-weight:900;line-height:1}.ft-admin-finance-status{display:inline-flex;align-items:center;min-height:27px;padding:.27rem .48rem;border-radius:8px;background:#fff0cf;color:#855609;font-size:.68rem;font-weight:850;line-height:1.25}.ft-admin-finance-metric small{color:#718196;font-size:.7rem;line-height:1.35}
        .ft-admin-finance-lower{display:grid;grid-template-columns:minmax(0,1.75fr) minmax(270px,.9fr);gap:.75rem;margin-top:.75rem}.ft-admin-finance-bridge,.ft-admin-finance-integrity{min-width:0;padding:1rem;border:1px solid #dfe6e5;border-radius:17px;background:#fff}.ft-admin-finance-bridge h3,.ft-admin-finance-integrity h3{display:flex;align-items:center;gap:.55rem;margin:0 0 .75rem;font-size:1rem}.ft-admin-finance-bridge h3 span,.ft-admin-finance-integrity h3 span{color:#16867a}.ft-admin-finance-bridge-empty{min-height:145px;display:grid;align-content:center;justify-items:center;text-align:center;border-top:1px solid #e9eeec;color:#738397}.ft-admin-finance-bridge-empty>span{display:grid;place-items:center;width:66px;height:66px;border-radius:50%;background:#eef3f8;color:#6685a5;font-size:2rem}.ft-admin-finance-bridge-empty p{max-width:360px;margin:.8rem 0;color:#52687e;font-size:.84rem}.ft-admin-finance-bridge>small{display:block;color:#7c8a98;font-size:.7rem;line-height:1.4}.ft-admin-integrity-row{display:grid;grid-template-columns:18px minmax(0,1fr) auto;align-items:start;gap:.5rem;padding:.56rem 0;border-top:1px solid #edf0ef}.ft-admin-integrity-row>span{color:#6484a1;font-size:.9rem}.ft-admin-integrity-row div{display:grid;gap:.13rem;min-width:0}.ft-admin-integrity-row strong{color:#263e56;font-size:.76rem}.ft-admin-integrity-row small{color:#718196;font-size:.68rem;line-height:1.35}.ft-admin-integrity-row b{padding:.22rem .4rem;border-radius:7px;background:#fff0cf;color:#805608;font-size:.65rem;white-space:nowrap}.ft-admin-finance-link{display:inline-flex;align-items:center;gap:.35rem;margin-top:.7rem;color:#08776e;font-size:.78rem;font-weight:850;text-decoration:none}.ft-admin-finance-link:hover{text-decoration:underline}.ft-admin-overview-intro{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin:.1rem 0 .8rem}.ft-admin-overview-intro p{margin:0}
        .ft-admin-overview-panels,.ft-admin-overview-bottom{display:grid;grid-template-columns:minmax(0,1fr) minmax(280px,.85fr);gap:.75rem;margin-top:.75rem}
        .ft-admin-shell{min-height:100svh;align-items:start;scroll-behavior:smooth}
        .ft-admin-sidebar{padding:1.1rem .95rem;background:#09253e;border-right:1px solid #153a53}
        .ft-admin-main{width:100%;max-width:1540px;margin:0 auto;padding:1.15rem clamp(.85rem,2vw,1.75rem) 3rem}
        .ft-admin-topbar{align-items:center;gap:1.25rem}
        .ft-admin-header-controls{display:flex;align-items:center;justify-content:flex-end;gap:.75rem;flex-wrap:wrap;min-width:0}
        .ft-admin-header-meta{display:grid;gap:.32rem;justify-items:end;color:#708195;font-size:.7rem;line-height:1.35;text-align:right}
        .ft-admin-header-meta strong{color:#24435d;font-size:.74rem}
        .ft-admin-access-chip{display:inline-flex;align-items:center;gap:.42rem;min-height:35px;padding:.4rem .65rem;border:1px solid #c7e7d9;border-radius:999px;background:#eef9f3;color:#24724b;font-size:.7rem;font-weight:850;white-space:nowrap}
        .ft-admin-access-chip span{display:grid;width:18px;height:18px;place-items:center;border-radius:50%;background:#d6f2e3}
        .ft-admin-executive-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.7rem}
        .ft-admin-executive-card{--executive-accent:#16867a;display:grid;min-width:0;min-height:126px;align-content:start;gap:.5rem;padding:.85rem .9rem;border:1px solid #dfe6e5;border-top:3px solid var(--executive-accent);border-radius:16px;background:linear-gradient(145deg,#fff,#fbfdfc);box-shadow:0 8px 22px rgba(21,47,67,.04)}
        .ft-admin-executive-head{display:flex;align-items:center;gap:.55rem;min-width:0}
        .ft-admin-executive-icon{display:grid;width:32px;height:32px;flex:0 0 32px;place-items:center;border-radius:50%;background:color-mix(in srgb,var(--executive-accent) 12%,white);color:var(--executive-accent);font-size:1rem;font-weight:900}
        .ft-admin-executive-head h3{margin:0;color:#183451;font-size:.79rem;line-height:1.3}
        .ft-admin-executive-value{color:#183451;font-size:1.4rem;font-weight:900;line-height:1}
        .ft-admin-executive-status{justify-self:start;padding:.22rem .4rem;border-radius:7px;background:#fff2d6;color:#805809;font-size:.62rem;font-weight:850;line-height:1.3}
        .ft-admin-executive-card small{color:#718196;font-size:.65rem;line-height:1.4}
        .ft-admin-overview-note{margin:.1rem 0 .8rem;color:#596f84;font-size:.76rem;line-height:1.5}
        .ft-admin-nav a{min-height:40px;display:flex;align-items:center;padding:.62rem .7rem;border-radius:11px;border-color:transparent;transition:background .15s ease,color .15s ease}
        .ft-admin-nav a.is-active{background:rgba(76,202,188,.17);color:#f4fffd}
        .ft-admin-nav-label{margin:.9rem .55rem .25rem;color:#8fa9bb;font-size:.61rem;font-weight:900;letter-spacing:.11em;text-transform:uppercase}
        .ft-admin-secure{margin-top:1rem}
        .ft-admin-section{scroll-margin-top:1.25rem}
        @media(max-width:1180px){.ft-admin-header-controls{justify-content:flex-start}.ft-admin-header-meta{justify-items:start;text-align:left}}
        @media(max-width:1050px){.ft-admin-sidebar{position:relative;height:auto;border-right:0;border-bottom:1px solid #153a53}.ft-admin-nav{display:flex;flex-wrap:nowrap;overflow:auto;padding-bottom:.3rem}.ft-admin-nav-label{display:none}.ft-admin-nav a{flex:0 0 auto}.ft-admin-secure{display:none}.ft-admin-main{max-width:none}}
        @media(max-width:650px){.ft-admin-topbar{align-items:stretch}.ft-admin-header-controls{display:grid;grid-template-columns:1fr;justify-content:stretch}.ft-admin-header-meta{justify-items:start}.ft-admin-executive-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:.5rem}.ft-admin-executive-card{min-height:132px;padding:.72rem;border-radius:14px}.ft-admin-executive-head h3{font-size:.72rem}.ft-admin-executive-value{font-size:1.22rem}.ft-admin-executive-status{font-size:.58rem}.ft-admin-executive-card small{font-size:.61rem}}
        @media(max-width:350px){.ft-admin-executive-grid{grid-template-columns:1fr}}
        @media(max-width:1180px){.ft-admin-finance-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.ft-admin-finance-lower{grid-template-columns:1fr}.ft-admin-overview-panels,.ft-admin-overview-bottom{grid-template-columns:1fr}}
        @media(max-width:1050px){.ft-admin-sidebar{height:auto;max-height:none}.ft-admin-nav{flex-wrap:nowrap}.ft-admin-finance-lower{grid-template-columns:1fr}}
        @media(max-width:650px){.ft-admin-main{padding:.8rem .7rem 2rem}.ft-admin-finance-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:.5rem}.ft-admin-finance-metric{min-height:155px;padding:.7rem;border-radius:14px}.ft-admin-finance-metric-head h3{font-size:.76rem}.ft-admin-finance-icon{flex-basis:33px;width:33px;height:33px}.ft-admin-finance-value{font-size:1.2rem}.ft-admin-finance-status{font-size:.62rem}.ft-admin-finance-metric small{font-size:.66rem}.ft-admin-finance-disclaimer{padding:.45rem .2rem}.ft-admin-overview-intro{align-items:flex-start;flex-direction:column}.ft-admin-overview-intro .ft-admin-finance-link{margin-top:0}.ft-admin-range-controls{grid-template-columns:1fr}.ft-admin-range-field select,.ft-admin-range-field input{font-size:16px}.ft-admin-topbar{padding:.9rem;border-radius:17px}}
        @media(max-width:350px){.ft-admin-finance-grid,.ft-admin-kpi-grid{grid-template-columns:1fr}}
        .ft-admin-executive-status[data-state="Source not connected"],.ft-admin-finance-status[data-state="Source not connected"]{background:#eaf2fa;color:#356d9c}.ft-admin-executive-status[data-state="Owner-entered"],.ft-admin-finance-status[data-state="Owner-entered"]{background:#fff6de;color:#805809}.ft-admin-executive-status[data-state="No owner entries yet"],.ft-admin-finance-status[data-state="No owner entries yet"],.ft-admin-executive-status[data-state="Not calculated"],.ft-admin-finance-status[data-state="Not calculated"]{background:#eef2f4;color:#6f7f8d}.ft-admin-finance-status[data-state="Separate liability"]{background:#f2effb;color:#7057a8}.ft-admin-finance-status[data-state="Needs reconciliation"]{background:#fff0ee;color:#a03e3a}.ft-admin-finance-value{font-size:1.2rem;line-height:1.2;overflow-wrap:anywhere}.ft-admin-executive-value{overflow-wrap:anywhere}.ft-admin-integrity-row b[data-state="Source not connected"]{background:#eaf2fa;color:#356d9c}.ft-admin-integrity-row b[data-state="Owner-entered"]{background:#fff6de;color:#805809}.ft-admin-integrity-row b[data-state="Separate liability"]{background:#f2effb;color:#7057a8}.ft-admin-integrity-row b[data-state="Not calculated"]{background:#eef2f4;color:#6f7f8d}.ft-admin-integrity-row b[data-state="Needs reconciliation"]{background:#fff0ee;color:#a03e3a}
        .ft-admin-executive-status[data-state="History unavailable"],.ft-admin-finance-status[data-state="History unavailable"],.ft-admin-integrity-row b[data-state="History unavailable"]{background:#fff0ee;color:#a03e3a}
      `}</style>

      <aside className="ft-admin-sidebar" aria-label="Admin sections">
        <div className="ft-admin-brand">
          <div className="ft-admin-logo">₮</div>
          <div><strong>FreeTrust Admin</strong><span>Founder workspace</span></div>
        </div>
        <div className="ft-admin-nav-label">Dashboard</div>
        <nav className="ft-admin-nav">
          {nav.slice(0, 8).map(([id, label], index) => <a key={id} className={index === 0 ? 'is-active' : undefined} href={`#${id}`}>{label}</a>)}
        </nav>
        <div className="ft-admin-nav-label">Operations</div>
        <nav className="ft-admin-nav">
          {nav.slice(8).map(([id, label]) => <a key={id} href={`#${id}`}>{label}</a>)}
          <Link href="/admin/members">Member CRM</Link>
          <Link href="/admin/transactions">Orders & transactions</Link>
          <Link href="/admin/content">Content removal</Link>
          <Link href="/admin/cj-catalogue">CJ supplier catalogue</Link>
        </nav>
        <div className="ft-admin-secure">Private founder workspace · owner access is rechecked on every Admin API request.</div>
      </aside>

      <div className="ft-admin-main">
        <header className="ft-admin-topbar">
          <div>
            <h1>Founder Control Centre</h1>
            <p>Finance-first view · verified sources only · {now.toLocaleString('en-IE', { dateStyle: 'full', timeZone: 'Europe/Dublin' })}</p>
          </div>
          <div className="ft-admin-header-controls">
            <div className="ft-admin-range-controls">
              <label className="ft-admin-range-field">
                <span>Reporting period</span>
                <select value={overviewRange} onChange={event => setOverviewRange(event.target.value)} aria-label="Overview date range">
                  <option value="today">Today</option>
                  <option value="yesterday">Yesterday</option>
                  <option value="7d">Last 7 days</option>
                  <option value="30d">Last 30 days</option>
                  <option value="90d">Last 90 days</option>
                  <option value="12m">Last 12 months</option>
                  <option value="custom">Custom range</option>
                </select>
              </label>
              {overviewRange === 'custom' ? (
                <>
                  <label className="ft-admin-range-field">
                    <span>From</span>
                    <input type="date" value={customFrom} max={customTo || undefined} onChange={event => setCustomFrom(event.target.value)} aria-label="Custom range start date" />
                  </label>
                  <label className="ft-admin-range-field">
                    <span>To</span>
                    <input type="date" value={customTo} min={customFrom || undefined} onChange={event => setCustomTo(event.target.value)} aria-label="Custom range end date" />
                  </label>
                </>
              ) : null}
            </div>
            <div className="ft-admin-header-meta">
              <strong>{data?.overview.period.label ?? 'Loading range'} · updated {fmtDate(updatedAt)}</strong>
              <span className="ft-admin-access-chip"><span aria-hidden="true">✓</span>Owner access</span>
              <small title={data?.adminEmail}>{data?.adminEmail ?? 'Verifying owner session…'}</small>
            </div>
          </div>
        </header>

        {error ? <div className="ft-admin-card" style={{ borderColor: 'rgba(248,113,113,.4)', color: '#fecaca' }}>{error}</div> : null}
        {!data && loading ? <div className="ft-admin-card">Loading admin analytics…</div> : null}

        {data ? (
          <>
            <SectionCard id="overview" title="Overview" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <p className="ft-admin-overview-note">A concise operating view for {data.overview.period.label.toLowerCase()}. Financial figures remain blank until their sources are verified; only detected mismatches are marked for reconciliation.</p>
              <div className="ft-admin-executive-grid" aria-label="Executive financial overview">
                <ExecutiveMetricCard label="GMV" value="—" status="Source not connected" note="No verified order lifecycle and currency aggregate." symbol="€" accent="#2f79c7" />
                <ExecutiveMetricCard label="Platform revenue" value="—" status="Source not connected" note="No verified recognised-revenue source is connected." symbol="▥" accent="#208d80" />
                <ExecutiveMetricCard
                  label="Monthly platform costs"
                  value={platformCostRunRate(platformCosts)}
                  status={platformCostsLoading ? 'Loading owner entries' : platformCostsError ? 'History unavailable' : platformCosts?.activeSubscriptionCount ? 'Owner-entered' : 'No owner entries yet'}
                  note="Recurring subscription run-rate only · not invoice-confirmed or audited spend."
                  symbol="⚙"
                  accent="#8068bd"
                />
                <ExecutiveMetricCard label="Net profit" value="—" status="Not calculated" note="No verified recognised-revenue aggregate is available." symbol="∑" accent="#32a482" />
              </div>
            </SectionCard>

            <SectionCard id="growth" title="Growth performance" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <GrowthPerformance overview={data.overview} marketplace={data.marketplace} website={data.website} />
              <div className="ft-admin-overview-intro" style={{ marginTop: '.7rem' }}>
                <p className="ft-admin-note">Active-user and session metrics remain unavailable. Website traffic is a separate production aggregate and is shown only for consent-authorized collection.</p>
                <Link href="/admin/members" className="ft-admin-finance-link">Open Member CRM <span aria-hidden="true">→</span></Link>
              </div>
            </SectionCard>

            <SectionCard id="finance" title="Financial intelligence" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-finance-disclaimer">
                <span className="ft-admin-finance-disclaimer-icon" aria-hidden="true">!</span>
                <p><strong>GMV is transaction value — never platform revenue.</strong> Escrow, seller proceeds and unspent advertiser funds remain liabilities.</p>
              </div>

              <div className="ft-admin-finance-grid" aria-label="Financial intelligence metrics">
                {FINANCE_METRICS.map(metric => metric.label === 'Operating costs' ? (
                  <FinanceMetricCard
                    key={metric.label}
                    metric={metric}
                    valueOverride={platformCostRunRate(platformCosts)}
                    statusOverride={platformCostsLoading ? 'Loading owner entries' : platformCostsError ? 'History unavailable' : platformCosts?.activeSubscriptionCount ? 'Owner-entered' : 'No owner entries yet'}
                    noteOverride="Recurring subscription run-rate entered by David; not invoice-confirmed or audited operating expenses."
                  />
                ) : <FinanceMetricCard key={metric.label} metric={metric} />)}
              </div>

              <div className="ft-admin-finance-lower">
                <div className="ft-admin-finance-bridge">
                  <h3><span aria-hidden="true">▥</span> Revenue, refunds & liabilities bridge</h3>
                  <div className="ft-admin-finance-bridge-empty">
                    <span aria-hidden="true">⌕</span>
                    <p>Financial series will appear after production source reconciliation.</p>
                  </div>
                  <small>No totals are inferred from order rows, fee snapshots, or funding balances.</small>
                </div>
                  <div className="ft-admin-finance-integrity">
                    <h3><span aria-hidden="true">⬡</span> Finance integrity</h3>
                  {[
                    { label: 'GMV', detail: data.overview.unavailable.orders, state: 'Source not connected' },
                    { label: 'Revenue', detail: data.overview.unavailable.revenue, state: 'Source not connected' },
                    { label: 'Escrow / seller funds', detail: 'Kept separate; not included in platform revenue.', state: 'Separate liability' },
                    { label: 'Operating costs', detail: platformCosts?.activeSubscriptionCount ? 'Owner-entered recurring subscription run-rate; not invoice-confirmed or audited expense.' : platformCostsError ? 'Subscription history could not be loaded; no cost totals are shown.' : 'No owner-entered subscription costs have been added yet.', state: platformCostsLoading ? 'Loading' : platformCostsError ? 'History unavailable' : platformCosts?.activeSubscriptionCount ? 'Owner-entered' : 'No owner entries' },
                    { label: 'Net profit', detail: 'Not calculated because verified recognised revenue and reconciled operating expenses are unavailable.', state: 'Not calculated' },
                    {
                      label: 'Paid-ad reporting',
                      detail: data.paidAds.available ? 'Available separately as campaign activity, not platform revenue.' : data.paidAds.note ?? 'No verified paid-ad reporting source.',
                      state: !data.paidAds.available ? 'Source not connected' : data.paidAds.campaigns?.fundingReconciled === false || data.paidAds.selectedPeriod?.daily.some(day => !day.clickCountReconciled || !day.spendReconciled) ? 'Needs reconciliation' : 'Separate activity',
                    },
                  ].map(item => (
                    <div className="ft-admin-integrity-row" key={item.label}>
                      <span aria-hidden="true">ⓘ</span>
                      <div><strong>{item.label}</strong><small>{item.detail}</small></div>
                      <b data-state={item.state}>{item.state}</b>
                    </div>
                  ))}
                  <Link href="/admin/transactions" className="ft-admin-finance-link">Inspect transaction records <span aria-hidden="true">→</span></Link>
                </div>
              </div>

              <PlatformSubscriptionCosts
                report={platformCosts}
                loading={platformCostsLoading}
                error={platformCostsError}
                onRefresh={loadPlatformCosts}
              />
            </SectionCard>

            <AdsAdminSection />

            <SectionCard id="paid-ads" title="Paid Ad Analytics" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              {!data.paidAds.available ? (
                <EmptyState>{data.paidAds.note ?? 'Live paid-ad analytics are unavailable. No values are estimated.'}</EmptyState>
              ) : (
                <>
                  <p className="ft-admin-note" style={{ marginBottom: '.8rem' }}>
                    Only Stripe-live prepaid campaigns are included. Active counts require approval and a current schedule; pending approvals are shown separately. The selected date range applies to activity, while successful funding totals and current advertiser balances are all-time. Prepaid funding and unspent balances are not FreeTrust revenue, and subscription revenue, GMV, costs, and profit remain unreported until their sources are verified.
                  </p>
                  <div className="ft-admin-grid">
                    <StatCard
                      label="Live paid click spend · selected range"
                      value={data.paidAds.selectedPeriod?.spendReconciled ? fmtEurCents(data.paidAds.selectedPeriod.spendCents) : 'Withheld'}
                      sub={data.paidAds.selectedPeriod?.spendReconciled ? 'Daily rollup matches the paid click ledger' : 'Daily rollup does not reconcile to the paid click ledger'}
                      accent={data.paidAds.selectedPeriod?.spendReconciled ? '#34d399' : '#fbbf24'}
                    />
                    <StatCard
                      label="Billable clicks · selected range"
                      value={data.paidAds.selectedPeriod?.clickCountReconciled ? fmt(data.paidAds.selectedPeriod.clicks) : 'Withheld'}
                      sub={data.paidAds.selectedPeriod?.clickCountReconciled ? 'Daily rollup matches paid click records' : 'Daily rollup does not reconcile to click records'}
                      accent="#38bdf8"
                    />
                    <StatCard
                      label="Paid impressions · selected range"
                      value={fmt(data.paidAds.selectedPeriod?.impressions)}
                      sub="Campaign daily metrics · live prepaid campaigns"
                      accent="#a78bfa"
                    />
                    <StatCard
                      label="Current unspent advertiser balance"
                      value={fmtEurCents(data.paidAds.campaigns?.currentUnspentBalanceCents)}
                      sub="Prepaid balance liability, not revenue"
                      accent="#fbbf24"
                    />
                    <StatCard
                      label="Paid funding records · all time"
                      value={fmtEurCents(data.paidAds.campaigns?.paidFundingRecordsCents)}
                      sub={`${fmt(data.paidAds.campaigns?.paidFundingRecordCount)} successful funding records · gross; refunds not netted; not revenue`}
                      accent="#38bdf8"
                    />
                    <StatCard
                      label="Live paid campaigns"
                      value={fmt(data.paidAds.campaigns?.activeLivePaid)}
                      sub={`${fmt(data.paidAds.campaigns?.pendingApprovalLivePaid)} pending approval · ${fmt(data.paidAds.campaigns?.totalLivePaid)} total`}
                      accent="#34d399"
                    />
                  </div>
                  <PaidAdsPerformance daily={data.paidAds.selectedPeriod?.daily ?? []} />
                  {(data.paidAds.campaigns?.reconciliationRequiredFundingRecordCount ?? 0) > 0 ? (
                    <div className="ft-admin-card" role="status" style={{ marginTop: '.8rem', borderColor: 'rgba(251,191,36,.4)', color: '#fde68a' }}>
                      {fmt(data.paidAds.campaigns?.reconciliationRequiredFundingRecordCount)} funding intents totalling {fmtEurCents(data.paidAds.campaigns?.reconciliationRequiredFundingAmountCents)} require reconciliation; capture is unconfirmed. They are excluded from confirmed paid-funding totals, and funding reconciliation remains unresolved.
                    </div>
                  ) : null}
                  {data.paidAds.campaigns?.fundingReconciled === false && (data.paidAds.campaigns?.reconciliationRequiredFundingRecordCount ?? 0) === 0 ? (
                    <div className="ft-admin-card" role="status" style={{ marginTop: '.8rem', borderColor: 'rgba(251,191,36,.4)', color: '#fde68a' }}>
                      Confirmed paid-funding rows do not reconcile to the campaign funding ledger. The raw funding total is shown as a ledger diagnostic, not as revenue.
                    </div>
                  ) : null}
                  <div className="ft-admin-card" style={{ marginTop: '.8rem' }}>
                    <h3>Daily live paid-ad activity</h3>
                    <p className="ft-admin-note">Dates follow the selected Dublin reporting window. Each day is reconciled to paid click records; summary cards are withheld if any day does not match.</p>
                    <DataTable
                      headers={['Dublin date', 'Impressions', 'Billable clicks', 'Click spend']}
                      rows={[...(data.paidAds.selectedPeriod?.daily ?? [])].reverse().slice(0, 14).map(row => [
                        row.day,
                        fmt(row.impressions),
                        row.clickCountReconciled ? fmt(row.clicks) : '—',
                        row.spendReconciled ? fmtEurCents(row.spendCents) : '—',
                      ])}
                    />
                  </div>
                </>
              )}
            </SectionCard>

            <SectionCard id="david-only" title="David-Only Access" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-grid">
                <StatCard label="Dedicated owner" value={data.adminAccess.owner} sub="No shared admin roles" accent="#34d399" />
                <StatCard label="Current session" value={data.adminAccess.currentEmail} sub="Supabase auth email matched exactly" />
                <StatCard label="Approved emails" value={fmt(data.adminAccess.approvedEmails.length)} sub={data.adminAccess.approvedEmails.join(' · ')} accent="#fbbf24" />
                <StatCard label="Access model" value="Exact email" sub={data.adminAccess.mode} accent="#a78bfa" />
              </div>
              <div className="ft-admin-two" style={{ marginTop: '.8rem' }}>
                <div className="ft-admin-card">
                  <h3>Only David can access this dashboard</h3>
                  <p className="ft-admin-note">The dashboard is intentionally not tied to profile roles. Access is granted only when the authenticated Supabase email is one of David's approved emails. Other users do not see the Analytics Dashboard menu item.</p>
                  <div style={{ display: 'grid', gap: '.55rem', marginTop: '.9rem' }}>
                    <span className="ft-admin-status">Page access: {data.adminAccess.nonAdminPageBehavior}</span>
                    <span className="ft-admin-status ft-admin-warn">API access: {data.adminAccess.nonAdminApiBehavior}</span>
                  </div>
                </div>
                <div className="ft-admin-card">
                  <h3>Protection layers</h3>
                  <DataTable
                    headers={['Layer', 'Behavior']}
                    rows={data.adminAccess.protectionLayers.map(row => [row.layer, row.behavior])}
                  />
                </div>
              </div>
            </SectionCard>

            <SectionCard id="moderation" title="UGC Moderation Queue" updatedAt={updatedAt} onRefresh={loadModeration} loading={moderationLoading}>
              {moderationError ? <div className="ft-admin-card" style={{ borderColor: 'rgba(248,113,113,.4)', color: '#fecaca', marginBottom: '.8rem' }}>{moderationError}</div> : null}
              <div className="ft-admin-grid">
                <StatCard label="Open reports" value={fmt(moderationReports.filter(row => row.status === 'open').length)} accent="var(--ft-danger)" />
                <StatCard label="Under review" value={fmt(moderationReports.filter(row => row.status === 'reviewing').length)} accent="#fbbf24" />
                <StatCard label="Block signals" value={fmt(moderationReports.filter(row => row.content_type === 'member_block' || row.reason === 'blocked_user').length)} accent="#a78bfa" />
                <StatCard label="Resolved/dismissed" value={fmt(moderationReports.filter(row => row.status === 'resolved' || row.status === 'dismissed').length)} accent="#34d399" />
              </div>
              <div className="ft-admin-card" style={{ marginTop: '.8rem' }}>
                <h3>Latest member reports and blocks</h3>
                <DataTable
                  headers={['Created', 'Status', 'Reporter', 'Reported member', 'Content', 'Reason', 'Details', 'Actions']}
                  rows={moderationReports.map(report => [
                    fmtDate(report.created_at),
                    <span className="ft-admin-pill" key={`${report.id}-status`}>{report.status}</span>,
                    report.reporter?.full_name ?? report.reporter?.username ?? report.reporter_id,
                    report.reported_user?.full_name ?? report.reported_user?.username ?? report.reported_user_id ?? 'Unknown',
                    report.post_id ? <Link key={`${report.id}-content`} href={report.post_id.includes('-') && !report.post_id.match(/^[0-9a-f-]{36}$/i) ? '/feed' : `/feed/${report.post_id}`} style={{ color: 'var(--ft-accent)', fontWeight: 800 }}>Open</Link> : report.content_type,
                    report.reason,
                    report.details ?? '—',
                    <span key={`${report.id}-actions`} style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                      <button type="button" onClick={() => resolveModerationReport(report.id, 'reviewing')} className="ft-admin-refresh" style={{ minHeight: 32, padding: '.35rem .55rem' }}>Review</button>
                      <button type="button" onClick={() => resolveModerationReport(report.id, 'resolved')} className="ft-admin-refresh" style={{ minHeight: 32, padding: '.35rem .55rem' }}>Resolve</button>
                      <button type="button" onClick={() => resolveModerationReport(report.id, 'dismissed')} className="ft-admin-refresh" style={{ minHeight: 32, padding: '.35rem .55rem' }}>Dismiss</button>
                    </span>,
                  ])}
                />
              </div>
            </SectionCard>

            <SectionCard id="users" title="User Analytics" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-grid">
                <StatCard label="New users / 7d" value={fmt(data.users.new7)} />
                <StatCard label="New users / 30d" value={fmt(data.users.new30)} />
                <StatCard label="Verified users" value={fmt(data.users.verified)} sub={`${fmt(data.users.unverified)} unverified`} accent="#34d399" />
                <StatCard label="Trust Coin users" value={fmt(data.users.withTrustCoin)} sub={`${fmt(data.users.withoutTrustCoin)} without Trust Coin balance`} accent="#fbbf24" />
              </div>
              <div className="ft-admin-two" style={{ marginTop: '.8rem' }}>
                <ChartShell title="Users by country/region"><CountList rows={[...data.users.byCountry.slice(0, 6), ...data.users.byRegion.slice(0, 4)]} /></ChartShell>
                <ChartShell title="Signup date line graph"><LineViz data={data.users.signupSeries} /></ChartShell>
              </div>
            </SectionCard>

            <SectionCard id="trust" title="Trust Score Analytics" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-grid">
                <StatCard label="Average Trust Score" value={fmt(data.trustScores.average)} />
                <StatCard label="Score source" value={data.trustScores.available ? 'Live' : 'Not found'} sub="No fake inferred score" accent="var(--ft-danger)" />
                <StatCard label="Top score users" value={fmt(data.trustScores.topUsers.length)} />
                <StatCard label="Distribution buckets" value={fmt(data.trustScores.histogram.reduce((sum, row) => sum + row.value, 0))} />
              </div>
              <div className="ft-admin-two" style={{ marginTop: '.8rem' }}>
                <ChartShell title="Trust Score distribution"><BarViz data={data.trustScores.histogram} color="#fbbf24" /></ChartShell>
                <div className="ft-admin-card"><h3>Trust Score source status</h3><EmptyState>{data.trustScores.note}</EmptyState></div>
              </div>
            </SectionCard>

            <SectionCard id="marketplace" title="Marketplace & Listings Analytics" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-grid">
                <StatCard label="Active listings" value={fmt(data.marketplace.totalActive)} />
                <StatCard label="New listings / 7d" value={fmt(data.marketplace.new7)} />
                <StatCard label="New listings / 30d" value={fmt(data.marketplace.new30)} />
                <StatCard label="External product clicks" value={fmt(data.marketplace.externalProductClicks)} />
              </div>
              <div className="ft-admin-two" style={{ marginTop: '.8rem' }}>
                <ChartShell title="Listings by category"><CountList rows={data.marketplace.byCategory} /></ChartShell>
                <ChartShell title="Listings by location/county"><CountList rows={data.marketplace.byLocation} /></ChartShell>
              </div>
              <div className="ft-admin-card" style={{ marginTop: '.8rem' }}><h3>Most viewed / saved listings</h3><DataTable headers={['Listing', 'Type', 'Views', 'Saves', 'Status']} rows={data.marketplace.topListings.map(row => [row.title, row.productType, fmt(row.views), fmt(row.saves), <span className="ft-admin-pill" key={row.id}>{row.status}</span>])} /></div>
            </SectionCard>

            <SectionCard id="messaging" title="Messaging Analytics" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-grid">
                <StatCard label="Total messages" value={fmt(data.messaging.total)} />
                <StatCard label="Messages / 7d" value={fmt(data.messaging.last7)} />
                <StatCard label="Messages / 30d" value={fmt(data.messaging.last30)} />
                <StatCard label="Avg messages / sender" value={fmt(data.messaging.averagePerUser)} />
              </div>
              <div className="ft-admin-card" style={{ marginTop: '.8rem' }}><h3>Most active conversation threads</h3><CountList rows={data.messaging.activeThreads} /></div>
            </SectionCard>

            <SectionCard id="email" title="Email Notifications Analytics" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-grid">
                <StatCard label="Email notifications sent" value={fmt(data.emailNotifications.totalSent)} sub="campaign_sends table" />
                <StatCard label="Sent / 7d" value={fmt(data.emailNotifications.sent7)} />
                <StatCard label="Sent / 30d" value={fmt(data.emailNotifications.sent30)} />
                <StatCard label="Success rate" value={`${fmt(data.emailNotifications.successRate)}%`} />
                <StatCard label="Email opt-in enabled" value={fmt(data.emailNotifications.optInEnabled)} sub={`${fmt(data.emailNotifications.optInRate)}% opt-in rate`} accent="#34d399" />
                <StatCard label="Email opt-out disabled" value={fmt(data.emailNotifications.optInDisabled)} accent="var(--ft-danger)" />
                <StatCard label="Most triggered type" value={data.emailNotifications.mostTriggeredType?.name ?? '—'} sub={data.emailNotifications.mostTriggeredType ? `${fmt(data.emailNotifications.mostTriggeredType.count)} notifications` : 'No notification rows'} />
                <StatCard label="Dedicated log table" value={data.emailNotifications.dedicatedLoggingImplemented ? 'Live' : 'Missing'} accent="#fbbf24" />
              </div>
              <div className="ft-admin-two" style={{ marginTop: '.8rem' }}>
                <ChartShell title="Notification types"><CountList rows={data.emailNotifications.typeBreakdown} /></ChartShell>
                <div className="ft-admin-card"><h3>Email logging empty state</h3><EmptyState>Email notification logging not yet implemented — add an <code>email_logs</code> table to enable a complete delivery section.<br /><br /><code>{data.emailNotifications.emptyStateSchema}</code></EmptyState></div>
              </div>
              <div className="ft-admin-card" style={{ marginTop: '.8rem' }}><h3>Recent email notifications sent</h3><DataTable headers={['Notification type', 'Sent timestamp', 'Status']} rows={data.emailNotifications.recent.map(row => [row.type, fmtDate(row.sentAt), <span className="ft-admin-pill" key={`${row.type}-${row.sentAt}`}>{row.status}</span>])} /></div>
            </SectionCard>

            <SectionCard id="engagement" title="Interaction Events & Last Seen" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-grid">
                <StatCard label="DAU / WAU / MAU" value="Not measured" sub="Interaction events do not verify sessions or logins." accent="#fbbf24" />
                <StatCard label="Loaded interaction rows" value="Up to 10,000" sub="Recent analytics_events rows; may be incomplete." />
                <StatCard label="Last-seen profile buckets" value="Profile activity" sub="Based on last_seen_at, not authenticated login records." accent="#a78bfa" />
                <StatCard label="Session metrics" value="Unavailable" sub="No verified session source is connected." accent="#fbbf24" />
              </div>
              <div className="ft-admin-two" style={{ marginTop: '.8rem' }}>
                <ChartShell title="Last-seen profile distribution"><CountList rows={data.engagement.lastLoginBuckets} /></ChartShell>
                <ChartShell title="Interaction event types (up to 10,000 loaded rows)"><CountList rows={data.engagement.eventsByType} /></ChartShell>
              </div>
            </SectionCard>

            <SectionCard id="health" title="Platform Health" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-grid">
                <StatCard label="Database connected" value={data.platformHealth.databaseConnected ? '✓' : '×'} accent="#34d399" />
                <StatCard label="Auth active" value={data.platformHealth.authActive ? '✓' : '×'} accent="#34d399" />
                <StatCard label="API query errors" value={fmt(data.dataSource.errors.length)} accent={data.dataSource.errors.length ? 'var(--ft-danger)' : '#34d399'} />
                <StatCard label="Vercel Analytics" value={data.website.tokenConfigured ? 'Token set' : 'Token missing'} accent={data.website.tokenConfigured ? '#34d399' : '#fbbf24'} />
              </div>
              <div className="ft-admin-two" style={{ marginTop: '.8rem' }}>
                <div className="ft-admin-card"><h3>Major table row counts</h3><DataTable headers={['Table', 'Rows', 'Status']} rows={data.platformHealth.majorTables.map(row => [row.table, fmt(row.count), row.error ? <span className="ft-admin-pill" key={row.table}>{row.error}</span> : <span className="ft-admin-status" key={row.table}>Connected ✓</span>])} /></div>
                <div className="ft-admin-card"><h3>Website & traffic analytics</h3><p className="ft-admin-note">{data.website.note}</p><p className="ft-admin-note"><Link href={data.website.dashboardUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--ft-accent)', fontWeight: 800 }}>Open Vercel dashboard →</Link></p><div style={{ marginTop: '.8rem' }}><span className={data.website.tokenConfigured ? 'ft-admin-status' : 'ft-admin-status ft-admin-warn'}>{data.website.tokenConfigured ? 'VERCEL_ANALYTICS_TOKEN configured' : 'VERCEL_ANALYTICS_TOKEN missing'}</span></div></div>
              </div>
              <div className="ft-admin-card" style={{ marginTop: '.8rem' }}><h3>Email/notification tables found</h3><DataTable headers={['Table', 'Found']} rows={Object.entries(data.dataSource.emailTablesFound).map(([table, found]) => [table, found ? 'Yes' : 'No'])} /><p className="ft-admin-note" style={{ marginTop: '.8rem' }}>Delivery stats query: <code>{data.dataSource.emailDeliveryQuery}</code></p></div>
            </SectionCard>
          </>
        ) : null}
      </div>
    </main>
  )
}
