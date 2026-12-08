'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import styles from '../TransactionsClient.module.css'
import detailStyles from './TransactionDetailClient.module.css'

type Party = {
  id: string
  name: string
  country: string | null
  accountType: string | null
  verified: boolean
  registeredAt: string | null
} | null

type Listing = { id: string; title: string; product_type: string | null; status: string; category: string | null } | null

type PaymentEvidence = {
  available: boolean
  gateway: string | null
  paymentAmountCents: number | null
  stripePaymentIntentRecorded: boolean | null
  stripeTransferRecorded: boolean | null
  paypalCaptureRecorded: boolean | null
  paypalPayoutBatchRecorded: boolean | null
  paypalPayoutStatus: string | null
  providerReferencesAvailable: boolean
}

type Transaction = {
  id: string
  buyerId: string | null
  sellerId: string | null
  listingId: string | null
  title: string | null
  amount: number | string | null
  currency: string | null
  type: string | null
  status: string | null
  createdAt: string | null
  updatedAt: string | null
  buyer: Party
  seller: Party
  listing: Listing
  paymentEvidence: PaymentEvidence
  trustDiscount: { available: boolean; cents: number | null; status: string | null }
  orderDisputeReason: string | null
}

type TransactionItem = {
  id: string
  title: string
  quantity: number | null
  unitAmountCents: number | null
  subtotalCents: number | null
  buyerFeeCents: number | null
  platformFeeSnapshotCents: number | null
  sellerPayoutSnapshotCents: number | null
  deliveryStatus: string | null
  sellerId: string | null
  sellerName: string
  listingId: string | null
  stripeTransferRecorded: boolean
  transferStatus: string | null
  paypalPayoutBatchRecorded: boolean
  paypalPayoutStatus: string | null
}

type Dispute = {
  id: string
  orderItemId: string | null
  reason: string | null
  details: string | null
  status: string | null
  createdAt: string | null
  closedAt: string | null
  dueBy: string | null
  raisedById: string | null
  againstUserId: string | null
  resolvedInFavourOf: string | null
  resolvedAt: string | null
  raisedBy: string
  against: string
}

type LedgerRow = {
  id: string
  order_line_id: string | null
  seller_id: string | null
  amount_cents: number | null
  original_amount_cents: number | null
  seller_reversed_cents: number | null
  gross_amount_cents: number | null
  gross_refunded_cents: number | null
  buyer_fee_cents: number | null
  buyer_refunded_cents: number | null
  platform_fee_cents: number | null
  currency: string | null
  charge_id: string | null
  transfer_id: string | null
  transfer_reversal_id: string | null
  refund_id: string | null
  payout_id: string | null
  state: string | null
  reason: string | null
  created_at: string | null
  updated_at: string | null
}

type RefundRow = {
  id: string
  ledger_id: string
  order_id: string
  amount_cents: number | null
  seller_reversal_amount_cents: number | null
  stripe_transfer_reversal_id: string | null
  stripe_refund_id: string | null
  state: string | null
  reason: string | null
  created_at: string | null
  updated_at: string | null
}

type DisputeResolution = {
  action: string
  state: string
  reason: string
  updated_at: string | null
  completed_at: string | null
  hasPriorError: boolean
} | null

type StripeDisputeEvent = {
  stripeEventId: string
  disputeId: string
  chargeId: string
  eventType: string
  status: string
  amountCents: number
  currency: string
  reason: string | null
  eventCreatedAt: string | null
  resolution: DisputeResolution
}

type OptionalRows<T> = { available: boolean; rows: T[]; note: string }

type TransactionDetailResponse = {
  transaction: Transaction
  items: { available: boolean; rows: TransactionItem[]; note: string }
  disputes: { available: boolean; lineScopeAvailable: boolean; rows: Dispute[] }
  settlement: {
    ledger: OptionalRows<LedgerRow>
    refunds: OptionalRows<RefundRow>
    stripeDisputes: OptionalRows<StripeDisputeEvent>
  }
  coverage: Record<string, string>
  warnings: string[]
}

function dateTime(value: string | null): string {
  if (!value) return 'Not recorded'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? 'Not recorded'
    : date.toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Dublin' })
}

