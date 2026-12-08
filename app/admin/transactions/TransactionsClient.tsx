'use client'

import Link from 'next/link'
import { type FormEvent, useEffect, useState } from 'react'
import { toCsv } from '@/lib/admin/csv'
import { ADMIN_ORDER_STATUSES } from '@/lib/admin/transaction-query'
import styles from './TransactionsClient.module.css'

type TransactionRow = {
  id: string
  buyerId: string | null
  buyerName: string
  sellerId: string | null
  sellerName: string
  listingId: string | null
  listingTitle: string | null
  listingType: string | null
  title: string | null
  amount: number | string | null
  paymentAmountCents: number | null
  currency: string | null
  type: string | null
  status: string | null
  paymentGateway: string | null
  stripeTransferRecorded: boolean
  paypalCaptureRecorded: boolean
  paypalPayoutBatchRecorded: boolean
  paypalPayoutStatus: string | null
  createdAt: string | null
}

type TransactionResponse = {
  page: number
  pageSize: number
  total: number
  pageCount: number
  timezone: string
  basis: string
  warnings: string[]
  transactions: TransactionRow[]
}

function dateTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Dublin' })
}

function statusClass(status: string | null): string {
  if (status === 'completed' || status === 'paid' || status === 'released') return styles.good
  if (status === 'disputed' || status === 'refunded' || status === 'cancelled' || status === 'chargeback_open' || status === 'payment_failed') return styles.alert
  return styles.pending
}

function statusLabel(status: string | null): string {
  if (!status) return 'Status unavailable'
  return status === 'pending_escrow' ? 'Pending escrow' : status.replace(/_/g, ' ')
}

function moneyFromCents(cents: number, currency: string | null): string {
  const code = currency?.trim().toUpperCase()
  if (!code) return `${cents.toLocaleString('en-IE')} cents · currency not recorded`
  if (!/^[A-Z]{3}$/.test(code)) return `${cents.toLocaleString('en-IE')} cents · invalid currency code`
  try {
    return new Intl.NumberFormat('en-IE', { style: 'currency', currency: code }).format(cents / 100)
  } catch {
    return `${cents.toLocaleString('en-IE')} cents · unsupported currency ${code}`
  }
}

function recordedAmount(row: TransactionRow): string {
  if (row.paymentAmountCents != null) {
    return Number.isSafeInteger(row.paymentAmountCents)
      ? moneyFromCents(row.paymentAmountCents, row.currency)
      : 'Invalid stored payment-cents value'
  }
  if (row.amount == null) return 'Not recorded'
  return `${row.amount} ${row.currency ?? ''} · legacy units, not converted`.trim()
}

function csvDate(value: string | null): string {
  return value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : ''
}

function referenceSummary(row: TransactionRow): string {
  const evidence = [
    row.stripeTransferRecorded ? 'Stripe transfer reference recorded on order row' : null,
    row.paypalCaptureRecorded ? 'PayPal capture reference recorded on order row' : null,
    row.paypalPayoutBatchRecorded ? `PayPal payout batch recorded${row.paypalPayoutStatus ? ` · ${row.paypalPayoutStatus}` : ''}` : null,
  ].filter((item): item is string => Boolean(item))
  return evidence.length ? evidence.join(' · ') : 'No provider reference recorded on this order row'
}

