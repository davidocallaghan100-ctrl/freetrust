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

type MonetizationSummary = {
  available: boolean
  note?: string
  queriedAt?: string
  currency?: 'eur'
  subscriptions?: {
    paidActive: number
    trialing: number
    pastDue: number
    mrrCents: number
    planBreakdown: { planKey: string; activePaid: number; mrrCents: number }[]
  }
  subscriptionPayments?: {
    netAllTimeCents: number
    net30dCents: number
    grossAllTimeCents: number
    refundedAllTimeCents: number
    disputedOutstandingCents: number
    paidInvoices30d: number
  }
  advertising?: {
    totalCampaigns: number
    activeCampaigns: number
    pendingApprovalCampaigns: number
    clicksAllTime: number
    clicks30d: number
    impressions30d: number
    paidFundingAllTimeCents: number
    clickSpendAllTimeCents: number
    clickSpend30dCents: number
    unspentBalanceCents: number
  }
  daily?: {
    day: string
    subscriptionNetCents: number
    adSpendCents: number
    totalRecognizedCents: number
  }[]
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
    recent: { email: string; type: string; sentAt: string; status: string }[]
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
  monetization: MonetizationSummary
}

const SECTIONS = [
  ['overview', 'Overview'],
  ['ads', 'Ads & placements'],
  ['paid-ads', 'Paid Ads Analytics'],
  ['david-only', 'David Only'],
  ['monetization', 'Monetisation'],
  ['moderation', 'Moderation'],
  ['users', 'Users'],
  ['trust', 'Trust Scores'],
  ['marketplace', 'Marketplace'],
  ['messaging', 'Messaging'],
  ['email', 'Email Notifications'],
  ['engagement', 'Engagement'],
  ['health', 'Platform Health'],
] as const

function fmt(value: number | null | undefined): string {
  if (value == null) return '—'
  return value.toLocaleString('en-IE')
}

function fmtEurCents(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(value / 100)
}

function fmtDate(value: string): string {
  if (!value) return '—'
  return new Date(value).toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'short' })
}

function fmtChange(value: number | null): string {
  if (value == null) return '—'
  return `${value > 0 ? '+' : ''}${value.toLocaleString('en-IE', { maximumFractionDigits: 1 })}%`
}

