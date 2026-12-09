'use client'

import { useState, type FormEvent } from 'react'
import {
  formatMonthlyAmount,
  dublinCalendarMonth,
  parseMonthlyAmountMinor,
  PLATFORM_COST_CATEGORIES,
  PLATFORM_COST_CURRENCIES,
  platformCostPeriodStatus,
  shiftCalendarMonth,
  type PlatformCostPeriod,
  type PlatformCostReport,
} from '@/lib/admin/analytics/platform-costs'
import { PlatformCostTrend } from './AdminDashboardVisuals'
import styles from './AdminDashboard.module.css'

const CATEGORY_LABELS: Record<(typeof PLATFORM_COST_CATEGORIES)[number], string> = {
  infrastructure: 'Infrastructure',
  developer_tools: 'Developer tools',
  ai: 'AI & model services',
  communications: 'Communications',
  marketing: 'Marketing',
  payments: 'Payments',
  other: 'Other',
}

type CostDraft = {
  subscriptionId: string
  operation: 'create' | 'rate_change'
  serviceName: string
  category: (typeof PLATFORM_COST_CATEGORIES)[number]
  monthlyAmount: string
  currency: (typeof PLATFORM_COST_CURRENCIES)[number]
  effectiveFromMonth: string
  notes: string
}

type Props = {
  report: PlatformCostReport | null
  loading: boolean
  error: string
  onRefresh: () => Promise<void>
}

