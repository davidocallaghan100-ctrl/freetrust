'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'

type SettlementOrder = {
  id: string
  title: string | null
  type: string | null
  status: string
  review_deadline_at: string | null
  refund_status: string | null
  dispute: { id: string; order_item_id: string | null; status: string; resolved_in_favour_of: string | null; resolved_at: string | null; closed_at: string | null } | null
}

type StripeDisputeSummary = {
  stripe_event_id: string
  dispute_id: string
  charge_id: string
  event_type: string
  status: string
  amount_cents: number
  currency: string
  reason: string | null
  event_created_at: string
  resolution: {
    action: string
    state: string
    actor: string
    reason: string
    transfer_ids: string[]
    updated_at: string
    completed_at: string | null
    last_error: string | null
  } | null
}

type SettlementRow = {
  id: string
  order_id: string
  charge_id: string
  order_line_id: string | null
  seller_id: string
  stripe_account_id: string
  amount_cents: number
  original_amount_cents: number
  gross_amount_cents: number
  gross_refunded_cents: number
  buyer_fee_cents: number
  buyer_refunded_cents: number
  currency: string
  transfer_id: string | null
  payout_id: string | null
  state: string
  reason: string | null
  created_at: string
  hasActiveAppDispute: boolean
  appDisputeBlocksRelease: boolean
  appDisputeBlocksRefund: boolean
  order: SettlementOrder | null
  order_item: { delivery_status: string | null; review_deadline_at: string | null } | null
  seller: { full_name: string | null; username: string | null } | null
  stripeDisputes: StripeDisputeSummary[]
}

type SettlementAccount = {
  accountId: string
  chargesEnabled: boolean
  payoutsEnabled: boolean
  payoutInterval: string
  available: { currency: string; amountCents: number }[]
  pending: { currency: string; amountCents: number }[]
  error: string | null
}

type RefundReconciliation = {
  id: string
  ledger_id: string
  order_id: string
  amount_cents: number
  seller_reversal_amount_cents: number
  stripe_refund_id: string | null
  stripe_transfer_reversal_id: string | null
  state: string
  reason: string
  created_at: string
  order: { title: string | null; status: string } | null
}

type ExternalRefundLine = {
  id: string
  order_id: string
  order_line_id: string | null
  amount_cents: number
  original_amount_cents: number
  seller_reversed_cents: number
  gross_amount_cents: number
  buyer_fee_cents: number
  buyer_refunded_cents: number
  remaining_buyer_cents: number
  currency: string
  transfer_id: string | null
  state: string
}

type ExternalRefundCase = {
  refund_id: string
  charge_id: string
  order_id: string
  amount_cents: number
  currency: string
  created_at: string
  observed_at: string
  observation_source: 'stripe_webhook' | 'release_preflight'
  raw_event_id: string | null
  order_status_before: string
  refund_status_before: string
  order: { title: string | null; status: string } | null
  ledgerLines: ExternalRefundLine[]
  resolution: {
    action: 'recover_seller' | 'absorb_platform_loss' | null
    state: 'pending' | 'processing' | 'failed' | 'completed'
    actor: string | null
    reason: string | null
    allocation_plan: Array<{ ledger_id: string; amount_cents: number }>
    result: Array<{
      ledger_id: string
      amount_cents: number
      expected_seller_reversal_cents: number
      actual_seller_reversal_cents: number
      seller_reversal_shortfall_cents: number
      platform_loss_cents: number
      reversal_id: string | null
    }>
    attempt_count: number
    last_error: string | null
    updated_at: string
    completed_at: string | null
    alert_sent_at: string | null
  } | null
}

type DashboardData = {
  enabled: boolean
  reason?: string
  asOf?: string
  rows: SettlementRow[]
  refunds: RefundReconciliation[]
  externalRefunds: ExternalRefundCase[]
  accounts: SettlementAccount[]
}

const shell: React.CSSProperties = {
  minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', padding: '1.1rem',
  fontFamily: 'var(--font-geist-sans), system-ui, sans-serif',
}
const card: React.CSSProperties = {
  border: '1px solid var(--ft-card-border)', borderRadius: 18,
  background: 'var(--ft-card-bg)', padding: '1rem',
}

function money(cents: number, currency: string) {
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency: currency.toUpperCase() }).format(Number(cents) / 100)
}

function fmtDate(value: string | null | undefined) {
  if (!value) return '—'
  return new Date(value).toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'short' })
}

function statusColor(status: string) {
  if (['held', 'paid_held', 'delivered'].includes(status)) return 'var(--ft-warning-text)'
  if (['released', 'refunded'].includes(status)) return 'var(--ft-success-text)'
  if (['payout_failed', 'chargeback', 'chargeback_open', 'disputed', 'refund_pending'].includes(status)) return 'var(--ft-danger)'
  return 'var(--ft-info-text)'
}

