'use client'

import Link from 'next/link'
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { formatMonthlyAmount, type PlatformCostCurrencyTrend } from '@/lib/admin/analytics/platform-costs'
import styles from './AdminDashboard.module.css'

type SeriesPoint = { day: string; value: number }
type NamedCount = { name: string; count: number }
type Coverage = { label: string; available: boolean; detail: string }
type ListingSummary = { id: string; title: string; views: number; saves: number; status: string; productType: string }
type DailyPaidAd = {
  day: string
  impressions: number
  clicks: number
  spendCents: number
  clickCountReconciled: boolean
  spendReconciled: boolean
}

type GrowthOverview = {
  period: { label: string }
  members: {
    total: number | null
    verified: number | null
    verifiedRate: number | null
    newRegistrations: number | null
    previousRegistrations: number | null
    growthPercent: number | null
    seriesAvailable: boolean
    seriesNote: string | null
    series: SeriesPoint[]
  }
  listings: {
    active: number | null
    created: number | null
    growthPercent: number | null
    seriesAvailable: boolean
    seriesNote: string | null
    series: SeriesPoint[]
  }
  coverage: Coverage[]
}

type WebsiteStatus = {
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
}

type MarketplaceSummary = {
  byCategory: NamedCount[]
  topListings: ListingSummary[]
}

const CATEGORY_COLORS = ['#176f78', '#3979d2', '#8a68c8', '#36a886', '#e0a844', '#79a5b7']
const TOOLTIP_STYLE = {
  background: '#fff',
  border: '1px solid #dfe8eb',
  borderRadius: 12,
  boxShadow: '0 12px 30px rgba(24,53,76,.12)',
  color: '#17324e',
  fontSize: 12,
}

function formatCount(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? '—' : value.toLocaleString('en-IE')
}

function formatChange(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return 'Comparison unavailable'
  return `${value > 0 ? '+' : ''}${value.toLocaleString('en-IE', { maximumFractionDigits: 1 })}% vs prior period`
}

function formatDateLabel(day: string): string {
  const date = new Date(`${day}T00:00:00Z`)
  if (!Number.isFinite(date.getTime())) return day
  return new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(date)
}

function ChartPanel({
  title,
  description,
  className,
  id,
  children,
}: {
  title: string
  description?: string
  className?: string
  id?: string
  children: React.ReactNode
}) {
  return (
    <section id={id} className={`${styles.panel}${className ? ` ${className}` : ''}`}>
      <div className={styles.panelHead}>
        <div>
          <h3>{title}</h3>
          {description ? <p>{description}</p> : null}
        </div>
      </div>
      {children}
    </section>
  )
}

function EmptyChart({ children }: { children: React.ReactNode }) {
  return <div className={styles.emptyChart}>{children}</div>
}

function Sparkline({ data, color }: { data: SeriesPoint[]; color: string }) {
  if (!data.length || !data.some(point => point.value > 0)) return null
  return (
    <div className={styles.sparkline} aria-hidden="true">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data}>
          <Area type="monotone" dataKey="value" stroke={color} strokeWidth={2} fill={color} fillOpacity={0.1} dot={false} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  )
}

function MetricIcon({ kind }: { kind: 'members' | 'growth' | 'verified' | 'listings' }) {
  return (
    <span className={styles.metricIcon} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {kind === 'members' ? <><circle cx="9" cy="8" r="3" /><path d="M3.5 19v-1.2A4.8 4.8 0 0 1 8.3 13h1.4a4.8 4.8 0 0 1 4.8 4.8V19M16 5.3a3 3 0 0 1 0 5.8m1.5 2.1a4 4 0 0 1 3 3.8V19" /></> : null}
        {kind === 'growth' ? <><path d="M4 17.5 9 12l3.5 3 7.5-8" /><path d="M15.5 7H20v4.5" /></> : null}
        {kind === 'verified' ? <><path d="m12 3 7 3v5.2c0 4.4-3 7.7-7 9.8-4-2.1-7-5.4-7-9.8V6l7-3Z" /><path d="m8.8 11.8 2.1 2.1 4.3-4.4" /></> : null}
        {kind === 'listings' ? <><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></> : null}
      </svg>
    </span>
  )
}