function label(value: string | null | undefined): string {
  return value ? value.replace(/[_-]/g, ' ').replace(/\b\w/g, character => character.toUpperCase()) : 'Not recorded'
}

function moneyCents(value: unknown, currency: string | null): string {
  if (value == null || value === '') return 'Not recorded'
  const cents = Number(value)
  if (!Number.isSafeInteger(cents)) return 'Invalid stored cents value'
  const code = currency?.trim().toUpperCase()
  if (!code) return `${cents.toLocaleString('en-IE')} cents · currency not recorded`
  if (!/^[A-Z]{3}$/.test(code)) return `${cents.toLocaleString('en-IE')} cents · invalid currency code`
  try {
    return new Intl.NumberFormat('en-IE', { style: 'currency', currency: code }).format(cents / 100)
  } catch {
    return `${cents.toLocaleString('en-IE')} cents · unsupported currency ${code}`
  }
}

function rawOrderAmount(value: number | string | null, currency: string | null): string {
  if (value == null) return 'Not recorded'
  return `${value} ${currency ?? ''} · units as stored; not converted`.trim()
}

function presence(value: boolean | null, available = true): string {
  if (!available || value == null) return 'Unavailable in this schema'
  return value ? 'Reference recorded on the order row' : 'No reference recorded on the order row'
}

function statusClass(status: string | null): string {
  if (status === 'completed' || status === 'paid' || status === 'released' || status === 'succeeded' || status === 'won') return styles.good
  if (status === 'disputed' || status === 'refunded' || status === 'cancelled' || status === 'chargeback_open' || status === 'failed' || status === 'lost') return styles.alert
  return styles.pending
}

function Metric({ title, value, sub }: { title: string; value: string; sub?: string }) {
  return <div className={detailStyles.metric}><span>{title}</span><strong>{value}</strong>{sub ? <small>{sub}</small> : null}</div>
}

function partyLink(party: Party, id: string | null) {
  if (!id) return <span>Not recorded</span>
  return <Link href={`/admin/members/${id}`}>{party?.name || 'Member unavailable'}<small>{id}</small></Link>
}

function OptionalSection<T>({ title, source, children }: { title: string; source: OptionalRows<T>; children: (row: T, index: number) => React.ReactNode }) {
  return (
    <section className={detailStyles.section}>
      <div className={detailStyles.sectionHead}>
        <div><h2>{title}</h2><p>{source.note}</p></div>
        <span className={`${styles.pill} ${source.available ? styles.neutral : styles.pending}`}>{source.available ? 'Source queried' : 'Unavailable'}</span>
      </div>
      {source.rows.length ? <div className={detailStyles.recordList}>{source.rows.map(children)}</div> : <div className={detailStyles.empty}>{source.available ? 'No matching rows were returned from this source.' : 'This evidence source is unavailable in the current schema or access context.'}</div>}
    </section>
  )
}