export default function SettlementDashboardPage() {
  const [data, setData] = useState<DashboardData | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const response = await fetch('/api/admin/settlements', { cache: 'no-store' })
      const payload = await response.json() as DashboardData & { error?: string }
      if (!response.ok) throw new Error(payload.error ?? 'Could not load settlement data')
      setData(payload)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not load settlement data')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const counts = useMemo(() => {
    const rows = data?.rows ?? []
    const olderThan60Days = Date.now() - 60 * 24 * 60 * 60 * 1000
    return {
      held: rows.filter(row => row.state === 'held').length,
      pending: rows.filter(row => row.state === 'release_pending').length,
      failed: rows.filter(row => row.state === 'payout_failed').length,
      overdue: rows.filter(row => ['held', 'release_pending', 'payout_failed'].includes(row.state) && new Date(row.created_at).getTime() < olderThan60Days).length,
    }
  }, [data])

  const act = async (key: string, payload: Record<string, unknown>) => {
    setBusy(key)
    setNotice(null)
    try {
      const response = await fetch('/api/admin/settlements', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      })
      const result = await response.json() as { error?: string; result?: { status?: string } }
      if (!response.ok) throw new Error(result.error ?? 'Settlement action failed')
      setNotice(`Action accepted${result.result?.status ? ` — ${result.result.status}` : ''}.`)
      await load()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Settlement action failed')
    } finally {
      setBusy(null)
    }
  }

  const release = (row: SettlementRow) => {
    const reason = window.prompt('Reason for releasing this seller payout:')?.trim()
    if (!reason) return
    void act(`release:${row.id}`, {
      action: 'release', orderId: row.order_id,
      ...(row.order?.type === 'product_basket' && row.order_line_id ? { orderLineId: row.order_line_id } : {}),
      reason,
    })
  }

  const refund = (row: SettlementRow) => {
    const basketLine = row.order?.type === 'product_basket'
    const fullLineTotal = Number(row.gross_amount_cents) + Number(row.buyer_fee_cents)
    if (Number(row.buyer_refunded_cents) !== 0 || Number(row.gross_refunded_cents) !== 0) {
      setNotice('Only an untouched held settlement line can be fully refunded during the pilot.')
      return
    }
    if (basketLine && !row.order_line_id) {
      setNotice('A basket refund must identify one specific item.')
      return
    }
    if (basketLine) {
      if (!window.confirm(`Refund the full basket item amount of ${money(fullLineTotal, row.currency)}, including the buyer fee? Seller recovery will follow the existing held-payout rules.`)) return
    } else if (!window.confirm(`Refund the full held item amount of ${money(fullLineTotal, row.currency)}, including the buyer fee? Partial refunds are unavailable during the pilot.`)) {
      return
    }
    if (!Number.isSafeInteger(fullLineTotal) || fullLineTotal <= 0) {
      setNotice('The full held refund amount is invalid; no refund was submitted.')
      return
    }
    const reason = window.prompt('Reason for this buyer refund:')?.trim()
    if (!reason) return
    void act(`refund:${row.id}`, {
      action: 'refund', orderId: row.order_id, ledgerId: row.id, amountCents: fullLineTotal,
      ...(basketLine && row.order_line_id ? { orderLineId: row.order_line_id } : {}),
      reason,
    })
  }

  const retry = (row: SettlementRow) => {
    const reason = window.prompt('Reason for retrying the confirmed failed payout:')?.trim()
    if (!reason) return
    void act(`retry:${row.id}`, {
      action: 'retry_payout', orderId: row.order_id,
      ...(row.order?.type === 'product_basket' && row.order_line_id ? { orderLineId: row.order_line_id } : {}),
      reason,
    })
  }

  const reconcileRefund = (refund: RefundReconciliation) => {
    if (!window.confirm(`Check Stripe and safely resume refund ${refund.id.slice(0, 8)}?`)) return
    void act(`reconcile:${refund.id}`, {
      action: 'reconcile_refund', orderId: refund.order_id, refundRequestId: refund.id,
      reason: 'Admin-triggered reconciliation',
    })
  }

  const reconcileStripeDispute = (row: SettlementRow, dispute: StripeDisputeSummary, action: 'restore_seller' | 'confirm_chargeback') => {
    const restore = action === 'restore_seller'
    const confirmation = restore
      ? `Stripe marked this dispute outcome as ${dispute.status}. Restore any reversed seller balance transfer? This does not create a bank payout.`
      : 'Stripe marked this dispute as lost. Keep the settlement chargeback-locked and reverse eligible unpaid seller funds?'
    if (!window.confirm(confirmation)) return
    const reason = window.prompt(`Type the admin reason for ${restore ? 'restoring seller funds' : 'confirming the chargeback'} (1–1000 characters):`)?.trim()
    if (!reason) return
    if (reason.length > 1000) {
      setNotice('The admin reason must be 1–1000 characters.')
      return
    }
    void act(`${action}:${dispute.dispute_id}`, {
      action,
      orderId: row.order_id,
      disputeId: dispute.dispute_id,
      closingEventId: dispute.stripe_event_id,
      reason,
    })
  }

  const decideDispute = async (row: SettlementRow) => {
    const dispute = row.order?.dispute
    const disputeId = dispute?.id
    if (!disputeId) return
    const scope = dispute.order_item_id
      ? `item ${dispute.order_item_id.slice(0, 8)}`
      : `entire order ${row.order_id.slice(0, 8)}`
    const outcome = window.prompt(`Enter the decision for ${scope}: buyer, seller, or split`)?.trim().toLowerCase()
    if (!outcome || !['buyer', 'seller', 'split'].includes(outcome)) {
      if (outcome) setNotice('Decision must be buyer, seller, or split.')
      return
    }
    const admin_notes = window.prompt('Decision rationale (required, 1–2000 characters):')?.trim()
    if (!admin_notes) return
    setBusy(`decision:${disputeId}`)
    setNotice(null)
    try {
      const response = await fetch(`/api/disputes/${encodeURIComponent(disputeId)}/resolve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ in_favour_of: outcome, admin_notes }),
      })
      const result = await response.json() as { error?: string; dispute?: { order_item_id: string | null } }
      if (!response.ok) throw new Error(result.error ?? 'Could not record the admin decision')
      setNotice(row.order?.type === 'product_basket'
        ? 'Line-scoped dispute decision recorded. Seller-favourable decisions can release that item; buyer/split outcomes remain held and fail-closed.'
        : outcome === 'split'
          ? 'Split decision recorded; the order remains held and release/refund actions stay disabled.'
          : `Dispute decision recorded. A ${outcome}-favourable full ${outcome === 'seller' ? 'release' : 'refund'} is the only settlement action permitted.`)
      await load()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not record the admin decision')
    } finally {
      setBusy(null)
    }
  }

  const rows = data?.rows ?? []
  const accounts = data?.accounts ?? []

  return (
    <main style={shell}>
      <div style={{ maxWidth: 1440, margin: '0 auto', paddingTop: '1.25rem' }}>
        <Link href="/admin" style={{ color: 'var(--ft-info-text)', fontSize: '.9rem', textDecoration: 'none' }}>← Admin dashboard</Link>
        <header style={{ display: 'flex', alignItems: 'end', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap', margin: '1rem 0 1.25rem' }}>
          <div>
            <p style={{ color: 'var(--ft-market-accent)', fontSize: '.72rem', fontWeight: 900, letterSpacing: '.14em', textTransform: 'uppercase', margin: 0 }}>Marketplace operations</p>
            <h1 style={{ fontSize: 'clamp(1.8rem, 4vw, 2.7rem)', margin: '.35rem 0', letterSpacing: '-.04em' }}>Settlement control centre</h1>
            <p style={{ margin: 0, maxWidth: 680, color: 'var(--ft-text-secondary)', lineHeight: 1.6 }}>Review delayed seller payouts, refunds, and Stripe Connect account readiness. This view is read-only for account balances; settlement actions require a reason.</p>
          </div>
          <button type="button" onClick={() => void load()} disabled={loading} style={{ minHeight: 44, borderRadius: 12, border: '1px solid var(--ft-panel-border)', background: 'var(--ft-accent-soft)', color: 'var(--ft-accent)', fontWeight: 800, padding: '0 1rem', cursor: loading ? 'wait' : 'pointer' }}>{loading ? 'Refreshing…' : 'Refresh data'}</button>
        </header>

        {!data?.enabled ? (
          <section style={{ ...card, borderColor: 'var(--ft-warning-border)', color: 'var(--ft-warning-text)', lineHeight: 1.6 }}>
            <strong>Settlement controls are unavailable.</strong> {data?.reason ?? 'Waiting for the test-only feature configuration.'}
          </section>
        ) : null}
        {notice ? <p role="status" style={{ ...card, color: notice.toLowerCase().includes('failed') || notice.toLowerCase().includes('could not') ? 'var(--ft-danger-text)' : 'var(--ft-success-text)', margin: '0 0 1rem' }}>{notice}</p> : null}

        <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '.75rem', marginBottom: '1rem' }}>
          {[
            ['Funds held', counts.held, 'var(--ft-warning-text)'],
            ['Bank payouts pending', counts.pending, 'var(--ft-info-text)'],
            ['Failed payouts', counts.failed, 'var(--ft-danger)'],
            ['Unresolved >60 days', counts.overdue, 'var(--ft-orange-text)'],
          ].map(([label, value, color]) => (
            <div key={String(label)} style={{ ...card, padding: '1rem 1.1rem' }}>
              <div style={{ color: 'var(--ft-text-secondary)', fontSize: '.78rem', fontWeight: 700 }}>{label}</div>
              <div style={{ color: String(color), fontSize: '1.75rem', fontWeight: 900, marginTop: '.25rem' }}>{value}</div>
            </div>
          ))}
        </section>

        <section style={{ ...card, marginBottom: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '.75rem', flexWrap: 'wrap', alignItems: 'baseline' }}>
            <h2 style={{ margin: 0, fontSize: '1.05rem' }}>Stripe Connect account report</h2>
            <span style={{ color: 'var(--ft-text-tertiary)', fontSize: '.78rem' }}>Read-only · {fmtDate(data?.asOf)}</span>
          </div>
          {accounts.length ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '.7rem', marginTop: '.8rem' }}>
            {accounts.map(account => (
              <article key={account.accountId} style={{ border: '1px solid var(--ft-control-border)', borderRadius: 14, padding: '.85rem', background: 'var(--ft-inset-bg)' }}>
                <div style={{ fontWeight: 800, fontSize: '.86rem', overflowWrap: 'anywhere' }}>{account.accountId}</div>
                {account.error ? <p style={{ color: 'var(--ft-danger-text)', marginBottom: 0, fontSize: '.8rem' }}>{account.error}</p> : <>
                  <p style={{ color: 'var(--ft-text-secondary)', fontSize: '.8rem', margin: '.35rem 0' }}>Charges {account.chargesEnabled ? 'enabled' : 'disabled'} · payouts {account.payoutsEnabled ? 'enabled' : 'disabled'} · schedule {account.payoutInterval}</p>
                  <p style={{ margin: '.4rem 0 0', fontSize: '.82rem' }}>Available: {account.available.map(x => money(x.amountCents, x.currency)).join(' · ') || '—'}</p>
                  <p style={{ margin: '.2rem 0 0', color: 'var(--ft-text-secondary)', fontSize: '.82rem' }}>Pending: {account.pending.map(x => money(x.amountCents, x.currency)).join(' · ') || '—'}</p>
                </>}
              </article>
            ))}
          </div> : <p style={{ color: 'var(--ft-text-tertiary)', marginBottom: 0 }}>No connected accounts in the current settlement rows.</p>}
        </section>

        <section style={{ ...card, marginBottom: '1rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.05rem' }}>Refund reconciliation queue</h2>
          <p style={{ color: 'var(--ft-text-secondary)', fontSize: '.8rem', margin: '.25rem 0 .7rem' }}>Ambiguous provider outcomes stay fail-closed until Stripe is checked. Reconciliation reuses the original provider idempotency keys.</p>
          {(data?.refunds ?? []).length ? <div style={{ display: 'grid', gap: '.55rem' }}>
            {(data?.refunds ?? []).map(refund => (
              <article key={refund.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '.75rem', alignItems: 'center', flexWrap: 'wrap', border: '1px solid var(--ft-control-border)', borderRadius: 12, padding: '.7rem .8rem', background: 'var(--ft-inset-bg)' }}>
                <div>
                  <div style={{ fontWeight: 800 }}>{refund.order?.title ?? `Order ${refund.order_id.slice(0, 8)}`} · {money(refund.amount_cents, 'EUR')}</div>
                  <div style={{ color: 'var(--ft-text-secondary)', fontSize: '.75rem', marginTop: '.2rem' }}>{refund.state} · order {refund.order?.status ?? 'unknown'} · {refund.reason}</div>
                  <div style={{ color: 'var(--ft-text-tertiary)', fontSize: '.72rem', marginTop: '.15rem' }}>Request {refund.id} · Stripe refund {refund.stripe_refund_id ?? 'not recorded'} · seller reversal {refund.stripe_transfer_reversal_id ?? 'not recorded'}</div>
                </div>
                {['pending', 'reversal_succeeded'].includes(refund.state)
                  ? <button type="button" disabled={Boolean(busy)} onClick={() => reconcileRefund(refund)} style={actionStyle('#1e3a8a')}>{busy === `reconcile:${refund.id}` ? 'Checking…' : 'Reconcile'}</button>
                  : <span style={{ color: 'var(--ft-warning-text)', fontSize: '.75rem' }}>Needs manual review</span>}
              </article>
            ))}
          </div> : <p style={{ color: 'var(--ft-text-tertiary)', marginBottom: 0 }}>No pending refund reconciliation records.</p>}
        </section>

        <section style={{ ...card, marginBottom: '1rem', borderColor: 'var(--ft-danger-border)' }}>
          <h2 style={{ margin: 0, fontSize: '1.05rem' }}>External Stripe refunds · quarantine</h2>
          <p style={{ color: 'var(--ft-text-secondary)', fontSize: '.8rem', lineHeight: 1.55, margin: '.3rem 0 .8rem' }}>
            Successful refunds with no matching app request remain blocked from payout/release. Allocate exact line totals; seller recovery is capped to remaining transfer value. If Stripe reports an insufficient balance, the seller shortfall is preserved and the remaining refund is recorded as platform loss.
          </p>
          {(data?.externalRefunds ?? []).length ? <div style={{ display: 'grid', gap: '.8rem' }}>
            {(data?.externalRefunds ?? []).map(refund => (
              <ExternalRefundReviewCard
                key={refund.refund_id}
                refund={refund}
                busy={Boolean(busy)}
                onSubmit={(payload) => void act(`external-refund:${refund.refund_id}`, {
                  action: 'allocate_external_refund',
                  orderId: refund.order_id,
                  externalRefundId: refund.refund_id,
                  ...payload,
                })}
              />
            ))}
          </div> : <p style={{ color: 'var(--ft-text-tertiary)', marginBottom: 0 }}>No external Stripe refunds are quarantined.</p>}
        </section>

        <section style={{ ...card, padding: 0, overflow: 'hidden' }}>
          <div style={{ padding: '1rem 1rem .8rem', display: 'flex', justifyContent: 'space-between', gap: '1rem', alignItems: 'baseline', flexWrap: 'wrap' }}>
            <div><h2 style={{ margin: 0, fontSize: '1.05rem' }}>Settlement ledger</h2><p style={{ color: 'var(--ft-text-tertiary)', fontSize: '.8rem', margin: '.25rem 0 0' }}>Latest {rows.length} records · actions are restricted to held funds and failed payouts</p></div>
            {loading ? <span style={{ color: 'var(--ft-info-text)', fontSize: '.8rem' }}>Loading…</span> : null}
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', minWidth: 1000, borderCollapse: 'collapse', fontSize: '.82rem' }}>
              <thead><tr style={{ color: 'var(--ft-text-secondary)', textAlign: 'left', background: 'var(--ft-table-head-bg)' }}>
                {['Order / seller', 'Order state', 'Funds state', 'Seller amount', 'Bank payout', 'Review deadline', 'Created', 'Actions'].map(label => <th key={label} style={{ padding: '.75rem', fontWeight: 800, whiteSpace: 'nowrap' }}>{label}</th>)}
              </tr></thead>
              <tbody>
                {rows.map((row, index) => {
                  const order = row.order
                  const dispute = order?.dispute
                  const stripeDisputes = row.stripeDisputes ?? []
                  const firstChargeRow = !rows.slice(0, index).some(previous => previous.charge_id === row.charge_id)
                  const hasStripeDisputeAction = firstChargeRow && stripeDisputes.some(stripeDispute =>
                    ((stripeDispute.event_type === 'charge.dispute.closed' && ['won', 'lost', 'warning_closed'].includes(stripeDispute.status))
                      || (stripeDispute.event_type === 'charge.dispute.updated' && stripeDispute.status === 'prevented'))
                    && stripeDispute.resolution?.state !== 'completed',
                  )
                  const due = order?.review_deadline_at ? new Date(order.review_deadline_at).getTime() <= Date.now() : false
                   const sellerDecision = dispute?.closed_at === null && dispute.status === 'reviewing' && dispute.resolved_in_favour_of === 'seller' && Boolean(dispute.resolved_at)
                   const buyerDecision = dispute?.closed_at === null && dispute.status === 'reviewing' && dispute.resolved_in_favour_of === 'buyer' && Boolean(dispute.resolved_at)
                   const hasPriorRefund = Number(row.buyer_refunded_cents) !== 0 || Number(row.gross_refunded_cents) !== 0
                   const lineDeadline = row.order_item?.review_deadline_at ? new Date(row.order_item.review_deadline_at).getTime() <= Date.now() : false
                   const basketSellerDecision = sellerDecision
                   const releaseAvailable = row.state === 'held' || (row.state === 'release_pending' && !row.payout_id)
                   const basketReleaseDecisionValid = row.order_item?.delivery_status === 'disputed'
                     ? basketSellerDecision
                     : lineDeadline || basketSellerDecision
                    const canRelease = !row.appDisputeBlocksRelease && (order?.type === 'product_basket'
                      ? Boolean(row.order_line_id && releaseAvailable && ['delivered', 'completed', 'disputed'].includes(row.order_item?.delivery_status ?? '') && basketReleaseDecisionValid)
                      : row.state === 'held' && order?.status !== 'chargeback_open' && ((order?.status === 'delivered' && due) || (order?.status === 'disputed' && sellerDecision)))
                    const canRefund = !row.appDisputeBlocksRefund && row.state === 'held' && !row.payout_id && !hasPriorRefund
                      && !['refund_pending', 'release_pending', 'refunded', 'cancelled'].includes(order?.status ?? '')
                      && (!['disputed', 'chargeback_open'].includes(order?.status ?? '') || buyerDecision)
                      && (!order?.refund_status || order.refund_status === 'none')
                      && (order?.type !== 'product_basket'
                       || (Boolean(row.order_line_id)
                        && ['paid_held', 'release_pending'].includes(order.status)
                        && (!order.refund_status || order.refund_status === 'none')
                        && Number(row.buyer_refunded_cents) === 0
                        && Number(row.gross_refunded_cents) === 0
                         && !row.hasActiveAppDispute))
                  const alreadyRetriedBefore = rows.slice(0, index).some(previous =>
                    previous.order_id === row.order_id
                    && previous.order_line_id === row.order_line_id
                    && previous.state === 'payout_failed',
                  )
                  return (
                    <tr key={row.id} style={{ borderTop: '1px solid var(--ft-card-border)', verticalAlign: 'top' }}>
                      <td style={{ padding: '.8rem', maxWidth: 240 }}>
                        <div style={{ fontWeight: 800 }}>{order?.title ?? `Order ${row.order_id.slice(0, 8)}`}</div>
                        <div style={{ color: 'var(--ft-text-secondary)', marginTop: '.2rem' }}>{row.seller?.full_name ?? row.seller?.username ?? row.seller_id}</div>
                        <div style={{ color: 'var(--ft-text-tertiary)', fontSize: '.72rem', marginTop: '.15rem' }}>{row.order_line_id ? `Line ${row.order_line_id.slice(0, 8)}` : 'Single item'} · {row.id.slice(0, 8)}</div>
                      </td>
                      <td style={{ padding: '.8rem' }}>
                        <span style={{ color: statusColor(order?.status ?? 'unknown'), fontWeight: 800 }}>{order?.status ?? 'missing'}</span>
                        {dispute ? <div style={{ color: 'var(--ft-text-secondary)', fontSize: '.72rem', marginTop: '.2rem' }}>App dispute · {dispute.order_item_id ? `item ${dispute.order_item_id.slice(0, 8)}` : 'entire order'} · {dispute.status}</div> : null}
                        {dispute?.resolved_in_favour_of ? <div style={{ color: 'var(--ft-text-secondary)', fontSize: '.72rem', marginTop: '.2rem' }}>Decision: {dispute.resolved_in_favour_of}</div> : null}
                        {firstChargeRow ? stripeDisputes.map(stripeDispute => <div key={stripeDispute.dispute_id} style={{ color: 'var(--ft-text-secondary)', fontSize: '.72rem', lineHeight: 1.5, marginTop: '.45rem', maxWidth: 220 }}>
                          <strong style={{ color: 'var(--ft-danger-text)' }}>Stripe {stripeDispute.status}</strong> · {money(stripeDispute.amount_cents, stripeDispute.currency)}
                          <div style={{ color: 'var(--ft-text-tertiary)' }}>{stripeDispute.dispute_id} · {fmtDate(stripeDispute.event_created_at)}</div>
                          {stripeDispute.resolution ? <div style={{ color: stripeDispute.resolution.state === 'completed' ? 'var(--ft-success-text)' : 'var(--ft-warning-text)' }}>
                            Admin: {stripeDispute.resolution.action.replaceAll('_', ' ')} · {stripeDispute.resolution.state}
                          </div> : null}
                          {stripeDispute.resolution?.last_error ? <div style={{ color: 'var(--ft-danger-text)' }}>Last error: {stripeDispute.resolution.last_error}</div> : null}
                          {stripeDispute.reason ? <div style={{ color: 'var(--ft-text-tertiary)' }}>Reason: {stripeDispute.reason}</div> : null}
                        </div>) : null}
                      </td>
                      <td style={{ padding: '.8rem' }}><span style={{ color: statusColor(row.state), fontWeight: 800 }}>{row.state}</span>{row.reason ? <div style={{ color: 'var(--ft-text-tertiary)', fontSize: '.72rem', maxWidth: 160, marginTop: '.2rem' }}>{row.reason}</div> : null}</td>
                      <td style={{ padding: '.8rem', whiteSpace: 'nowrap' }}>{money(row.amount_cents, row.currency)}<div style={{ color: 'var(--ft-text-tertiary)', fontSize: '.72rem' }}>refunded {money(row.buyer_refunded_cents, row.currency)}</div></td>
                      <td style={{ padding: '.8rem', maxWidth: 150, overflowWrap: 'anywhere' }}>{row.payout_id ?? 'Not sent'}{row.payout_id ? <div style={{ color: 'var(--ft-text-tertiary)', fontSize: '.72rem' }}>{row.payout_id}</div> : null}</td>
                      <td style={{ padding: '.8rem', whiteSpace: 'nowrap' }}>{fmtDate(order?.review_deadline_at)}</td>
                      <td style={{ padding: '.8rem', whiteSpace: 'nowrap' }}>{fmtDate(row.created_at)}</td>
                      <td style={{ padding: '.65rem', minWidth: 220 }}>
                        <div style={{ display: 'flex', gap: '.35rem', flexWrap: 'wrap' }}>
                          {canRelease ? <button type="button" disabled={Boolean(busy)} onClick={() => release(row)} style={actionStyle('#115e59')}>{busy === `release:${row.id}` ? 'Working…' : order?.type === 'product_basket' ? 'Release item payout' : 'Release'}</button> : null}
                           {canRefund ? <button type="button" disabled={Boolean(busy)} onClick={() => refund(row)} style={actionStyle('#7f1d1d')}>{busy === `refund:${row.id}` ? 'Working…' : order?.type === 'product_basket' ? 'Refund full item' : 'Refund full amount'}</button> : null}
                          {dispute && !dispute.resolved_at ? <button type="button" disabled={Boolean(busy)} onClick={() => void decideDispute(row)} style={actionStyle('#713f12')}>{busy === `decision:${dispute.id}` ? 'Working…' : 'Record decision'}</button> : null}
                          {firstChargeRow ? stripeDisputes.map(stripeDispute => {
                            const action = ['won', 'warning_closed', 'prevented'].includes(stripeDispute.status)
                              ? 'restore_seller'
                              : stripeDispute.status === 'lost' ? 'confirm_chargeback' : null
                            const complete = stripeDispute.resolution?.state === 'completed'
                            const actionableEvent = (stripeDispute.event_type === 'charge.dispute.closed'
                              && ['won', 'lost', 'warning_closed'].includes(stripeDispute.status))
                              || (stripeDispute.event_type === 'charge.dispute.updated' && stripeDispute.status === 'prevented')
                            if (!actionableEvent || !action || complete) return null
                            const processing = stripeDispute.resolution?.state === 'processing'
                            const updatedAt = stripeDispute.resolution?.updated_at ? Date.parse(stripeDispute.resolution.updated_at) : Number.NaN
                            const staleProcessing = processing && (!Number.isFinite(updatedAt) || Date.now() - updatedAt > 5 * 60 * 1000)
                            return <button key={`${stripeDispute.dispute_id}:${action}`} type="button" disabled={Boolean(busy) || (processing && !staleProcessing)} onClick={() => reconcileStripeDispute(row, stripeDispute, action)} style={actionStyle(action === 'restore_seller' ? '#115e59' : '#7f1d1d')}>
                              {busy === `${action}:${stripeDispute.dispute_id}` ? 'Working…' : staleProcessing ? 'Retry reconciliation' : action === 'restore_seller' ? 'Restore seller' : 'Confirm chargeback'}
                            </button>
                          }) : null}
                          {row.state === 'payout_failed' && !alreadyRetriedBefore ? <button type="button" disabled={Boolean(busy)} onClick={() => retry(row)} style={actionStyle('#1e3a8a')}>{busy === `retry:${row.id}` ? 'Working…' : order?.type === 'product_basket' ? 'Retry item payout' : 'Retry payout'}</button> : null}
                          {!canRelease && !canRefund && row.state !== 'payout_failed' && !hasStripeDisputeAction ? <span style={{ color: 'var(--ft-text-tertiary)', fontSize: '.74rem' }}>No action</span> : null}
                        </div>
                      </td>
                    </tr>
                  )
                })}
                {!rows.length ? <tr><td colSpan={8} style={{ padding: '1.2rem', color: 'var(--ft-text-tertiary)', textAlign: 'center' }}>{loading ? 'Loading settlement rows…' : 'No settlement rows found.'}</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section>
        <p style={{ color: 'var(--ft-text-faint)', fontSize: '.75rem', lineHeight: 1.5, margin: '.8rem .2rem' }}>Connected-account balances are Stripe-reported available/pending amounts. No account settings are changed here. Actions are recorded with an operator and reason; Stripe-environment, seller allowlist, order-cap, and feature-flag gates remain mandatory.</p>
      </div>
    </main>
  )
}

function ExternalRefundReviewCard({
  refund,
  busy,
  onSubmit,
}: {
  refund: ExternalRefundCase
  busy: boolean
  onSubmit: (payload: {
    externalRefundAction: 'recover_seller' | 'absorb_platform_loss'
    reason: string
    allocations: Array<{ ledger_id: string; amount_cents: number }>
  }) => void
}) {
  const savedPlan = refund.resolution?.allocation_plan ?? []
  const [action, setAction] = useState<'recover_seller' | 'absorb_platform_loss'>(refund.resolution?.action ?? 'recover_seller')
  const [reason, setReason] = useState(refund.resolution?.reason ?? '')
  const [amounts, setAmounts] = useState<Record<string, string>>(() => Object.fromEntries(
    savedPlan.map(line => [line.ledger_id, String(line.amount_cents)]),
  ))
  const allocation = refund.ledgerLines
    .map(line => ({ ledger_id: line.id, amount_cents: Number(amounts[line.id] ?? 0) }))
    .filter(line => Number.isSafeInteger(line.amount_cents) && line.amount_cents > 0)
  const allocatedTotal = allocation.reduce((sum, line) => sum + line.amount_cents, 0)
  const processing = refund.resolution?.state === 'processing'
  const updatedAt = refund.resolution?.updated_at ? Date.parse(refund.resolution.updated_at) : Number.NaN
  const staleProcessing = processing && (!Number.isFinite(updatedAt) || Date.now() - updatedAt > 5 * 60 * 1000)
  const completed = refund.resolution?.state === 'completed'
  const canRetry = !completed && (!processing || staleProcessing)
  const lineById = new Map(refund.ledgerLines.map(line => [line.id, line]))
  const resultTotal = (refund.resolution?.result ?? []).reduce((sum, line) => sum + Number(line.amount_cents), 0)

  const submit = () => {
    if (reason.trim().length < 1 || reason.trim().length > 1000) return
    if (allocatedTotal !== Number(refund.amount_cents)) return
    onSubmit({ externalRefundAction: action, reason: reason.trim(), allocations: allocation })
  }

  return (
    <article style={{ border: '1px solid var(--ft-danger-border)', borderRadius: 14, padding: '.9rem', background: 'var(--ft-inset-bg)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '.75rem', flexWrap: 'wrap', alignItems: 'start' }}>
        <div>
          <div style={{ fontWeight: 850 }}>{refund.order?.title ?? `Order ${refund.order_id.slice(0, 8)}`} · {money(refund.amount_cents, refund.currency)}</div>
          <div style={{ color: 'var(--ft-text-secondary)', fontSize: '.74rem', marginTop: '.2rem' }}>
            {refund.resolution?.state ?? 'pending'} · order {refund.order?.status ?? 'unknown'} · Stripe refund {refund.refund_id}
          </div>
          <div style={{ color: 'var(--ft-text-tertiary)', fontSize: '.72rem', marginTop: '.15rem' }}>
            Charge {refund.charge_id} · {refund.observation_source === 'stripe_webhook'
              ? `Stripe event ${refund.raw_event_id ?? 'not recorded'}`
              : 'release preflight'} · Stripe created {fmtDate(refund.created_at)} · observed {fmtDate(refund.observed_at)}
          </div>
        </div>
        <span style={{ color: refund.resolution?.state === 'completed' ? 'var(--ft-success-text)' : 'var(--ft-danger-text)', fontWeight: 800, fontSize: '.75rem' }}>
          {refund.resolution?.state ?? 'unallocated'}
        </span>
      </div>

      {refund.resolution?.last_error ? <p style={{ color: 'var(--ft-danger-text)', fontSize: '.78rem', margin: '.5rem 0 0' }}>Last error: {refund.resolution.last_error}</p> : null}
      {refund.resolution?.alert_sent_at ? <div style={{ color: 'var(--ft-text-tertiary)', fontSize: '.7rem', marginTop: '.25rem' }}>Admin alert sent {fmtDate(refund.resolution.alert_sent_at)}</div> : null}

      {completed ? (
        <div style={{ display: 'grid', gap: '.4rem', marginTop: '.75rem' }}>
          <div style={{ color: 'var(--ft-success-text)', fontSize: '.78rem', fontWeight: 800 }}>
            Recorded {money(resultTotal, refund.currency)} across {refund.resolution?.result.length ?? 0} line(s).
          </div>
          {(refund.resolution?.result ?? []).map(result => {
            const line = lineById.get(result.ledger_id)
            return <div key={result.ledger_id} style={{ color: 'var(--ft-text-secondary)', fontSize: '.75rem' }}>
              {line?.order_line_id ? `Line ${line.order_line_id.slice(0, 8)}` : `Settlement ${result.ledger_id.slice(0, 8)}`}: seller recovery {money(result.actual_seller_reversal_cents, refund.currency)} · shortfall {money(result.seller_reversal_shortfall_cents, refund.currency)} · platform loss {money(result.platform_loss_cents, refund.currency)}
            </div>
          })}
        </div>
      ) : (
        <>
          <div style={{ display: 'grid', gap: '.5rem', marginTop: '.8rem' }}>
            {refund.ledgerLines.map(line => {
              const lineLabel = line.order_line_id ? `Order line ${line.order_line_id.slice(0, 8)}` : 'Single settlement line'
              const eligible = ['held', 'release_pending', 'released', 'payout_failed'].includes(line.state)
                && line.remaining_buyer_cents > 0
              return (
                <label key={line.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(120px, 180px)', gap: '.5rem', alignItems: 'center', border: '1px solid var(--ft-control-border)', borderRadius: 11, padding: '.65rem' }}>
                  <span>
                    <strong style={{ display: 'block', fontSize: '.8rem' }}>{lineLabel} · {line.state}</strong>
                    <span style={{ color: 'var(--ft-text-secondary)', fontSize: '.71rem' }}>
                      Remaining buyer amount {money(line.remaining_buyer_cents, refund.currency)} · seller balance {money(Math.max(0, line.original_amount_cents - line.seller_reversed_cents), refund.currency)}
                      {line.transfer_id ? ` · transfer ${line.transfer_id}` : ' · no seller transfer'}
                    </span>
                  </span>
                  <span>
                    <span style={{ display: 'block', fontSize: '.68rem', color: 'var(--ft-text-secondary)', marginBottom: '.2rem' }}>Refund allocation (cents)</span>
                    <input
                      aria-label={`${lineLabel} refund allocation in cents`}
                      type="number" inputMode="numeric" min="0" max={line.remaining_buyer_cents} step="1"
                      disabled={completed || busy || !canRetry || !eligible}
                      value={amounts[line.id] ?? ''}
                      onChange={event => setAmounts(previous => ({ ...previous, [line.id]: event.target.value }))}
                      style={{ width: '100%', boxSizing: 'border-box', minHeight: 40, border: '1px solid var(--ft-control-border)', borderRadius: 8, background: 'var(--ft-control-bg)', color: 'var(--ft-text)', padding: '.4rem .55rem' }}
                    />
                  </span>
                </label>
              )
            })}
          </div>
          <div style={{ display: 'flex', gap: '.55rem', flexWrap: 'wrap', alignItems: 'center', marginTop: '.65rem', color: allocatedTotal === refund.amount_cents ? 'var(--ft-success-text)' : 'var(--ft-warning-text)', fontSize: '.76rem', fontWeight: 800 }}>
            Allocated {money(allocatedTotal, refund.currency)} of {money(refund.amount_cents, refund.currency)}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 240px) minmax(0, 1fr)', gap: '.55rem', marginTop: '.7rem' }}>
            <select
              aria-label="External refund treatment"
              value={action}
              disabled={busy || !canRetry}
              onChange={event => setAction(event.target.value as 'recover_seller' | 'absorb_platform_loss')}
              style={{ minHeight: 42, border: '1px solid var(--ft-control-border)', borderRadius: 9, background: 'var(--ft-control-bg)', color: 'var(--ft-text)', padding: '.45rem' }}
            >
              <option value="recover_seller">Recover from seller balance</option>
              <option value="absorb_platform_loss">Record as FreeTrust loss</option>
            </select>
            <input
              aria-label="Required allocation reason"
              value={reason}
              disabled={busy || !canRetry}
              onChange={event => setReason(event.target.value)}
              placeholder="Type the reason for this allocation"
              maxLength={1000}
              style={{ minHeight: 42, minWidth: 0, border: '1px solid var(--ft-control-border)', borderRadius: 9, background: 'var(--ft-control-bg)', color: 'var(--ft-text)', padding: '.45rem .6rem' }}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '.6rem', flexWrap: 'wrap', alignItems: 'center', marginTop: '.65rem' }}>
            <span style={{ color: 'var(--ft-text-tertiary)', fontSize: '.7rem', lineHeight: 1.5 }}>
              {refund.resolution?.state === 'failed' ? 'Retry must reuse the exact original action, amounts, and reason.' : 'The action is admin-only and recorded with your typed reason.'}
            </span>
            {processing && !staleProcessing
              ? <span style={{ color: 'var(--ft-warning-text)', fontSize: '.75rem' }}>Processing claim is still active; refresh after five minutes if it stalls.</span>
              : <button type="button" disabled={busy || !canRetry || allocatedTotal !== refund.amount_cents || !reason.trim()} onClick={submit} style={actionStyle(action === 'recover_seller' ? '#1e3a8a' : '#7f1d1d')}>
                {busy ? 'Working…' : refund.resolution?.state === 'failed' ? 'Retry saved allocation' : 'Confirm allocation'}
              </button>}
          </div>
        </>
      )}
    </article>
  )
}

function actionStyle(background: string): React.CSSProperties {
  return { border: '1px solid rgba(255,255,255,.12)', borderRadius: 9, background, color: '#f8fafc', fontSize: '.74rem', fontWeight: 800, padding: '.45rem .6rem', cursor: 'pointer', minHeight: 36 }
}