function MetricCard({
  label,
  value,
  detail,
  accent,
  icon,
  change,
  series,
}: {
  label: string
  value: string
  detail: string
  accent: string
  icon: 'members' | 'growth' | 'verified' | 'listings'
  change?: number | null
  series?: SeriesPoint[]
}) {
  return (
    <article className={styles.metricCard} style={{ '--metric-accent': accent } as React.CSSProperties}>
      <div className={styles.metricTop}>
        <MetricIcon kind={icon} />
        <span className={styles.metricLabel}>{label}</span>
        {series ? <Sparkline data={series} color={accent} /> : null}
      </div>
      <strong className={styles.metricValue}>{value}</strong>
      <div className={styles.metricFoot}>
        <span>{detail}</span>
        {change !== undefined ? <span className={`${styles.change}${change == null ? ` ${styles.changeMuted}` : change < 0 ? ` ${styles.changeNegative}` : ''}`}>{formatChange(change)}</span> : null}
      </div>
    </article>
  )
}

function TrendChart({
  points,
  available,
  note,
  color,
  fillId,
  description,
}: {
  points: SeriesPoint[]
  available: boolean
  note: string | null
  color: string
  fillId: string
  description: string
}) {
  if (!available) return <EmptyChart>{note ?? 'The complete trend is not available.'}</EmptyChart>
  if (!points.length || points.every(point => point.value === 0)) return <EmptyChart>No activity in the selected period.</EmptyChart>

  const data = points.map(point => ({ label: formatDateLabel(point.day), value: point.value }))
  return (
    <div className={styles.chartCanvas} role="img" aria-label={description}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 10, right: 10, bottom: 0, left: -18 }}>
          <defs>
            <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.22} />
              <stop offset="100%" stopColor={color} stopOpacity={0.015} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="#e9eff1" strokeDasharray="3 5" />
          <XAxis dataKey="label" tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} minTickGap={24} />
          <YAxis tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} allowDecimals={false} width={34} />
          <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(value) => [formatCount(Number(value)), 'Records']} />
          <Area type="monotone" dataKey="value" stroke={color} strokeWidth={2.5} fill={`url(#${fillId})`} activeDot={{ r: 4, strokeWidth: 0 }} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  )
}

function CategoryMix({ categories }: { categories: NamedCount[] }) {
  const ordered = [...categories]
    .filter(row => Number.isFinite(row.count) && row.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  const visible = ordered.slice(0, 5)
  const remainder = ordered.slice(5).reduce((sum, row) => sum + row.count, 0)
  const data = remainder > 0 ? [...visible, { name: 'Other categories', count: remainder }] : visible
  if (!data.length) return <EmptyChart>No verified category counts are available.</EmptyChart>

  return (
    <div className={styles.categoryLayout}>
      <div className={styles.donutCanvas} role="img" aria-label="Marketplace category mix from a bounded listing sample">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={data} dataKey="count" nameKey="name" innerRadius="62%" outerRadius="88%" paddingAngle={3} stroke="#fff" strokeWidth={3} isAnimationActive={false}>
              {data.map((row, index) => <Cell key={row.name} fill={CATEGORY_COLORS[index % CATEGORY_COLORS.length]} />)}
            </Pie>
            <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(value) => [formatCount(Number(value)), 'Listings']} />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <ul className={styles.categoryLegend}>
        {data.map((row, index) => (
          <li key={row.name}>
            <span className={styles.legendName}><i style={{ background: CATEGORY_COLORS[index % CATEGORY_COLORS.length] }} />{row.name}</span>
            <strong>{formatCount(row.count)}</strong>
          </li>
        ))}
      </ul>
    </div>
  )
}