function monthLabel(value: string): string {
  const [year, month] = value.slice(0, 7).split('-').map(Number)
  return new Intl.DateTimeFormat('en-IE', { month: 'short', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(Date.UTC(year, month - 1, 1)))
}

function isCurrentMonth(period: PlatformCostPeriod, currentMonth: string): boolean {
  return period.effective_from_month.slice(0, 7) <= currentMonth
    && (period.effective_to_month === null || period.effective_to_month.slice(0, 7) >= currentMonth)
}

export default function PlatformSubscriptionCosts({ report, loading, error, onRefresh }: Props) {
  const [draft, setDraft] = useState<CostDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState('')

  const openNew = () => {
    setActionError('')
    setDraft({
      subscriptionId: crypto.randomUUID(),
      operation: 'create',
      serviceName: '',
      category: 'infrastructure',
      monthlyAmount: '',
      currency: 'EUR',
      effectiveFromMonth: report?.currentMonth ?? dublinCalendarMonth(),
      notes: '',
    })
  }

  const openRateChange = (period: PlatformCostPeriod) => {
    const currentMonth = report?.currentMonth ?? period.effective_from_month.slice(0, 7)
    const nextValidMonth = shiftCalendarMonth(period.effective_from_month.slice(0, 7), 1)
    setActionError('')
    setDraft({
      subscriptionId: period.subscription_id,
      operation: 'rate_change',
      serviceName: period.service_name,
      category: period.category,
      monthlyAmount: period.monthly_amount,
      currency: period.currency,
      effectiveFromMonth: currentMonth > nextValidMonth ? currentMonth : nextValidMonth,
      notes: period.notes ?? '',
    })
  }

  const saveRate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!draft) return
    setSaving(true)
    setActionError('')
    try {
      const response = await fetch('/api/admin/platform-costs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(draft),
      })
      const payload = await response.json().catch(() => ({})) as { error?: string }
      if (!response.ok) throw new Error(payload.error ?? 'The subscription rate could not be saved')
      setDraft(null)
      await onRefresh()
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'The subscription rate could not be saved')
    } finally {
      setSaving(false)
    }
  }

  const endSubscription = async (period: PlatformCostPeriod) => {
    const currentMonth = report?.currentMonth
    if (!currentMonth || !isCurrentMonth(period, currentMonth)) return
    const confirmed = window.confirm(
      `End ${period.service_name} after ${monthLabel(currentMonth)}? That month remains included in the recurring run-rate history.`,
    )
    if (!confirmed) return
    setSaving(true)
    setActionError('')
    try {
      const response = await fetch(`/api/admin/platform-costs/${encodeURIComponent(period.subscription_id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ effectiveToMonth: currentMonth }),
      })
      const payload = await response.json().catch(() => ({})) as { error?: string }
      if (!response.ok) throw new Error(payload.error ?? 'The subscription could not be ended')
      await onRefresh()
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'The subscription could not be ended')
    } finally {
      setSaving(false)
    }
  }

  const currentMonth = report?.currentMonth ?? ''

  return (
    <section id="platform-costs" className={styles.costManager} aria-labelledby="platform-costs-title">
      <div className={styles.costSectionHead}>
        <div>
          <span className={styles.costEyebrow}>OWNER-ENTERED RUN-RATE</span>
          <h3 id="platform-costs-title">Monthly platform subscriptions</h3>
          <p>Recurring subscription estimates, not invoice-confirmed spend or audited operating expenses. Currency totals are kept separate.</p>
        </div>
        <button type="button" className={styles.costPrimaryButton} onClick={openNew} disabled={saving}>
          <span aria-hidden="true">＋</span> Add monthly cost
        </button>
      </div>

      {error ? <div className={styles.costError} role="alert">{error}</div> : null}
      {actionError ? <div className={styles.costError} role="alert">{actionError}</div> : null}

      <div className={`${styles.costManagerLayout}${draft ? ` ${styles.costManagerLayoutWithForm}` : ''}`}>
        <div className={styles.costMainColumn}>
          {report?.currentRunRate.length ? (
            <div className={styles.costSummaryGrid} aria-label="Current owner-entered monthly subscription run-rate by currency">
              {report.currentRunRate.map(total => (
                <div className={styles.costSummaryCard} key={total.currency}>
                  <span>{total.currency} · {total.subscriptionCount} current {total.subscriptionCount === 1 ? 'subscription' : 'subscriptions'}</span>
                  <strong>{formatMonthlyAmount(total.amountMinor, total.currency)}</strong>
                </div>
              ))}
            </div>
          ) : (
            <div className={styles.costNoTotals} role="status">
              {loading ? 'Loading owner-entered subscription history…' : 'No current owner-entered subscription costs.'}
            </div>
          )}

          <PlatformCostTrend monthlyTrend={report?.monthlyTrend ?? []} />

          <div className="ft-admin-card">
            <div className={styles.costTableHeading}>
              <div><h4>Subscription history</h4><p>Rate changes keep prior effective months; records are never deleted.</p></div>
              <span className={styles.costSourceBadge}>Owner-entered</span>
            </div>
            {!report?.periods.length ? (
              <div className={styles.costEmptyState}>{loading ? 'Loading subscription history…' : 'No entries yet. Add the platform subscriptions you want to track.'}</div>
            ) : (
              <div className={styles.costTableWrap}>
                <table className={styles.costTable}>
                  <thead>
                    <tr><th>Service / provider</th><th>Category</th><th>Monthly rate</th><th>Effective period</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr>
                  </thead>
                  <tbody>
                    {report.periods.map(period => {
                      const isOpen = period.effective_to_month === null
                      const current = isCurrentMonth(period, currentMonth)
                      const status = platformCostPeriodStatus(period, currentMonth)
                      const statusClass = status === 'Current'
                        ? styles.costStatusCurrent
                        : status === 'Scheduled'
                          ? styles.costStatusUpcoming
                          : status === 'Ends this month'
                            ? styles.costStatusEnding
                            : ''
                      return (
                        <tr key={period.id}>
                          <td><strong>{period.service_name}</strong>{period.notes ? <small>{period.notes}</small> : null}</td>
                          <td>{CATEGORY_LABELS[period.category]}</td>
                          <td className={styles.costAmount}>{formatMonthlyAmount(parseMonthlyAmountMinor(period.monthly_amount) ?? 0, period.currency)}<small>{period.currency} / month</small></td>
                          <td>{monthLabel(period.effective_from_month)}{period.effective_to_month ? ` – ${monthLabel(period.effective_to_month)}` : ' onward'}</td>
                          <td><span className={`${styles.costStatus}${statusClass ? ` ${statusClass}` : ''}`}>{status}</span></td>
                          <td>
                            <div className={styles.costRowActions}>
                              {isOpen ? <button type="button" onClick={() => openRateChange(period)} disabled={saving}>Change rate</button> : null}
                              {isOpen && current ? <button type="button" onClick={() => endSubscription(period)} disabled={saving}>End</button> : null}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {draft ? (
          <form className={styles.costFormPanel} onSubmit={saveRate}>
            <div className={styles.costFormHead}>
              <div><span className={styles.costEyebrow}>OWNER ENTRY</span><h4>{draft.operation === 'rate_change' ? 'Record a new rate' : 'Add monthly cost'}</h4></div>
              <button type="button" className={styles.costCloseButton} onClick={() => { setDraft(null); setActionError('') }} aria-label="Close cost form">×</button>
            </div>
            {draft.operation === 'rate_change' ? <p className={styles.costFormHint}>The existing rate is closed the month before this start month. Earlier history is preserved.</p> : null}
            <label>Service / provider
              <input required maxLength={120} value={draft.serviceName} onChange={event => setDraft({ ...draft, serviceName: event.target.value })} placeholder="e.g. Hosting, Stripe, AWS" autoComplete="off" />
            </label>
            <label>Category
              <select value={draft.category} onChange={event => setDraft({ ...draft, category: event.target.value as CostDraft['category'] })}>
                {PLATFORM_COST_CATEGORIES.map(category => <option key={category} value={category}>{CATEGORY_LABELS[category]}</option>)}
              </select>
            </label>
            <div className={styles.costFormRow}>
              <label>Monthly amount
                <input required type="number" min="0.01" max="9999999999.99" step="0.01" inputMode="decimal" value={draft.monthlyAmount} onChange={event => setDraft({ ...draft, monthlyAmount: event.target.value })} placeholder="99.00" />
              </label>
              <label>Currency
                <select value={draft.currency} onChange={event => setDraft({ ...draft, currency: event.target.value as CostDraft['currency'] })}>
                  {PLATFORM_COST_CURRENCIES.map(currency => <option key={currency} value={currency}>{currency}</option>)}
                </select>
              </label>
            </div>
            <label>Start month
              <input required type="month" value={draft.effectiveFromMonth} onChange={event => setDraft({ ...draft, effectiveFromMonth: event.target.value })} />
            </label>
            <label>Notes <span className={styles.costOptional}>(optional)</span>
              <textarea maxLength={500} rows={3} value={draft.notes} onChange={event => setDraft({ ...draft, notes: event.target.value })} placeholder="Add context for this owner-entered estimate" />
            </label>
            <p className={styles.costFormHint}>Saved amounts are recurring run-rate estimates. They do not confirm payment or unlock a profit calculation.</p>
            <div className={styles.costFormActions}>
              <button type="button" className={styles.costSecondaryButton} onClick={() => { setDraft(null); setActionError('') }} disabled={saving}>Cancel</button>
              <button type="submit" className={styles.costPrimaryButton} disabled={saving}>{saving ? 'Saving…' : draft.operation === 'rate_change' ? 'Save new rate' : 'Save cost'}</button>
            </div>
          </form>
        ) : null}
      </div>
    </section>
  )
}