export default function TransactionDetailClient({ transactionId }: { transactionId: string }) {
  const [payload, setPayload] = useState<TransactionDetailResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      setLoading(true)
      setError('')
      try {
        const response = await fetch(`/api/admin/transactions/${encodeURIComponent(transactionId)}`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        const body = await response.json() as TransactionDetailResponse & { error?: string }
        if (!response.ok) {
          throw new Error(body.error ?? (response.status === 404 ? 'Transaction record not found.' : `Transaction details could not be loaded (${response.status}).`))
        }
        setPayload(body)
      } catch (cause) {
        if (controller.signal.aborted) return
        setPayload(null)
        setError(cause instanceof Error ? cause.message : 'Transaction details could not be loaded.')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void load()
    return () => controller.abort()
  }, [transactionId])

  const transaction = payload?.transaction
  const listingHref = transaction?.listing
    ? `/${transaction.listing.product_type === 'service' ? 'services' : 'products'}/${transaction.listing.id}`
    : null

  return (
    <main className={styles.page} id="main-content">
      <div className={styles.topline}>
        <Link href="/admin/transactions" className={styles.back}>← Transactions</Link>
        <Link href="/admin" className={styles.back}>Admin overview</Link>
      </div>
      {loading && !payload ? <div className={styles.empty}>Loading transaction details…</div> : null}
      {error ? <div className={styles.error} role="alert">{error}</div> : null}

      {transaction && payload ? (
        <>
          <header className={detailStyles.hero}>
            <div className={detailStyles.heroTitle}>
              <div className={detailStyles.eyebrow}>TRANSACTION RECORD · READ ONLY</div>
              <h1>{transaction.title || transaction.listing?.title || 'Untitled order'}</h1>
              <code>{transaction.id}</code>
              <div className={detailStyles.badges}>
                <span className={`${styles.pill} ${statusClass(transaction.status)}`}>{label(transaction.status)}</span>
                <span className={`${styles.pill} ${styles.neutral}`}>{label(transaction.type)}</span>
                <span className={`${styles.pill} ${styles.neutral}`}>{transaction.paymentEvidence.gateway ?? 'Provider not recorded'}</span>
              </div>
            </div>
            <div className={detailStyles.heroMeta}>
              <span>Created</span><strong>{dateTime(transaction.createdAt)}</strong>
              <span>Updated</span><strong>{dateTime(transaction.updatedAt)}</strong>
            </div>
          </header>

          {payload.warnings.map(warning => <div key={warning} className={detailStyles.warning} role="status">{warning}</div>)}

          <section className={detailStyles.section} aria-label="Recorded transaction amounts">
            <div className={detailStyles.metricGrid}>
              <Metric
                title="Payment amount (stored cents)"
                value={!transaction.paymentEvidence.available
                  ? 'Unavailable'
                  : transaction.paymentEvidence.paymentAmountCents == null
                    ? 'Not recorded'
                    : moneyCents(transaction.paymentEvidence.paymentAmountCents, transaction.currency)}
                sub="Only an explicit payment-cents field is formatted; no FX conversion is applied."
              />
              <Metric title="Order amount (as stored)" value={rawOrderAmount(transaction.amount, transaction.currency)} sub="Legacy units vary by order type and are not converted." />
              <Metric
                title="Trust discount"
                value={!transaction.trustDiscount.available
                  ? 'Unavailable'
                  : transaction.trustDiscount.cents == null
                    ? 'Not recorded'
                    : moneyCents(transaction.trustDiscount.cents, transaction.currency)}
                sub={transaction.trustDiscount.available ? label(transaction.trustDiscount.status) : 'Source fields unavailable'}
              />
            </div>
            <p className={detailStyles.caution}>These stored transaction fields are not an accounting reconciliation. Do not treat transaction value, fee snapshots, seller liabilities, processor costs, or order status as verified revenue, refund, or profit.</p>
          </section>

          <div className={detailStyles.twoColumns}>
            <section className={detailStyles.section}>
              <div className={detailStyles.sectionHead}><div><h2>People and listing</h2><p>Profile records linked to this order</p></div></div>
              <dl className={detailStyles.definitionList}>
                <div><dt>Buyer</dt><dd>{partyLink(transaction.buyer, transaction.buyerId)}</dd></div>
                <div><dt>Seller</dt><dd>{partyLink(transaction.seller, transaction.sellerId)}{transaction.type === 'product_basket' && !transaction.sellerId ? <small>Basket may contain multiple item sellers.</small> : null}</dd></div>
                <div><dt>Listing</dt><dd>{transaction.listing && listingHref ? <Link href={listingHref}>{transaction.listing.title}<small>{transaction.listing.status} · {transaction.listing.category ?? transaction.listing.product_type ?? 'Uncategorised'}</small></Link> : 'No linked listing record'}</dd></div>
                <div><dt>Currency</dt><dd>{transaction.currency ?? 'Not recorded'}</dd></div>
              </dl>
            </section>

            <section className={detailStyles.section}>
              <div className={detailStyles.sectionHead}><div><h2>Payment and payout evidence</h2><p>Order-row reference presence only; no provider calls or payment operations</p></div></div>
              <dl className={detailStyles.definitionList}>
                <div><dt>Provider</dt><dd>{transaction.paymentEvidence.available ? transaction.paymentEvidence.gateway ?? 'Not recorded' : 'Unavailable in this schema'}</dd></div>
                <div><dt>Payment intent</dt><dd>{presence(transaction.paymentEvidence.stripePaymentIntentRecorded, transaction.paymentEvidence.providerReferencesAvailable)}</dd></div>
                <div><dt>Stripe transfer</dt><dd>{presence(transaction.paymentEvidence.stripeTransferRecorded, transaction.paymentEvidence.providerReferencesAvailable)}</dd></div>
                <div><dt>PayPal capture</dt><dd>{presence(transaction.paymentEvidence.paypalCaptureRecorded, transaction.paymentEvidence.providerReferencesAvailable)}</dd></div>
                <div><dt>PayPal payout batch</dt><dd>{presence(transaction.paymentEvidence.paypalPayoutBatchRecorded, transaction.paymentEvidence.providerReferencesAvailable)}{transaction.paymentEvidence.paypalPayoutStatus ? ` · ${transaction.paymentEvidence.paypalPayoutStatus}` : ''}</dd></div>
              </dl>
            </section>
          </div>

          {transaction.type === 'product_basket' ? (
            <section className={detailStyles.section}>
              <div className={detailStyles.sectionHead}>
                <div><h2>Basket items</h2><p>Line-level fulfillment and payout evidence, shown separately from the parent order</p></div>
                <span className={`${styles.pill} ${payload.items.available ? styles.neutral : styles.pending}`}>{payload.items.available ? 'Item source queried' : 'Item source unavailable'}</span>
              </div>
              {payload.items.rows.length ? (
                <div className={detailStyles.recordList}>
                  {payload.items.rows.map(item => (
                    <article className={detailStyles.recordCard} key={item.id}>
                      <div className={detailStyles.recordHeader}>
                        <div><h3>{item.title || 'Untitled item'}</h3><p>Line ID <code>{item.id}</code></p></div>
                        <span className={`${styles.pill} ${statusClass(item.deliveryStatus)}`}>{label(item.deliveryStatus)}</span>
                      </div>
                      <dl className={detailStyles.recordFacts}>
                        <div><dt>Seller</dt><dd>{item.sellerId ? <Link href={`/admin/members/${item.sellerId}`}>{item.sellerName}<small>{item.sellerId}</small></Link> : item.sellerName}</dd></div>
                        <div><dt>Quantity</dt><dd>{item.quantity ?? 'Not recorded'}</dd></div>
                        <div><dt>Unit amount snapshot</dt><dd>{moneyCents(item.unitAmountCents, transaction.currency)}</dd></div>
                        <div><dt>Subtotal snapshot</dt><dd>{moneyCents(item.subtotalCents, transaction.currency)}</dd></div>
                        <div><dt>Buyer fee snapshot</dt><dd>{moneyCents(item.buyerFeeCents, transaction.currency)}</dd></div>
                        <div><dt>Platform fee snapshot</dt><dd>{moneyCents(item.platformFeeSnapshotCents, transaction.currency)}</dd></div>
                        <div><dt>Seller payout snapshot</dt><dd>{moneyCents(item.sellerPayoutSnapshotCents, transaction.currency)}</dd></div>
                        <div><dt>Stripe transfer</dt><dd>{item.stripeTransferRecorded ? 'Reference recorded on item row' : 'No reference recorded on item row'}{item.transferStatus ? ` · ${item.transferStatus}` : ''}</dd></div>
                        <div><dt>PayPal batch</dt><dd>{item.paypalPayoutBatchRecorded ? `Reference recorded${item.paypalPayoutStatus ? ` · ${item.paypalPayoutStatus}` : ''}` : 'No reference recorded on item row'}</dd></div>
                      </dl>
                    </article>
                  ))}
                </div>
              ) : <div className={detailStyles.empty}>{payload.items.available ? 'No basket line rows were returned.' : 'Basket line details are unavailable; no line totals are inferred from the parent order.'}</div>}
              <p className={detailStyles.caution}>{payload.items.note} Item snapshots are not recognised revenue or final seller settlement.</p>
            </section>
          ) : null}

          {transaction.orderDisputeReason || payload.disputes.rows.length || !payload.disputes.available || !payload.disputes.lineScopeAvailable ? (
            <section className={detailStyles.section}>
              <div className={detailStyles.sectionHead}><div><h2>Application disputes</h2><p>Case records linked to this order; separate from stored processor webhook events</p></div></div>
              {transaction.orderDisputeReason ? <p className={detailStyles.disputeReason}><strong>Order dispute reason:</strong> {transaction.orderDisputeReason}</p> : null}
              {!payload.disputes.available ? <div className={detailStyles.empty}>Application dispute records are unavailable in this schema.</div> : null}
              {payload.disputes.rows.length ? payload.disputes.rows.map(dispute => (
                <article className={detailStyles.dispute} key={dispute.id}>
                  <div className={detailStyles.disputeHeading}>
                    <div><strong>{dispute.reason ?? 'Reason not recorded'}</strong><span>{label(dispute.status)} · opened {dateTime(dispute.createdAt)}</span></div>
                    <span className={`${styles.pill} ${statusClass(dispute.status)}`}>{label(dispute.status)}</span>
                  </div>
                  <p>{dispute.details || 'No details recorded.'}</p>
                  <p><strong>Raised by:</strong> {dispute.raisedBy} · <strong>Against:</strong> {dispute.against}</p>
                  {dispute.orderItemId ? <p><strong>Order item:</strong> <code>{dispute.orderItemId}</code></p> : !payload.disputes.lineScopeAvailable ? <p className={detailStyles.note}>Per-line dispute scope is unavailable in this schema.</p> : null}
                  {dispute.resolvedInFavourOf ? <p><strong>Resolution:</strong> {label(dispute.resolvedInFavourOf)} · {dateTime(dispute.resolvedAt)}</p> : null}
                  <small>Due {dateTime(dispute.dueBy)} · closed {dateTime(dispute.closedAt)} · case {dispute.id}</small>
                </article>
              )) : payload.disputes.available && transaction.orderDisputeReason ? <p className={detailStyles.note}>An order-level dispute reason is recorded, but no linked application dispute row was returned.</p> : null}
            </section>
          ) : null}

          <OptionalSection title="Settlement ledger records" source={payload.settlement.ledger}>
            {(row, index) => (
              <article className={detailStyles.recordCard} key={row.id ?? index}>
                <div className={detailStyles.recordHeader}>
                  <div><h3>Ledger row · {label(row.state)}</h3><p>Record <code>{row.id}</code> · {dateTime(row.created_at)}</p></div>
                  <span className={`${styles.pill} ${statusClass(row.state)}`}>{label(row.state)}</span>
                </div>
                <dl className={detailStyles.recordFacts}>
                  <div><dt>Scope</dt><dd>{row.order_line_id ? `Order item ${row.order_line_id}` : 'Order-level row'}</dd></div>
                  <div><dt>Seller</dt><dd>{row.seller_id ? <Link href={`/admin/members/${row.seller_id}`}>Open member profile<small>{row.seller_id}</small></Link> : 'Not recorded'}</dd></div>
                  <div><dt>Current amount snapshot</dt><dd>{moneyCents(row.amount_cents, row.currency)}</dd></div>
                  <div><dt>Original amount snapshot</dt><dd>{moneyCents(row.original_amount_cents, row.currency)}</dd></div>
                  <div><dt>Gross amount snapshot</dt><dd>{moneyCents(row.gross_amount_cents, row.currency)}</dd></div>
                  <div><dt>Gross refunded snapshot</dt><dd>{moneyCents(row.gross_refunded_cents, row.currency)}</dd></div>
                  <div><dt>Buyer fee snapshot</dt><dd>{moneyCents(row.buyer_fee_cents, row.currency)}</dd></div>
                  <div><dt>Buyer refunded snapshot</dt><dd>{moneyCents(row.buyer_refunded_cents, row.currency)}</dd></div>
                  <div><dt>Platform fee snapshot</dt><dd>{moneyCents(row.platform_fee_cents, row.currency)}</dd></div>
                  <div><dt>Seller reversed snapshot</dt><dd>{moneyCents(row.seller_reversed_cents, row.currency)}</dd></div>
                  <div><dt>Charge reference</dt><dd>{row.charge_id ? 'Recorded' : 'Not recorded'}</dd></div>
                  <div><dt>Transfer / payout references</dt><dd>{row.transfer_id || row.payout_id ? 'At least one reference recorded' : 'No reference recorded on this ledger row'}</dd></div>
                  <div><dt>Reason</dt><dd>{row.reason ?? 'Not recorded'}</dd></div>
                  <div><dt>Updated</dt><dd>{dateTime(row.updated_at)}</dd></div>
                </dl>
              </article>
            )}
          </OptionalSection>

          <OptionalSection title="Persisted refund records" source={payload.settlement.refunds}>
            {(row, index) => (
              <article className={detailStyles.recordCard} key={row.id ?? index}>
                <div className={detailStyles.recordHeader}>
                  <div><h3>Refund row · {label(row.state)}</h3><p>Record <code>{row.id}</code> · {dateTime(row.created_at)}</p></div>
                  <span className={`${styles.pill} ${statusClass(row.state)}`}>{label(row.state)}</span>
                </div>
                <dl className={detailStyles.recordFacts}>
                  <div><dt>Requested amount snapshot</dt><dd>{moneyCents(row.amount_cents, transaction.currency)}</dd></div>
                  <div><dt>Seller reversal snapshot</dt><dd>{moneyCents(row.seller_reversal_amount_cents, transaction.currency)}</dd></div>
                  <div><dt>Stripe refund reference</dt><dd>{row.stripe_refund_id ? 'Recorded' : 'Not recorded'}</dd></div>
                  <div><dt>Transfer reversal reference</dt><dd>{row.stripe_transfer_reversal_id ? 'Recorded' : 'Not recorded'}</dd></div>
                  <div><dt>Reason</dt><dd>{row.reason ?? 'Not recorded'}</dd></div>
                  <div><dt>Updated</dt><dd>{dateTime(row.updated_at)}</dd></div>
                </dl>
              </article>
            )}
          </OptionalSection>

          <OptionalSection title="Stored Stripe dispute events" source={payload.settlement.stripeDisputes}>
            {(event, index) => (
              <article className={detailStyles.recordCard} key={event.stripeEventId ?? index}>
                <div className={detailStyles.recordHeader}>
                  <div><h3>{label(event.eventType)}</h3><p>Event {event.stripeEventId} · {dateTime(event.eventCreatedAt)}</p></div>
                  <span className={`${styles.pill} ${statusClass(event.status)}`}>{label(event.status)}</span>
                </div>
                <dl className={detailStyles.recordFacts}>
                  <div><dt>Dispute ID</dt><dd><code>{event.disputeId}</code></dd></div>
                  <div><dt>Charge reference</dt><dd>{event.chargeId ? 'Recorded' : 'Not recorded'}</dd></div>
                  <div><dt>Provider amount</dt><dd>{moneyCents(event.amountCents, event.currency)}</dd></div>
                  <div><dt>Reason</dt><dd>{event.reason ?? 'Not recorded'}</dd></div>
                </dl>
                {event.resolution ? (
                  <div className={detailStyles.resolution}>
                    <strong>Persisted operator reconciliation: {label(event.resolution.action)} · {label(event.resolution.state)}</strong>
                    <span>{event.resolution.reason}</span>
                    <small>Updated {dateTime(event.resolution.updated_at)}{event.resolution.completed_at ? ` · completed ${dateTime(event.resolution.completed_at)}` : ''}{event.resolution.hasPriorError ? ' · a prior attempt recorded an error (details withheld)' : ''}</small>
                  </div>
                ) : null}
              </article>
            )}
          </OptionalSection>

          <details className={detailStyles.coverage}>
            <summary>Data coverage and accounting semantics</summary>
            <p>All amounts above are persisted record fields, not calculated totals. No live Stripe or PayPal requests are made.</p>
            {Object.entries(payload.coverage).map(([key, value]) => <p key={key}><strong>{label(key)}:</strong> {value}</p>)}
          </details>
        </>
      ) : null}
    </main>
  )
}