function TopListings({ rows }: { rows: ListingSummary[] }) {
  if (!rows.length) return <EmptyChart>No listing view/save records are available.</EmptyChart>
  const maxValue = Math.max(...rows.flatMap(row => [row.views, row.saves]), 0)

  return (
    <div className={styles.listingRank}>
      <div className={styles.listingLegend}><span><i className={styles.viewKey} />Views</span><span><i className={styles.saveKey} />Saves</span></div>
      {rows.slice(0, 5).map((row, index) => (
        <div className={styles.listingRow} key={row.id}>
          <span className={styles.rank}>{String(index + 1).padStart(2, '0')}</span>
          <div className={styles.listingInfo}>
            <div className={styles.listingTitle} title={row.title}>{row.title}</div>
            <div className={styles.listingType}>{row.productType} · {row.status}</div>
            <div className={styles.listingBars} aria-hidden="true">
              <div><i className={styles.viewBar} style={{ width: `${maxValue ? Math.max((row.views / maxValue) * 100, row.views ? 3 : 0) : 0}%` }} /></div>
              <div><i className={styles.saveBar} style={{ width: `${maxValue ? Math.max((row.saves / maxValue) * 100, row.saves ? 3 : 0) : 0}%` }} /></div>
            </div>
          </div>
          <div className={styles.listingCounts}><span>{formatCount(row.views)}</span><span>{formatCount(row.saves)}</span></div>
        </div>
      ))}
    </div>
  )
}

function DataConfidence({ coverage }: { coverage: Coverage[] }) {
  if (!coverage.length) return <EmptyChart>Source coverage is unavailable for this period.</EmptyChart>
  return (
    <ul className={styles.confidenceList}>
      {coverage.map(item => (
        <li key={item.label}>
          <span className={`${styles.confidenceDot}${item.available ? ` ${styles.confidenceVerified}` : ''}`} aria-hidden="true" />
          <span className={styles.confidenceText}><strong>{item.label}</strong><small>{item.detail}</small></span>
          <span className={`${styles.confidenceBadge}${item.available ? ` ${styles.confidenceBadgeVerified}` : ''}`}>{item.available ? 'Verified' : 'Withheld'}</span>
        </li>
      ))}
    </ul>
  )
}