export default function TransactionsClient() {
  const [draftQuery, setDraftQuery] = useState('')
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [page, setPage] = useState(1)
  const [payload, setPayload] = useState<TransactionResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    if (from && to && from > to) {
      setPayload(null)
      setLoading(false)
      setError('Start date must be on or before end date.')
      return () => controller.abort()
    }

    const params = new URLSearchParams({ page: String(page), pageSize: '25' })
    if (query) params.set('q', query)
    if (status) params.set('status', status)
    if (from) params.set('from', from)
    if (to) params.set('to', to)

    async function load() {
      setLoading(true)
      setError('')
      try {
        const response = await fetch(`/api/admin/transactions?${params.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        const body = await response.json() as TransactionResponse & { error?: string }
        if (!response.ok) throw new Error(body.error ?? `Transaction records could not be loaded (${response.status}).`)
        setPayload(body)
      } catch (cause) {
        if (controller.signal.aborted) return
        setPayload(null)
        setError(cause instanceof Error ? cause.message : 'Transaction records could not be loaded.')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }

    void load()
    return () => controller.abort()
  }, [page, query, status, from, to])

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPage(1)
    setQuery(draftQuery.trim())
  }

  function exportCurrentPage() {
    if (!payload?.transactions.length) return
    const rows: unknown[][] = [
      ['Order ID', 'Created at (ISO 8601)', 'Buyer', 'Seller', 'Title', 'Order type', 'Status', 'Payment provider', 'Payment amount (stored; no inferred conversion)', 'Stripe transfer reference recorded', 'PayPal capture reference recorded', 'PayPal payout batch status'],
      ...payload.transactions.map(row => [
        row.id,
        csvDate(row.createdAt),
        row.buyerName,
        row.sellerName,
        row.title ?? row.listingTitle ?? '',
        row.type ?? '',
        statusLabel(row.status),
        row.paymentGateway ?? 'Not recorded',
        recordedAmount(row),
        row.stripeTransferRecorded ? 'recorded on order row' : 'not recorded on order row',
        row.paypalCaptureRecorded ? 'recorded on order row' : 'not recorded on order row',
        row.paypalPayoutBatchRecorded ? row.paypalPayoutStatus ?? 'batch reference recorded; status unavailable' : 'not recorded on order row',
      ]),
    ]
    const blob = new Blob([`\uFEFF${toCsv(rows)}`], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `freetrust-transactions-page-${page}.csv`
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const start = payload && payload.total > 0 ? (payload.page - 1) * payload.pageSize + 1 : 0
  const end = payload ? Math.min(payload.page * payload.pageSize, payload.total) : 0

  return (
    <main className={styles.page} id="main-content">
      <div className={styles.topline}>
        <Link href="/admin" className={styles.back}>← Admin overview</Link>
        <span className={styles.access}>David-only · Read only</span>
      </div>

      <header className={styles.header}>
        <div>
          <div className={styles.eyebrow}>ORDER OPERATIONS</div>
          <h1>Transactions</h1>
          <p>Search recorded orders and inspect processor, dispute, refund, and settlement evidence. No payment actions are available here.</p>
        </div>
        <button className={styles.export} type="button" onClick={exportCurrentPage} disabled={!payload?.transactions.length || loading}>
          Export this page CSV
        </button>
      </header>

      <form className={styles.filters} onSubmit={applyFilters} aria-label="Filter transactions">
        <label className={styles.search}>
          Order ID or title
          <div className={styles.searchRow}>
            <input
              type="search"
              value={draftQuery}
              onChange={event => setDraftQuery(event.target.value)}
              maxLength={80}
              placeholder="Search orders"
              autoComplete="off"
              spellCheck={false}
            />
            <button type="submit">Search</button>
          </div>
        </label>
        <label>
          Order status
          <select value={status} onChange={event => { setStatus(event.target.value); setPage(1) }}>
            <option value="">All statuses</option>
            {ADMIN_ORDER_STATUSES.map(value => <option key={value} value={value}>{statusLabel(value)}</option>)}
          </select>
        </label>
        <label>
          From (Dublin date)
          <input type="date" value={from} max={to || undefined} onChange={event => { setFrom(event.target.value); setPage(1) }} />
        </label>
        <label>
          Through (Dublin date)
          <input type="date" value={to} min={from || undefined} onChange={event => { setTo(event.target.value); setPage(1) }} />
        </label>
      </form>
      <p className={styles.filterHint}>Date filters use Europe/Dublin calendar days. Provider references show only what is recorded on the order row.</p>

      <div className={styles.summaryBar} aria-live="polite">
        <div><strong>{payload ? payload.total.toLocaleString('en-IE') : '—'}</strong><span>matching orders</span></div>
        <span>{loading ? 'Refreshing…' : payload ? `Showing ${start}–${end}` : 'Awaiting data'}</span>
      </div>

      {error ? <div className={styles.error} role="alert">{error}</div> : null}
      {payload?.warnings.map(warning => <div className={styles.warningBanner} role="status" key={warning}>{warning}</div>)}
      {!loading && payload?.transactions.length === 0 ? <div className={styles.empty}><h2>No orders match these filters</h2><p>Adjust the search, status, or Dublin date range.</p></div> : null}
      {loading && !payload ? <div className={styles.empty}>Loading transaction records…</div> : null}

      {payload?.transactions.length ? (
        <>
          <div className={styles.desktopTable} aria-busy={loading}>
            <table>
              <thead><tr><th>Created</th><th>Order</th><th>Buyer</th><th>Seller</th><th>Type</th><th>Status</th><th>Provider</th><th>Amount as recorded</th><th /></tr></thead>
              <tbody>
                {payload.transactions.map(row => (
                  <tr key={row.id}>
                    <td>{dateTime(row.createdAt)}</td>
                    <td><Link href={`/admin/transactions/${row.id}`} className={styles.orderLink}>{row.title || row.listingTitle || 'Untitled order'}<small>{row.id}</small></Link></td>
                    <td>{row.buyerName}</td>
                    <td>{row.sellerName}</td>
                    <td>{row.type ?? 'Not recorded'}</td>
                    <td><span className={`${styles.pill} ${statusClass(row.status)}`}>{statusLabel(row.status)}</span></td>
                    <td>{row.paymentGateway ?? 'Not recorded'}</td>
                    <td>{recordedAmount(row)}</td>
                    <td><Link href={`/admin/transactions/${row.id}`} className={styles.detailLink}>Inspect →</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className={styles.mobileList} aria-busy={loading}>
            {payload.transactions.map(row => (
              <article key={row.id} className={styles.mobileCard}>
                <div className={styles.mobileCardTop}>
                  <Link href={`/admin/transactions/${row.id}`} className={styles.orderLink}>{row.title || row.listingTitle || 'Untitled order'}<small>{row.id}</small></Link>
                  <span className={`${styles.pill} ${statusClass(row.status)}`}>{statusLabel(row.status)}</span>
                </div>
                <dl>
                  <div><dt>Created</dt><dd>{dateTime(row.createdAt)}</dd></div>
                  <div><dt>Buyer / seller</dt><dd>{row.buyerName} → {row.sellerName}</dd></div>
                  <div><dt>Order type</dt><dd>{row.type ?? 'Not recorded'}</dd></div>
                  <div><dt>Amount</dt><dd>{recordedAmount(row)}</dd></div>
                  <div><dt>Provider</dt><dd>{row.paymentGateway ?? 'Not recorded'}</dd></div>
                  <div><dt>Order-row evidence</dt><dd>{referenceSummary(row)}</dd></div>
                </dl>
                <Link href={`/admin/transactions/${row.id}`} className={styles.mobileInspect}>Inspect transaction →</Link>
              </article>
            ))}
          </div>
        </>
      ) : null}

      <nav className={styles.pagination} aria-label="Transaction result pages">
        <button type="button" onClick={() => setPage(current => Math.max(1, current - 1))} disabled={!payload || payload.page <= 1 || loading}>Previous</button>
        <span>{payload ? `Page ${payload.page} of ${Math.max(1, payload.pageCount)}` : 'Page —'}</span>
        <button type="button" onClick={() => setPage(current => current + 1)} disabled={!payload || payload.page >= payload.pageCount || loading}>Next</button>
      </nav>

      <details className={styles.coverage}>
        <summary>Financial and data semantics</summary>
        <p>{payload?.basis ?? 'Recorded order rows only.'}</p>
        <p>Payment cents are displayed only when present. Legacy <code>orders.amount</code> units vary by order type and are not converted. This page does not calculate GMV, seller liabilities, net proceeds, or profit; an order status is not provider refund confirmation.</p>
        <p>CSV export contains only the currently loaded page (up to {payload?.pageSize ?? 25} rows), not every matching order.</p>
      </details>
    </main>
  )
}