function dateOnlyLabel(value: string): string {
  const date = new Date(`${value}T00:00:00Z`)
  if (!Number.isFinite(date.getTime())) return value
  return new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(date)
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

function ExecutiveMetricCard({ label, value, caption, change, accent = 'var(--ft-accent)', unavailable = false }: {
  label: string
  value: string
  caption: string
  change?: number | null
  accent?: string
  unavailable?: boolean
}) {
  return (
    <article className={`ft-admin-card ft-admin-kpi${unavailable ? ' ft-admin-kpi-unavailable' : ''}`}>
      <div className="ft-admin-kpi-head">
        <span className="ft-admin-kpi-label">{label}</span>
        <span className={`ft-admin-kpi-dot${unavailable ? ' is-muted' : ''}`} style={{ background: unavailable ? undefined : accent }} aria-hidden="true" />
      </div>
      <strong className="ft-admin-kpi-value">{value}</strong>
      <div className="ft-admin-kpi-foot">
        <span>{caption}</span>
        {change !== undefined ? <span className={`ft-admin-kpi-change${change == null ? ' is-muted' : change >= 0 ? ' is-positive' : ' is-negative'}`}>{fmtChange(change)}</span> : null}
      </div>
    </article>
  )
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
        .ft-admin-range-row{display:flex;align-items:flex-end;justify-content:space-between;gap:1rem;margin:.4rem 0 1rem;padding:.85rem 1rem;border:1px solid rgba(148,163,184,.13);border-radius:18px;background:rgba(15,23,42,.54)}.ft-admin-range-controls{display:flex;align-items:flex-end;gap:.65rem;flex-wrap:wrap}.ft-admin-range-field{display:grid;gap:.32rem;color:var(--ft-text-tertiary);font-size:.7rem;font-weight:800;letter-spacing:.04em;text-transform:uppercase}.ft-admin-range-field select,.ft-admin-range-field input{min-height:44px;border:1px solid rgba(148,163,184,.2);border-radius:11px;background:#0b1728;color:#f8fafc;padding:.55rem .7rem;font:inherit;font-size:1rem;text-transform:none;letter-spacing:normal}.ft-admin-range-field select{min-width:170px}.ft-admin-range-field input{min-width:155px}.ft-admin-range-caption{color:var(--ft-text-tertiary);font-size:.76rem;line-height:1.45;text-align:right}
        .ft-admin-kpi-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.8rem}.ft-admin-kpi{min-height:142px;display:flex;flex-direction:column;justify-content:space-between;padding:1.05rem;border-color:rgba(56,189,248,.16)}.ft-admin-kpi-head{display:flex;align-items:center;justify-content:space-between;gap:.5rem}.ft-admin-kpi-label{color:var(--ft-text-secondary);font-size:.74rem;font-weight:850;letter-spacing:.055em;text-transform:uppercase;line-height:1.3}.ft-admin-kpi-dot{width:9px;height:9px;flex:0 0 9px;border-radius:50%;box-shadow:0 0 14px currentColor}.ft-admin-kpi-dot.is-muted{background:#64748b}.ft-admin-kpi-value{display:block;margin:.8rem 0 .55rem;color:#f8fafc;font-size:clamp(1.45rem,2vw,2rem);font-weight:900;letter-spacing:-.055em;line-height:1.05;overflow-wrap:anywhere}.ft-admin-kpi-foot{display:flex;align-items:center;justify-content:space-between;gap:.5rem;color:var(--ft-text-tertiary);font-size:.74rem;line-height:1.4}.ft-admin-kpi-change{flex:0 0 auto;border-radius:999px;padding:.25rem .45rem;font-size:.72rem;font-weight:850}.ft-admin-kpi-change.is-positive{color:#86efac;background:rgba(52,211,153,.1)}.ft-admin-kpi-change.is-negative{color:#fca5a5;background:rgba(248,113,113,.1)}.ft-admin-kpi-change.is-muted{color:#94a3b8;background:rgba(148,163,184,.1)}.ft-admin-kpi-unavailable{border-style:dashed;background:rgba(15,23,42,.48)}.ft-admin-kpi-unavailable .ft-admin-kpi-value{color:#94a3b8;font-size:1.25rem;letter-spacing:-.025em}
        .ft-admin-overview-panels,.ft-admin-overview-bottom{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(280px,.85fr);gap:.8rem;margin-top:.8rem}.ft-admin-overview-bottom{grid-template-columns:1fr 1fr}.ft-admin-coverage-list{display:grid;gap:.65rem}.ft-admin-coverage-row{display:grid;grid-template-columns:10px minmax(0,1fr);gap:.65rem;align-items:start;padding:.65rem;border:1px solid rgba(148,163,184,.1);border-radius:13px;background:rgba(2,6,23,.2)}.ft-admin-coverage-indicator{width:8px;height:8px;margin-top:.28rem;border-radius:50%;background:#fbbf24}.ft-admin-coverage-indicator.is-available{background:#34d399;box-shadow:0 0 12px rgba(52,211,153,.55)}.ft-admin-coverage-row strong{display:block;color:#e2e8f0;font-size:.8rem}.ft-admin-coverage-row span{display:block;margin-top:.18rem;color:var(--ft-text-tertiary);font-size:.74rem;line-height:1.45}
        .ft-admin-chart-card{min-height:290px}.ft-admin-empty{border:1px dashed rgba(148,163,184,.22);border-radius:15px;color:var(--ft-text-tertiary);padding:1.2rem;font-size:.82rem;line-height:1.55;background:rgba(2,6,23,.22)}.ft-admin-note{color:var(--ft-text-secondary);font-size:.82rem;line-height:1.6}.ft-admin-note code,.ft-admin-code{font-family:var(--font-geist-mono),monospace;font-size:.75rem;color:#bae6fd;white-space:pre-wrap;word-break:break-word}.ft-admin-status{display:inline-flex;align-items:center;gap:.35rem;border:1px solid rgba(52,211,153,.22);background:rgba(52,211,153,.08);color:#86efac;border-radius:999px;padding:.28rem .55rem;font-size:.74rem;font-weight:800}.ft-admin-warn{border-color:rgba(251,191,36,.22);background:rgba(251,191,36,.08);color:#fde68a}
        .ft-admin-count-list{display:grid;gap:.72rem}.ft-admin-count-row{display:grid;grid-template-columns:minmax(88px,1.2fr) minmax(80px,2fr) auto;gap:.65rem;align-items:center;font-size:.8rem;color:var(--ft-text-secondary)}.ft-admin-count-row div{height:8px;border-radius:999px;background:rgba(148,163,184,.13);overflow:hidden}.ft-admin-count-row i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,var(--ft-accent),#00d4aa)}.ft-admin-count-row strong{color:#f8fafc}.ft-admin-table-wrap{overflow:auto}.ft-admin-table{width:100%;border-collapse:collapse;min-width:540px}.ft-admin-table th{text-align:left;color:var(--ft-text-tertiary);font-size:.68rem;text-transform:uppercase;letter-spacing:.08em;padding:.65rem;border-bottom:1px solid rgba(148,163,184,.12)}.ft-admin-table td{padding:.7rem .65rem;border-bottom:1px solid rgba(148,163,184,.08);font-size:.8rem;color:var(--ft-text-secondary)}.ft-admin-table tr:last-child td{border-bottom:0}.ft-admin-pill{display:inline-block;padding:.2rem .48rem;border-radius:999px;background:rgba(56,189,248,.1);color:var(--ft-accent);font-size:.72rem;font-weight:800}
        @media(max-width:1050px){.ft-admin-shell{grid-template-columns:1fr}.ft-admin-sidebar{position:relative;height:auto;border-right:0;border-bottom:1px solid rgba(56,189,248,.14)}.ft-admin-nav{display:flex;overflow:auto;padding-bottom:.25rem}.ft-admin-nav a{white-space:nowrap}.ft-admin-grid,.ft-admin-kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.ft-admin-overview-panels,.ft-admin-overview-bottom,.ft-admin-two,.ft-admin-three{grid-template-columns:1fr}.ft-admin-topbar{flex-direction:column}.ft-admin-email{text-align:left}}
        @media(max-width:560px){.ft-admin-main{padding:.8rem .8rem 2rem}.ft-admin-grid{grid-template-columns:1fr}.ft-admin-kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:.55rem}.ft-admin-kpi{min-height:132px;padding:.78rem;border-radius:15px}.ft-admin-kpi-value{font-size:1.38rem}.ft-admin-kpi-label{font-size:.64rem}.ft-admin-kpi-foot{align-items:flex-start;flex-direction:column;font-size:.7rem}.ft-admin-range-row{align-items:stretch;flex-direction:column;padding:.75rem}.ft-admin-range-controls{display:grid;grid-template-columns:1fr;gap:.55rem}.ft-admin-range-field select,.ft-admin-range-field input{width:100%;font-size:16px}.ft-admin-range-caption{text-align:left}.ft-admin-section-head{align-items:flex-start;flex-direction:column}.ft-admin-refresh{width:100%}.ft-admin-card{border-radius:16px}.ft-admin-count-row{grid-template-columns:1fr auto}.ft-admin-count-row div{grid-column:1/-1;order:3}.ft-admin-topbar{border-radius:18px}.ft-admin-sidebar{padding:.85rem}}
        @media(max-width:350px){.ft-admin-kpi-grid{grid-template-columns:1fr}}
      `}</style>

      <aside className="ft-admin-sidebar" aria-label="Admin sections">
        <div className="ft-admin-brand">
          <div className="ft-admin-logo">₮</div>
          <div><strong>FreeTrust Admin</strong><span>Internal analytics</span></div>
        </div>
        <nav className="ft-admin-nav">
          {nav.map(([id, label]) => <a key={id} href={`#${id}`}>{label}</a>)}
          <Link href="/admin/content">Content removal</Link>
          <Link href="/admin/cj-catalogue">CJ supplier catalogue</Link>
        </nav>
        <div className="ft-admin-secure">David-only dashboard. Locked to davidocallaghan100@gmail.com; non-matching sessions redirect home.</div>
      </aside>

      <div className="ft-admin-main">
        <header className="ft-admin-topbar">
          <div>
            <h1>Executive overview</h1>
            <p>A source-aware view of FreeTrust performance · {now.toLocaleString('en-IE', { dateStyle: 'full', timeStyle: 'short' })}</p>
          </div>
          <div className="ft-admin-email"><strong>{data?.adminEmail ?? 'Checking access…'}</strong><span>Project {data?.dataSource.supabaseProjectRef ?? 'tioqakxnqjxyuzgnwhrb'}</span></div>
        </header>

        {error ? <div className="ft-admin-card" style={{ borderColor: 'rgba(248,113,113,.4)', color: '#fecaca' }}>{error}</div> : null}
        {!data && loading ? <div className="ft-admin-card">Loading admin analytics…</div> : null}

        {data ? (
          <>
            <SectionCard id="overview" title="Executive Overview" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              <div className="ft-admin-range-row">
                <div className="ft-admin-range-controls">
                  <label className="ft-admin-range-field">
                    <span>Overview period</span>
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
                <div className="ft-admin-range-caption">
                  <strong>{data.overview.period.label}</strong><br />
                  Compared with the previous equal-duration window · {data.overview.period.timeZone}
                </div>
              </div>

              <div className="ft-admin-kpi-grid" aria-label="Executive KPI cards">
                <ExecutiveMetricCard label="Total members" value={fmt(data.overview.members.total)} caption="Non-deleted profile accounts" accent="#34d399" unavailable={data.overview.members.total == null} />
                <ExecutiveMetricCard label="New registrations" value={fmt(data.overview.members.newRegistrations)} caption={`${fmt(data.overview.members.previousRegistrations)} in prior window`} change={data.overview.members.growthPercent} unavailable={data.overview.members.newRegistrations == null} />
                <ExecutiveMetricCard label="Verified members" value={fmt(data.overview.members.verified)} caption={`${data.overview.members.verifiedRate == null ? '—' : `${fmt(data.overview.members.verifiedRate)}%`} of current member base`} accent="#38bdf8" unavailable={data.overview.members.verified == null} />
                <ExecutiveMetricCard label="Active listings" value={fmt(data.overview.listings.active)} caption={`${fmt(data.overview.listings.created)} created in period`} change={data.overview.listings.growthPercent} accent="#fbbf24" unavailable={data.overview.listings.active == null} />
                <ExecutiveMetricCard label="Active users" value="Not measured" caption="No verified session/login definition" unavailable />
                <ExecutiveMetricCard label="Recognised revenue" value="Unavailable" caption="No verified production summary source" unavailable />
              </div>

              <div className="ft-admin-overview-panels">
                <ChartShell title="Member registrations">
                  <p className="ft-admin-note">New profile registrations by Dublin calendar day, including profiles later soft-deleted. This is not an active-user or session measure.</p>
                  {data.overview.members.seriesAvailable
                    ? data.overview.members.series.every(point => point.value === 0)
                      ? <EmptyState>No registrations in the selected period.</EmptyState>
                      : <LineViz data={data.overview.members.series.map(point => ({ label: dateOnlyLabel(point.day), value: point.value }))} />
                    : <EmptyState>{data.overview.members.seriesNote ?? 'The complete registration trend is unavailable.'}</EmptyState>}
                </ChartShell>
                <div className="ft-admin-card">
                  <h3>Data confidence</h3>
                  <div className="ft-admin-coverage-list">
                    {data.overview.coverage.map(item => (
                      <div className="ft-admin-coverage-row" key={item.label}>
                        <i className={`ft-admin-coverage-indicator${item.available ? ' is-available' : ''}`} aria-hidden="true" />
                        <div><strong>{item.label}</strong><span>{item.detail}</span></div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="ft-admin-overview-bottom">
                <ChartShell title="Marketplace activity">
                  <p className="ft-admin-note">Listing records created in the selected period; exact count is separate from the current active-listing total.</p>
                  {data.overview.listings.seriesAvailable
                    ? data.overview.listings.series.every(point => point.value === 0)
                      ? <EmptyState>No listings were created in the selected period.</EmptyState>
                      : <BarViz data={data.overview.listings.series.map(point => ({ label: dateOnlyLabel(point.day), value: point.value }))} color="#38bdf8" />
                    : <EmptyState>{data.overview.listings.seriesNote ?? 'The complete listing trend is unavailable.'}</EmptyState>}
                </ChartShell>
                <div className="ft-admin-card">
                  <h3>Metrics held back until verified</h3>
                  <p className="ft-admin-note">These figures are intentionally not inferred from incomplete or ambiguous data sources.</p>
                  <div className="ft-admin-coverage-list" style={{ marginTop: '.75rem' }}>
                    {[
                      ['DAU / WAU / MAU', data.overview.unavailable.activeUsers],
                      ['Organisations', data.overview.unavailable.organisations],
                      ['Orders / GMV', data.overview.unavailable.orders],
                      ['Revenue / costs', `${data.overview.unavailable.revenue} ${data.overview.unavailable.costs}`],
                      ['Website traffic', data.overview.unavailable.websiteTraffic],
                    ].map(([label, detail]) => (
                      <div className="ft-admin-coverage-row" key={label}>
                        <i className="ft-admin-coverage-indicator" aria-hidden="true" />
                        <div><strong>{label}</strong><span>{detail}</span></div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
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

            <SectionCard id="monetization" title="Monetisation & Revenue" updatedAt={updatedAt} onRefresh={loadData} loading={loading}>
              {data.monetization.available ? (
                <>
                  <p className="ft-admin-note" style={{ marginBottom: '.8rem' }}>
                    Verified from Stripe-confirmed live-mode payment records and database-backed campaign clicks. Prepaid ad funds are shown separately from recognised click spend; no test-mode or member-level data is included.
                  </p>
                  <div className="ft-admin-grid">
                    <StatCard
                      label="Net subscription receipts · all time"
                      value={fmtEurCents(data.monetization.subscriptionPayments?.netAllTimeCents)}
                      sub={`${fmtEurCents(data.monetization.subscriptionPayments?.net30dCents)} last 30d`}
                      accent="#34d399"
                    />
                    <StatCard
                      label="Estimated live subscription MRR"
                      value={fmtEurCents(data.monetization.subscriptions?.mrrCents)}
                      sub={`${fmt(data.monetization.subscriptions?.paidActive)} paid active entities`}
                      accent="var(--ft-accent)"
                    />
                    <StatCard
                      label="Validated ad-click spend · 30d"
                      value={fmtEurCents(data.monetization.advertising?.clickSpend30dCents)}
                      sub={`${fmt(data.monetization.advertising?.clicks30d)} billable clicks`}
                      accent="#a78bfa"
                    />
                    <StatCard
                      label="Ad funding collected · all time"
                      value={fmtEurCents(data.monetization.advertising?.paidFundingAllTimeCents)}
                      sub={`${fmtEurCents(data.monetization.advertising?.unspentBalanceCents)} unspent advertiser balance`}
                      accent="#fbbf24"
                    />
                    <StatCard
                      label="Refunds · all time"
                      value={fmtEurCents(data.monetization.subscriptionPayments?.refundedAllTimeCents)}
                      accent="var(--ft-danger)"
                    />
                    <StatCard
                      label="Disputed subscription payments"
                      value={fmtEurCents(data.monetization.subscriptionPayments?.disputedOutstandingCents)}
                      sub="Excluded from net receipts while disputed"
                      accent="#fb923c"
                    />
                    <StatCard
                      label="Active campaigns"
                      value={fmt(data.monetization.advertising?.activeCampaigns)}
                      sub={`${fmt(data.monetization.advertising?.totalCampaigns)} total campaigns`}
                      accent="#34d399"
                    />
                    <StatCard
                      label="Campaigns awaiting approval"
                      value={fmt(data.monetization.advertising?.pendingApprovalCampaigns)}
                      sub={`${fmt(data.monetization.advertising?.impressions30d)} ad impressions / 30d`}
                      accent="#fbbf24"
                    />
                  </div>
                  <div className="ft-admin-two" style={{ marginTop: '.8rem' }}>
                    <ChartShell title="Recognised subscriptions + ad-click spend · last 30 days (EUR)">
                      <LineViz
                        data={(data.monetization.daily ?? []).map(row => ({
                          label: row.day.slice(5),
                          value: row.totalRecognizedCents / 100,
                        }))}
                        color="#34d399"
                      />
                    </ChartShell>
                    <div className="ft-admin-card">
                      <h3>Active subscription mix</h3>
                      <DataTable
                        headers={['Plan', 'Paid entities', 'Estimated MRR']}
                        rows={(data.monetization.subscriptions?.planBreakdown ?? []).map(row => [
                          row.planKey === 'professional' ? 'Professional' : row.planKey === 'business' ? 'Business' : row.planKey,
                          fmt(row.activePaid),
                          fmtEurCents(row.mrrCents),
                        ])}
                      />
                    </div>
                  </div>
                  <div className="ft-admin-card" style={{ marginTop: '.8rem' }}>
                    <h3>Daily verified monetisation</h3>
                    <DataTable
                      headers={['Date', 'Net subscriptions', 'Validated ad clicks', 'Recognised total']}
                      rows={[...(data.monetization.daily ?? [])].reverse().slice(0, 10).map(row => [
                        row.day,
                        fmtEurCents(row.subscriptionNetCents),
                        fmtEurCents(row.adSpendCents),
                        fmtEurCents(row.totalRecognizedCents),
                      ])}
                    />
                  </div>
                </>
              ) : (
                <EmptyState>{data.monetization.note ?? 'Monetisation reporting is not available yet. No values are estimated.'}</EmptyState>
              )}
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
              <div className="ft-admin-card" style={{ marginTop: '.8rem' }}><h3>Recent email notifications sent</h3><DataTable headers={['Recipient email', 'Notification type', 'Sent timestamp', 'Status']} rows={data.emailNotifications.recent.map(row => [row.email, row.type, fmtDate(row.sentAt), <span className="ft-admin-pill" key={`${row.email}-${row.sentAt}`}>{row.status}</span>])} /></div>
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