function WebsiteTraffic({ website }: { website: WebsiteStatus }) {
  const canDisplayMetrics = website.consentVerified && website.metricsAvailable && website.gateStatus === 'available'
  const values = [
    ['Today · pageviews', website.dailyPageViews],
    ['7 days · pageviews', website.weeklyPageViews],
    ['30 days · pageviews', website.monthlyPageViews],
    ['30 days · unique visitors', website.uniqueVisitors],
  ] as const

  return (
    <div className={styles.websitePanel}>
      <div className={styles.websiteStatusRow}>
        <span className={`${styles.websiteBadge}${canDisplayMetrics ? ` ${styles.websiteBadgeAvailable}` : ''}`}>
          {canDisplayMetrics ? 'Available' : 'Withheld'}
        </span>
        <span className={styles.lockIcon} aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {canDisplayMetrics ? <><circle cx="12" cy="12" r="8.5" /><path d="M3.8 12h16.4M12 3.5a13 13 0 0 1 0 17M12 3.5a13 13 0 0 0 0 17" /></> : <><rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8 10V7.5a4 4 0 0 1 8 0V10m-4 4v2" /></>}
          </svg>
        </span>
      </div>
      <h4>{canDisplayMetrics ? 'Consent-gated production traffic' : website.consentVerified ? 'Secure analytics connection needed' : 'Consent gate not verified'}</h4>
      <p>{canDisplayMetrics ? 'Only consent-authorized website metrics are shown here.' : website.note}</p>
      {canDisplayMetrics ? (
        <>
          <div className={styles.trafficValues}>
            {values.map(([label, value]) => <div key={label}><span>{label}</span><strong>{formatCount(value)}</strong></div>)}
          </div>
          {website.topPages.length ? (
            <div style={{ display: 'grid', gap: '.35rem', padding: '.55rem .6rem', border: '1px solid #e4ecee', borderRadius: 10, background: '#fff' }}>
              <strong style={{ color: '#52697e', fontSize: '.66rem' }}>Top pages · 30 days</strong>
              {website.topPages.map(page => (
                <div key={page.name} style={{ display: 'flex', justifyContent: 'space-between', gap: '.6rem', color: '#52697e', fontSize: '.68rem' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{page.name}</span>
                  <strong style={{ color: '#183451', fontVariantNumeric: 'tabular-nums' }}>{formatCount(page.count)}</strong>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <div className={styles.trafficPlaceholder} aria-hidden="true" />
      )}
      <div className={styles.websiteFoot}>
        <span>Token: {website.tokenConfigured ? 'configured' : 'not configured'} · diagnostic only</span>
        <Link href={website.dashboardUrl} target="_blank" rel="noreferrer">Open Vercel dashboard <span aria-hidden="true">→</span></Link>
      </div>
    </div>
  )
}

export function GrowthPerformance({
  overview,
  marketplace,
  website,
}: {
  overview: GrowthOverview
  marketplace: MarketplaceSummary
  website: WebsiteStatus
}) {
  const memberSeries = overview.members.series
  const listingSeries = overview.listings.series

  return (
    <div className={styles.dashboardVisuals}>
      <div className={styles.growthIntro}>
        <div><span>VERIFIED GROWTH SIGNALS</span><strong>{overview.period.label}</strong></div>
        <p>Member and listing trends use complete guarded series. Marketplace detail cards are bounded samples; activity is not treated as revenue or active users.</p>
      </div>

      <div className={styles.metricGrid} aria-label="Growth performance metrics">
        <MetricCard icon="members" label="Total members" value={formatCount(overview.members.total)} detail="Non-deleted profile accounts" accent="#247f8c" />
        <MetricCard icon="growth" label="New registrations" value={formatCount(overview.members.newRegistrations)} detail={`Prior: ${formatCount(overview.members.previousRegistrations)} · includes later soft-deleted profiles`} accent="#3979d2" change={overview.members.growthPercent} series={overview.members.seriesAvailable ? memberSeries : undefined} />
        <MetricCard icon="verified" label="Verified members" value={formatCount(overview.members.verified)} detail={`${overview.members.verifiedRate == null ? '—' : `${formatCount(overview.members.verifiedRate)}%`} of current member base`} accent="#8a68c8" />
        <MetricCard icon="listings" label="Active listings" value={formatCount(overview.listings.active)} detail={`${formatCount(overview.listings.created)} created in this period`} accent="#35a27e" change={overview.listings.growthPercent} />
      </div>

      <div className={styles.chartGrid}>
        <ChartPanel title="Member registrations" description="New profile registrations by Dublin day, including profiles later soft-deleted; not an active-user or session measure.">
          <TrendChart points={memberSeries} available={overview.members.seriesAvailable} note={overview.members.seriesNote} color="#3979d2" fillId="member-growth-fill" description="Daily new member registrations" />
          <div className={styles.chartFootnote}>Verified profile records only</div>
        </ChartPanel>
        <ChartPanel title="Marketplace supply" description="Listing records created in the selected period; distinct from current active listings.">
          <div className={styles.chartCanvas} role="img" aria-label="Daily marketplace listings created">
            {overview.listings.seriesAvailable && listingSeries.length > 0 && listingSeries.some(point => point.value > 0) ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={listingSeries.map(point => ({ label: formatDateLabel(point.day), value: point.value }))} margin={{ top: 10, right: 10, bottom: 0, left: -18 }}>
                  <CartesianGrid vertical={false} stroke="#e9eff1" strokeDasharray="3 5" />
                  <XAxis dataKey="label" tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} minTickGap={24} />
                  <YAxis tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} allowDecimals={false} width={34} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(value) => [formatCount(Number(value)), 'Listings']} />
                  <Bar dataKey="value" fill="#36a886" radius={[5, 5, 0, 0]} maxBarSize={24} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <EmptyChart>{overview.listings.seriesAvailable ? 'No listings were created in this period.' : overview.listings.seriesNote ?? 'The complete listing trend is unavailable.'}</EmptyChart>
            )}
          </div>
          <div className={styles.chartFootnote}>Daily creation counts · not transactions</div>
        </ChartPanel>
      </div>

      <div className={`${styles.chartGrid} ${styles.chartGridWide}`}>
        <ChartPanel title="Marketplace categories · fetched sample" description="Category counts from up to 10,000 fetched listing rows; not complete catalogue totals.">
          <CategoryMix categories={marketplace.byCategory} />
          <div className={styles.chartFootnote}>Bounded Admin listing sample · no global category totals inferred</div>
        </ChartPanel>
        <ChartPanel id="website-traffic" title="Website traffic" description="Pageview metrics are shown only after collection and consent are verified." className={styles.websiteChartPanel}>
          <WebsiteTraffic website={website} />
        </ChartPanel>
      </div>

      <div className={`${styles.chartGrid} ${styles.chartGridWide}`}>
        <ChartPanel title="Top listings · fetched sample" description="View/save ranking among up to 10,000 fetched listing rows; not a global leaderboard.">
          <TopListings rows={marketplace.topListings} />
          <div className={styles.chartFootnote}>Counters reflect stored listing views and saves; no conversion is inferred.</div>
        </ChartPanel>
        <ChartPanel title="Data confidence" description="Source coverage for the selected reporting window.">
          <DataConfidence coverage={overview.coverage} />
        </ChartPanel>
      </div>
    </div>
  )
}

export function PaidAdsPerformance({ daily }: { daily: DailyPaidAd[] }) {
  const chartData = daily.map(row => ({
    label: formatDateLabel(row.day),
    impressions: row.impressions,
    clicks: row.clickCountReconciled && Number.isSafeInteger(row.clicks) && row.clicks >= 0 ? row.clicks : null,
    spendEur: row.spendReconciled && Number.isSafeInteger(row.spendCents) && row.spendCents >= 0 ? row.spendCents / 100 : null,
  }))
  const hasData = chartData.length > 0
  const hasVerifiedClicks = chartData.some(row => row.clicks != null)
  const hasVerifiedSpend = chartData.some(row => row.spendEur != null)

  return (
    <div className={styles.paidAdsGrid}>
      <ChartPanel title="Campaign reach & billable clicks" description="Daily impressions with billable clicks only where the click ledger reconciles.">
        {hasData ? (
          <div className={styles.chartCanvas} role="img" aria-label="Daily live paid-ad impressions and reconciled billable clicks">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={chartData} margin={{ top: 10, right: 10, bottom: 0, left: -18 }}>
                <CartesianGrid vertical={false} stroke="#e9eff1" strokeDasharray="3 5" />
                <XAxis dataKey="label" tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} minTickGap={24} />
                <YAxis yAxisId="impressions" tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} allowDecimals={false} width={34} />
                <YAxis yAxisId="clicks" orientation="right" tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} allowDecimals={false} width={34} />
                <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(value, name) => [value == null ? 'Not reconciled' : formatCount(Number(value)), name === 'impressions' ? 'Impressions' : 'Billable clicks']} />
                <Bar yAxisId="impressions" dataKey="impressions" name="Impressions" fill="#80c9d0" radius={[4, 4, 0, 0]} maxBarSize={22} isAnimationActive={false} />
                <Line yAxisId="clicks" dataKey="clicks" name="Billable clicks" stroke="#725ec4" strokeWidth={2.5} dot={false} connectNulls={false} isAnimationActive={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        ) : <EmptyChart>No daily live campaign activity for this reporting window.</EmptyChart>}
        <div className={styles.chartFootnote}>{hasVerifiedClicks ? 'Unreconciled click counts are omitted.' : 'Billable click trend is withheld until reconciled.'}</div>
      </ChartPanel>
      <ChartPanel title="Reconciled click spend" description="Daily spend is shown only when the rollup matches the paid click ledger; it is not FreeTrust revenue.">
        {hasVerifiedSpend ? (
          <div className={styles.chartCanvas} role="img" aria-label="Daily reconciled live paid-ad click spend in euros">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 10, right: 10, bottom: 0, left: -14 }}>
                <defs>
                  <linearGradient id="paid-spend-fill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#e0a844" stopOpacity={0.24} />
                    <stop offset="100%" stopColor="#e0a844" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke="#e9eff1" strokeDasharray="3 5" />
                <XAxis dataKey="label" tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} minTickGap={24} />
                <YAxis tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} tickFormatter={value => `€${Number(value).toFixed(0)}`} width={42} />
                <Tooltip contentStyle={TOOLTIP_STYLE} formatter={value => [value == null ? 'Not reconciled' : new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(Number(value)), 'Click spend']} />
                <Area type="monotone" dataKey="spendEur" name="Click spend" stroke="#d39a2f" strokeWidth={2.5} fill="url(#paid-spend-fill)" connectNulls={false} isAnimationActive={false} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        ) : <EmptyChart>No reconciled daily click-spend values are available.</EmptyChart>}
        <div className={styles.chartFootnote}>Paid click spend only · not recognised revenue</div>
      </ChartPanel>
    </div>
  )
}

export function PlatformCostTrend({ monthlyTrend }: { monthlyTrend: PlatformCostCurrencyTrend[] }) {
  if (!monthlyTrend.length) return <EmptyChart>No owner-entered subscription periods yet.</EmptyChart>

  return (
    <div className={styles.costTrendGrid}>
      {monthlyTrend.map(series => {
        const hasData = series.months.some(point => point.amountMinor > 0)
        return (
          <ChartPanel
            key={series.currency}
            title={`Monthly subscription run-rate · ${series.currency}`}
            description="Owner-entered recurring estimates; not invoice-confirmed spend or audited expenses."
          >
            {hasData ? (
              <div className={styles.chartCanvas} role="img" aria-label={`Owner-entered monthly subscription run-rate in ${series.currency}`}>
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={series.months.map(point => ({ label: point.label, amount: point.amountMinor / 100 }))} margin={{ top: 10, right: 8, bottom: 0, left: -14 }}>
                    <defs>
                      <linearGradient id={`platform-cost-fill-${series.currency}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#16867a" stopOpacity={0.2} />
                        <stop offset="100%" stopColor="#16867a" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid vertical={false} stroke="#e9eff1" strokeDasharray="3 5" />
                    <XAxis dataKey="label" tick={{ fill: '#77889a', fontSize: 10 }} tickLine={false} axisLine={false} minTickGap={18} />
                    <YAxis
                      tick={{ fill: '#77889a', fontSize: 10 }}
                      tickLine={false}
                      axisLine={false}
                      width={52}
                      tickFormatter={value => new Intl.NumberFormat('en-IE', { style: 'currency', currency: series.currency, maximumFractionDigits: 0 }).format(Number(value))}
                    />
                    <Tooltip
                      contentStyle={TOOLTIP_STYLE}
                      formatter={value => [formatMonthlyAmount(Math.round(Number(value) * 100), series.currency), 'Monthly run-rate']}
                    />
                    <Area type="monotone" dataKey="amount" stroke="#16867a" strokeWidth={2.5} fill={`url(#platform-cost-fill-${series.currency})`} activeDot={{ r: 4, strokeWidth: 0 }} isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            ) : <EmptyChart>No owner-entered recurring cost in the last 12 months.</EmptyChart>}
            <div className={styles.chartFootnote}>Currency shown independently · run-rate only</div>
          </ChartPanel>
        )
      })}
    </div>
  )
}
