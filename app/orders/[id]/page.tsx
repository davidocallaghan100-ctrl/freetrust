'use client'
import React, { useState, useEffect, useCallback } from 'react'
import Link from 'next/link'
import dynamic from 'next/dynamic'
import { createClient } from '@/lib/supabase/client'
import { useRouter, useParams } from 'next/navigation'
import { useSellerTracking, useBuyerTracking } from '@/hooks/useDeliveryTracking'

// Leaflet map — SSR disabled (window not available server-side)
const DeliveryMap = dynamic(() => import('@/components/delivery/DeliveryMap'), { ssr: false })
// Activity feed — client-only (uses Supabase Realtime)
const OrderActivityFeed = dynamic(() => import('@/components/orders/OrderActivityFeed'), { ssr: false })

interface StatusHistoryEntry {
  status: string
  timestamp: string
  actor_id: string
}

interface Order {
  id: string
  type?: string
  item_type: string
  item_title: string
  amount_pence: number | null
  platform_fee_pence: number | null
  seller_payout_pence: number | null
  status: string
  buyer_id: string
  seller_id: string | null
  notes?: string | null
  custom_order_accepted_at?: string | null
  custom_order_terms_snapshot?: Record<string, unknown> | null
  fulfilment_type?: 'service' | 'shipped' | null
  delivered_at?: string | null
  review_deadline_at?: string | null
  review_extended?: boolean
  released_at?: string | null
  currency?: string | null
  is_seller_basket_view?: boolean
  buyer_fee_pence?: number
  seller_fee_pence?: number
  item_subtotal_pence?: number | null
  items?: BasketOrderItem[]
  buyer_name?: string
  seller_name?: string
  created_at: string
  updated_at: string
  escrow_released_at?: string
  delivery_notes?: string
  dispute_reason?: string
  status_history?: StatusHistoryEntry[]
  expected_delivery_at?: string
  delivery_lat?: number
  delivery_lng?: number
  delivery_address?: string
}

interface BasketOrderItem {
  id: string
  listing_id: string | null
  seller_id: string | null
  title: string
  quantity: number
  subtotal_cents: number
  seller_payout_cents: number
  delivery_status: 'pending' | 'paid' | 'processing' | 'shipped' | 'delivered' | 'completed' | 'disputed' | null
  tracking_carrier?: string | null
  tracking_number?: string | null
  tracking_url?: string | null
  delivery_notes?: string | null
  payout_ready: boolean
}

const STATUS_STEPS = [
  { key: 'awaiting_payment', label: 'Payment', icon: '⏳' },
  { key: 'paid_held', label: 'In progress', icon: '🔧' },
  { key: 'delivered',      label: 'Delivered', icon: '📦' },
  { key: 'release_pending', label: 'Payout pending', icon: '🏦' },
  { key: 'released', label: 'Paid out', icon: '✅' },
]

const STATUS_CONFIG: Record<string, { label: string; color: string; bg: string }> = {
  awaiting_payment: { label: 'Awaiting payment', color: 'var(--ft-order-warning)', bg: 'rgba(251,191,36,0.12)' },
  paid_held:      { label: 'Seller balance funded', color: 'var(--ft-accent)', bg: 'rgba(56,189,248,0.12)' },
  release_pending: { label: 'Bank payout processing', color: 'var(--ft-order-purple)', bg: 'rgba(167,139,250,0.12)' },
  released:       { label: 'Paid to seller', color: 'var(--ft-order-success)', bg: 'rgba(52,211,153,0.12)' },
  payout_failed:  { label: 'Payout needs review', color: '#fb7185', bg: 'rgba(248,113,113,0.12)' },
  payment_failed: { label: 'Payment needs attention', color: '#fb7185', bg: 'rgba(248,113,113,0.12)' },
  refund_pending: { label: 'Refund processing', color: 'var(--ft-order-purple)', bg: 'rgba(167,139,250,0.12)' },
  chargeback_open: { label: 'Payment dispute open', color: '#fb7185', bg: 'rgba(248,113,113,0.12)' },
  paid:           { label: 'Paid', color: 'var(--ft-accent)', bg: 'rgba(56,189,248,0.12)' },
  pending_escrow: { label: 'Pending', color: 'var(--ft-order-warning)', bg: 'rgba(251,191,36,0.12)' },
  in_progress:    { label: 'In Progress', color: 'var(--ft-accent)', bg: 'rgba(56,189,248,0.12)' },
  delivered:      { label: 'Delivered', color: 'var(--ft-order-indigo)', bg: 'rgba(167,139,250,0.12)' },
  completed:      { label: 'Completed', color: 'var(--ft-order-success)', bg: 'rgba(52,211,153,0.12)' },
  disputed:       { label: 'Disputed', color: 'var(--ft-danger)', bg: 'rgba(248,113,113,0.12)' },
  refunded:       { label: 'Refunded', color: 'var(--ft-text-secondary)', bg: 'rgba(148,163,184,0.12)' },
}

function moneyFormat(cents: number | null | undefined, currency = 'EUR') {
  if (cents == null || !Number.isFinite(Number(cents))) return '—'
  try {
    return new Intl.NumberFormat('en-IE', { style: 'currency', currency: currency || 'EUR' }).format(Number(cents) / 100)
  } catch {
    return `€${(Number(cents) / 100).toFixed(2)}`
  }
}

function formatDate(str: string) {
  return new Date(str).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

// Compact timestamp for timeline steps: "19 Apr · 09:31"
function formatStepTime(str: string) {
  const d = new Date(str)
  const day = d.getDate()
  const month = d.toLocaleDateString('en-GB', { month: 'short' })
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return `${day} ${month} · ${time}`
}

// ─── Seller Tracking Panel ───────────────────────────────────────────────────
function SellerTrackingPanel({ order, onDeliveryStarted }: { order: Order; onDeliveryStarted: (sessionId: string) => void }) {
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const { isTracking, error: trackingError, startTracking, stopTracking } = useSellerTracking(order.id, sessionId)

  const handleStart = useCallback(async () => {
    setStarting(true)
    setError(null)
    try {
      // Get seller's current location to use as starting point
      const geo = await new Promise<GeolocationPosition>((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10000 })
      )

      const res = await fetch('/api/delivery-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          order_id: order.id,
          buyer_lat: order.delivery_lat ?? null,
          buyer_lng: order.delivery_lng ?? null,
          buyer_address: order.delivery_address ?? null,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to start session')

      setSessionId(data.session.id)
      onDeliveryStarted(data.session.id)
      startTracking()
      void geo // used above
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start tracking')
    } finally {
      setStarting(false)
    }
  }, [order, startTracking, onDeliveryStarted])

  const handleStop = useCallback(async () => {
    if (!sessionId) return
    stopTracking()
    await fetch('/api/delivery-sessions', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, status: 'completed' }),
    })
    setSessionId(null)
  }, [sessionId, stopTracking])

  if (isTracking) {
    return (
      <div style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)', borderRadius: 12, padding: '1rem 1.25rem' }}>
        {/* iOS wake lock warning */}
        <div style={{ background: 'rgba(245,158,11,0.15)', border: '1px solid rgba(245,158,11,0.3)', borderRadius: 10, padding: '10px 14px', fontSize: 13, color: '#fbbf24', marginBottom: 12 }}>
          📱 Keep this screen open while delivering — closing the app will pause location sharing
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.75rem' }}>
          <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: '#10b981', animation: 'pulse-dot 1.5s ease-in-out infinite' }} />
          <span style={{ fontWeight: 700, color: '#10b981', fontSize: '0.9rem' }}>📡 Location sharing active</span>
        </div>
        <button
          onClick={handleStop}
          style={{ padding: '0.6rem 1.25rem', background: 'rgba(248,113,113,0.15)', color: 'var(--ft-danger)', border: '1px solid rgba(248,113,113,0.3)', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontSize: '0.875rem' }}
        >
          ⏹ Stop Sharing Location
        </button>
        <style>{`@keyframes pulse-dot { 0%,100%{opacity:1} 50%{opacity:0.3} }`}</style>
      </div>
    )
  }

  return (
    <div style={{ background: 'var(--ft-surface)', borderRadius: 12, padding: '1rem 1.25rem', border: '1px solid rgba(16,185,129,0.15)' }}>
      <div style={{ fontSize: '0.875rem', color: 'var(--ft-text-secondary)', marginBottom: '0.75rem' }}>
        Making a physical delivery? Share your live location so the buyer can track you on a map.
      </div>
      {error && <div style={{ color: 'var(--ft-danger)', fontSize: '0.8rem', marginBottom: '0.5rem' }}>⚠ {error}</div>}
      {trackingError && <div style={{ color: 'var(--ft-danger)', fontSize: '0.8rem', marginBottom: '0.5rem' }}>⚠ {trackingError}</div>}
      <button
        onClick={handleStart}
        disabled={starting}
        style={{
          padding: '0.75rem 1.5rem', background: starting ? 'rgba(16,185,129,0.3)' : '#10b981',
          color: 'var(--ft-bg)', border: 'none', borderRadius: 8, fontWeight: 700,
          cursor: starting ? 'not-allowed' : 'pointer', fontSize: '0.9rem',
          display: 'flex', alignItems: 'center', gap: '0.5rem',
        }}
      >
        🚚 {starting ? 'Starting…' : 'Start Delivery Tracking'}
      </button>
    </div>
  )
}

// ─── Buyer Tracking Panel ────────────────────────────────────────────────────
function BuyerTrackingPanel({ orderId }: { orderId: string }) {
  const { sellerPosition, session, loading } = useBuyerTracking(orderId)

  if (loading) return null
  if (!session) return null

  // If we don't have a seller position yet, show waiting state
  if (!sellerPosition) {
    return (
      <div style={{ background: 'var(--ft-surface)', borderRadius: 14, padding: '1.25rem', border: '1px solid rgba(16,185,129,0.2)' }}>
        <h3 style={{ margin: '0 0 0.75rem', fontSize: '0.95rem', color: 'var(--ft-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Live Delivery Tracking</h3>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', color: 'var(--ft-text-tertiary)', fontSize: '0.875rem' }}>
          <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: '#10b981', animation: 'pulse-dot 1.5s ease-in-out infinite' }} />
          Waiting for seller&apos;s location…
        </div>
        <style>{`@keyframes pulse-dot { 0%,100%{opacity:1} 50%{opacity:0.3} }`}</style>
      </div>
    )
  }

  const hasDestination = session.buyer_lat != null && session.buyer_lng != null

  return (
    <div style={{ background: 'var(--ft-surface)', borderRadius: 14, padding: '1.25rem', border: '1px solid rgba(16,185,129,0.2)' }}>
      <h3 style={{ margin: '0 0 1rem', fontSize: '0.95rem', color: 'var(--ft-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        🗺️ Live Delivery Tracking
      </h3>
      {hasDestination ? (
        <DeliveryMap
          sellerLat={sellerPosition.lat}
          sellerLng={sellerPosition.lng}
          buyerLat={session.buyer_lat!}
          buyerLng={session.buyer_lng!}
        />
      ) : (
        // No buyer address stored — show seller position only with a simple indicator
        <div style={{ padding: '1rem', background: 'rgba(16,185,129,0.06)', borderRadius: 10, fontSize: '0.875rem', color: '#34d399' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.4rem' }}>
            <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: '#10b981', animation: 'pulse-dot 1.5s ease-in-out infinite' }} />
            <strong>Seller is on the way</strong>
          </div>
          <div style={{ color: 'var(--ft-text-tertiary)', fontSize: '0.8rem' }}>
            Last updated: {new Date(sellerPosition.timestamp).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}
          </div>
        </div>
      )}
      <style>{`@keyframes pulse-dot { 0%,100%{opacity:1} 50%{opacity:0.3} }`}</style>
    </div>
  )
}

// ─── Main Page ───────────────────────────────────────────────────────────────
export default function OrderDetailPage() {
  const router = useRouter()
  const params = useParams()
  const orderId = params.id as string

  const [order, setOrder] = useState<Order | null>(null)
  const [userId, setUserId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [actionLoading, setActionLoading] = useState(false)
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null)
  const [deliveryNotes, setDeliveryNotes] = useState('')
  const [disputeReason, setDisputeReason] = useState('')
  const [showDispute, setShowDispute] = useState(false)
  const [activeDeliverySessionId, setActiveDeliverySessionId] = useState<string | null>(null)
  const [customTermsAccepted, setCustomTermsAccepted] = useState(false)
  const [customAccepting, setCustomAccepting] = useState(false)

  useEffect(() => {
    const supabase = createClient()
    supabase.auth.getUser().then(({ data: { user } }) => {
      if (!user) { router.push('/login'); return }
      setUserId(user.id)
      fetchOrder()
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])

  async function fetchOrder() {
    try {
      const res = await fetch(`/api/orders/${orderId}`)
      if (res.ok) {
        const data = await res.json()
        setOrder(data.order)
      } else {
        router.push('/orders')
      }
    } catch (e) {
      console.error(e)
    } finally {
      setLoading(false)
    }
  }

  async function doAction(action: string, extra?: Record<string, string>) {
    if (action === 'release_payment') {
      const total = order ? moneyFormat(order.amount_pence, order.currency ?? 'EUR') : 'this order payment'
      const heldFlow = Boolean(order?.fulfilment_type)
      const confirmed = window.confirm(heldFlow
        ? `Accept delivery for ${total}? This initiates the seller's bank payout and cannot be undone.`
        : `Confirm delivery for ${total} and release payment to the seller? This captures the payment and initiates the seller payout; it cannot be undone.`)
      if (!confirmed) return
    }
    setActionLoading(true)
    try {
      const itemId = extra?.order_item_id
      const itemAction = action === 'mark_item_delivered' || action === 'confirm_item_received'
      if (itemAction && !itemId) throw new Error('Order item reference is missing')
      const endpoint = itemAction && itemId ? `/api/order-items/${itemId}` : `/api/orders/${orderId}`
      const itemRequest = action === 'mark_item_delivered'
        ? { action: 'update_fulfillment', delivery_status: 'delivered' }
        : action === 'confirm_item_received'
          ? { action: 'confirm_received' }
          : null
      const res = await fetch(endpoint, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(itemRequest ?? { action, ...extra }),
      })
      const data = await res.json()
      if (res.ok) {
        showToast(
          action === 'mark_delivered' ? 'Order marked as delivered!' :
          action === 'mark_item_delivered' ? 'Item marked as delivered.' :
          action === 'confirm_item_received' ? 'Receipt confirmed for this item.' :
          action === 'release_payment' && data.status === 'release_pending' ? 'Delivery accepted. The seller’s bank payout is processing.' :
          action === 'release_payment' ? 'Payment released successfully.' :
          action === 'extend_review' ? 'Review period extended by 3 days.' :
          action === 'raise_dispute' ? 'Dispute raised. Our team will review.' : 'Updated!',
          'success'
        )
        await fetchOrder()
        setShowDispute(false)
        setDeliveryNotes('')
        setDisputeReason('')
      } else {
        showToast(data.error || 'Action failed', 'error')
      }
    } catch {
      showToast('Something went wrong', 'error')
    } finally {
      setActionLoading(false)
    }
  }

  async function acceptCustomOrderAndPay() {
    if (!order || order.type !== 'custom' || !customTermsAccepted || customAccepting) return
    setCustomAccepting(true)
    try {
      const res = await fetch(`/api/orders/${orderId}/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accept_terms: true }),
      })
      const data = await res.json().catch(() => ({})) as { error?: string; checkout_url?: string }
      if (!res.ok || !data.checkout_url) {
        showToast(data.error || 'Could not start secure checkout', 'error')
        return
      }
      window.location.assign(data.checkout_url)
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not start secure checkout', 'error')
    } finally {
      setCustomAccepting(false)
    }
  }

  function showToast(msg: string, type: 'success' | 'error') {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 4000)
  }

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--ft-bg)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ft-text-tertiary)' }}>
        <div style={{ textAlign: 'center' }}>
          <div style={{ fontSize: '2.5rem', marginBottom: '1rem' }}>⏳</div>
          Loading order...
        </div>
      </div>
    )
  }

  if (!order) return null

  const status = STATUS_CONFIG[order.status] || STATUS_CONFIG.pending_escrow
  const isBuyer = userId === order.buyer_id
  const isSeller = userId === order.seller_id
  const normalizedStepStatus = order.status === 'pending_escrow' ? 'awaiting_payment'
    : ['paid', 'in_progress'].includes(order.status) ? 'paid_held'
      : order.status === 'completed' ? 'released' : order.status
  const currentStepIdx = STATUS_STEPS.findIndex(s => s.key === normalizedStepStatus)
  const isHeldOrder = Boolean(order.fulfilment_type)
  const isDisputed = order.status === 'disputed' || order.status === 'chargeback_open'
  const isRefunded = order.status === 'refunded'

  // Physical delivery tracking is shown for in_progress orders
  const isPhysical = order.item_type === 'physical' || order.item_type === 'product'
  const showDeliveryTracking = isPhysical && order.status === 'in_progress'

  return (
    <div className="order-detail-page" style={{ minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', padding: '2rem 1rem', paddingTop: '5rem' }}>
      <style>{`
        .order-detail-page{--ft-order-success:#34d399;--ft-order-warning:#fbbf24;--ft-order-purple:#a78bfa;--ft-order-indigo:#818cf8;--ft-order-success-bg:#10b981}
        [data-theme="light"] .order-detail-page{--ft-order-success:#15803d;--ft-order-warning:#a16207;--ft-order-purple:#6d28d9;--ft-order-indigo:#4338ca;--ft-order-success-bg:#15803d}
        @media (max-width: 768px) {
          .order-grid { grid-template-columns: 1fr !important; }
          .order-actions { flex-direction: column !important; }
        }
      `}</style>

      {/* Toast */}
      {toast && (
        <div style={{
          position: 'fixed', top: '5rem', right: '1rem', zIndex: 9999,
          background: toast.type === 'success' ? '#0f2d1a' : '#2d0f0f',
          border: `1px solid ${toast.type === 'success' ? '#34d399' : 'var(--ft-danger)'}`,
          color: toast.type === 'success' ? '#34d399' : 'var(--ft-danger)',
          padding: '0.875rem 1.25rem', borderRadius: 10, fontWeight: 600, fontSize: '0.9rem',
          maxWidth: 340, boxShadow: '0 8px 32px rgba(0,0,0,0.4)',
        }}>
          {toast.msg}
        </div>
      )}

        <div style={{ maxWidth: 860, margin: '0 auto' }}>
        {/* Back nav */}
        <Link href="/orders" style={{ color: 'var(--ft-text-tertiary)', textDecoration: 'none', fontSize: '0.875rem', display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '1.5rem' }}>
          ← Back to Orders
        </Link>

        {/* ── Role Context Banner ── */}
        {isBuyer && !isSeller && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10,
            background: 'rgba(59,130,246,0.08)', border: '1px solid rgba(59,130,246,0.2)',
            borderRadius: 10, padding: '10px 14px', marginBottom: 16, fontSize: 13,
          }}>
            <span style={{ fontSize: 18 }}>🛒</span>
            <div>
              <span style={{ fontWeight: 700, color: 'var(--ft-accent)' }}>You&apos;re the buyer</span>
              {order.seller_name && (
                <span style={{ color: 'var(--ft-text-tertiary)', marginLeft: 8 }}>Purchased from {order.seller_name}</span>
              )}
            </div>
          </div>
        )}
        {isSeller && !isBuyer && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10,
            background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.2)',
            borderRadius: 10, padding: '10px 14px', marginBottom: 16, fontSize: 13,
          }}>
            <span style={{ fontSize: 18 }}>🏪</span>
            <div>
              <span style={{ fontWeight: 700, color: 'var(--ft-order-success)' }}>You&apos;re the seller</span>
              {order.buyer_name && (
                <span style={{ color: 'var(--ft-text-tertiary)', marginLeft: 8 }}>Sold to {order.buyer_name}</span>
              )}
            </div>
          </div>
        )}
        {isBuyer && isSeller && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10,
            background: 'rgba(168,85,247,0.08)', border: '1px solid rgba(168,85,247,0.2)',
            borderRadius: 10, padding: '10px 14px', marginBottom: 16, fontSize: 13,
          }}>
            <span style={{ fontSize: 18 }}>🔄</span>
            <div>
              <span style={{ fontWeight: 700, color: 'var(--ft-order-purple)' }}>You&apos;re both buyer &amp; seller</span>
              <span style={{ color: 'var(--ft-text-tertiary)', marginLeft: 8 }}>This is a self-transaction (e.g. a test order)</span>
            </div>
          </div>
        )}

        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.4rem' }}>
              <span style={{ fontSize: '1.5rem' }}>{order.type === 'product_basket' ? '🧺' : order.item_type === 'service' ? '🛠' : '📦'}</span>
              <h1 style={{ fontSize: '1.5rem', fontWeight: 800, margin: 0, color: 'var(--ft-text)' }}>{order.item_title}</h1>
            </div>
            <div style={{ fontSize: '0.8rem', color: 'var(--ft-text-tertiary)' }}>Order #{order.id.slice(0, 8).toUpperCase()}</div>
          </div>
          <span style={{
            fontSize: '0.85rem', fontWeight: 700, padding: '0.4rem 1rem',
            borderRadius: 20, color: status.color, background: status.bg,
          }}>
            {status.label}
          </span>
        </div>

        <div className="order-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 320px', gap: '1.5rem' }}>
          {/* Main column */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
            {/* Timeline */}
            {!isDisputed && !isRefunded && order.type !== 'product_basket' && (
              <div style={{ background: 'var(--ft-surface)', borderRadius: 14, padding: '1.5rem', border: '1px solid rgba(148,163,184,0.1)' }}>
                <h3 style={{ margin: '0 0 1.25rem', fontSize: '0.95rem', color: 'var(--ft-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Order Progress</h3>
                <div style={{ display: 'flex', gap: 0 }}>
                  {STATUS_STEPS.map((step, idx) => {
                    const done = idx < currentStepIdx
                    const current = idx === currentStepIdx
                    // The first step uses created_at; later steps use status history.
                    const historyEntry = step.key === 'awaiting_payment'
                      ? null
                      : (order.status_history || []).find(h => h.status === step.key || (step.key === 'paid_held' && ['paid', 'in_progress'].includes(h.status)))
                    const stepTimestamp = step.key === 'awaiting_payment'
                      ? (done || current ? order.created_at : null)
                      : (done || current ? historyEntry?.timestamp || null : null)
                    return (
                      <div key={step.key} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', position: 'relative' }}>
                        {idx < STATUS_STEPS.length - 1 && (
                          <div style={{ position: 'absolute', top: 18, left: '50%', width: '100%', height: 2, background: done ? 'var(--ft-order-success)' : 'rgba(148,163,184,0.15)' }} />
                        )}
                        <div style={{
                          width: 36, height: 36, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                          background: done ? '#34d399' : current ? 'var(--ft-accent)' : 'var(--ft-bg)',
                          border: `2px solid ${done ? '#34d399' : current ? 'var(--ft-accent)' : 'rgba(148,163,184,0.2)'}`,
                          fontSize: '1rem', zIndex: 1, position: 'relative',
                        }}>
                          {done ? '✓' : step.icon}
                        </div>
                          <div style={{ fontSize: '0.7rem', color: current ? 'var(--ft-accent)' : done ? 'var(--ft-order-success)' : 'var(--ft-text-tertiary)', marginTop: '0.4rem', textAlign: 'center', fontWeight: current ? 700 : 400 }}>
                          {step.label}
                        </div>
                        {stepTimestamp && (
                          <div style={{ fontSize: '0.6rem', color: 'var(--ft-text-faint)', marginTop: '0.2rem', textAlign: 'center', lineHeight: 1.3 }}>
                            {formatStepTime(stepTimestamp)}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
                {/* Expected delivery date if set */}
                {order.expected_delivery_at && order.status !== 'completed' && order.status !== 'delivered' && (() => {
                  const isOverdue = new Date(order.expected_delivery_at) < new Date()
                  return (
                    <div style={{ marginTop: '1rem', paddingTop: '1rem', borderTop: '1px solid rgba(148,163,184,0.08)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '0.8rem', color: 'var(--ft-text-tertiary)' }}>📅 Expected by:</span>
                        <span style={{ fontSize: '0.8rem', color: isOverdue ? 'var(--ft-danger)' : 'var(--ft-order-warning)', fontWeight: 600 }}>
                          {new Date(order.expected_delivery_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                        </span>
                        {isOverdue && (
                          <span style={{
                            fontSize: '0.7rem', fontWeight: 700, color: 'var(--ft-danger)',
                            background: 'rgba(248,113,113,0.12)', border: '1px solid rgba(248,113,113,0.3)',
                            borderRadius: 6, padding: '2px 8px',
                          }}>
                            ⚠️ Overdue
                          </span>
                        )}
                      </div>
                      {isOverdue && (
                        <div style={{ marginTop: '0.4rem', fontSize: '0.75rem', color: 'var(--ft-text-secondary)' }}>
                          This delivery is past its estimated date. Please contact the seller if you have concerns.
                        </div>
                      )}
                    </div>
                  )
                })()}
              </div>
            )}

            {order.type === 'product_basket' && (order.items?.length ?? 0) > 0 && (
              <section style={{ background: 'var(--ft-surface)', borderRadius: 14, padding: '1.25rem', border: '1px solid rgba(148,163,184,0.1)' }}>
                <h3 style={{ margin: '0 0 0.45rem', fontSize: '0.95rem', color: 'var(--ft-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Basket items</h3>
                <p style={{ margin: '0 0 1rem', color: 'var(--ft-text-tertiary)', fontSize: 12 }}>Basket products are paid out separately to each seller.</p>
                <div style={{ display: 'grid', gap: 11 }}>
                  {order.items!.map(item => {
                    const deliveryStatus = item.delivery_status ?? (order.status === 'paid' ? 'paid' : 'pending')
                    return (
                    <div key={item.id} style={{ border: '1px solid rgba(148,163,184,0.13)', borderRadius: 10, padding: '0.9rem 1rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center' }}>
                        <div style={{ minWidth: 0 }}>
                          <strong>{item.title}</strong>
                          <div style={{ marginTop: 4, color: 'var(--ft-text-tertiary)', fontSize: 12 }}>{item.quantity} item{item.quantity === 1 ? '' : 's'} · {moneyFormat(item.subtotal_cents, order.currency ?? 'EUR')}</div>
                        </div>
                        <span style={{ color: deliveryStatus === 'completed' ? '#34d399' : 'var(--ft-text-secondary)', fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap' }}>{deliveryStatus.replace('_', ' ')}</span>
                      </div>
                      {item.tracking_number && <div style={{ marginTop: 8, color: 'var(--ft-text-tertiary)', fontSize: 12 }}>Tracking{item.tracking_carrier ? ` · ${item.tracking_carrier}` : ''}: {item.tracking_url ? <a href={item.tracking_url} target="_blank" rel="noreferrer" style={{ color: 'var(--ft-accent)' }}>{item.tracking_number}</a> : item.tracking_number}</div>}
                      {item.delivery_notes && <div style={{ marginTop: 8, color: 'var(--ft-text-secondary)', fontSize: 13 }}>{item.delivery_notes}</div>}
                      {item.seller_id === userId && ['paid', 'paid_held', 'release_pending'].includes(order.status) && ['pending', 'paid', 'processing', 'shipped'].includes(deliveryStatus) && item.payout_ready && (
                        <button onClick={() => doAction('mark_item_delivered', { order_item_id: item.id })} disabled={actionLoading} style={{ marginTop: 10, border: 0, borderRadius: 7, padding: '8px 12px', background: '#a78bfa', color: '#1f1532', fontWeight: 700, cursor: 'pointer' }}>📦 Mark item delivered</button>
                      )}
                      {item.seller_id === userId && ['paid', 'paid_held', 'release_pending'].includes(order.status) && ['pending', 'paid', 'processing', 'shipped'].includes(deliveryStatus) && !item.payout_ready && (
                        <p role="status" style={{ margin: '10px 0 0', color: '#fbbf24', fontSize: 12 }}>Seller payout is being reconciled; delivery updates are paused.</p>
                      )}
                      {isBuyer && item.delivery_status === 'delivered' && (
                        <button onClick={() => doAction('confirm_item_received', { order_item_id: item.id })} disabled={actionLoading} style={{ marginTop: 10, border: 0, borderRadius: 7, padding: '8px 12px', background: '#34d399', color: '#052e22', fontWeight: 700, cursor: 'pointer' }}>✅ Confirm item received</button>
                      )}
                      {isBuyer && item.delivery_status === 'completed' && item.listing_id && (
                        <Link href={`/products/${item.listing_id}`} style={{ display: 'inline-flex', marginTop: 10, color: 'var(--ft-accent)', fontSize: 13, fontWeight: 700 }}>★ Review this product</Link>
                      )}
                    </div>
                    )
                  })}
                </div>
              </section>
            )}

            {/* ── BUYER: Live delivery map (shown when active session exists) ── */}
            {isBuyer && showDeliveryTracking && (
              <BuyerTrackingPanel orderId={orderId} />
            )}

            {/* Dispute / Refund banner */}
            {isDisputed && (
              <div style={{ background: 'rgba(248,113,113,0.08)', border: '1px solid rgba(248,113,113,0.25)', borderRadius: 12, padding: '1.25rem' }}>
                <div style={{ fontWeight: 700, color: 'var(--ft-danger)', marginBottom: '0.4rem' }}>{order.status === 'chargeback_open' ? '⚠️ Payment Dispute Open' : '⚠️ Dispute Raised'}</div>
                <div style={{ fontSize: '0.875rem', color: 'var(--ft-text)' }}>{order.dispute_reason}</div>
                <div style={{ fontSize: '0.8rem', color: 'var(--ft-text-secondary)', marginTop: '0.5rem' }}>Our team will review and resolve within 3 business days.</div>
              </div>
            )}

            {isRefunded && (
              <div style={{ background: 'rgba(148,163,184,0.08)', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 12, padding: '1.25rem' }}>
                <div style={{ fontWeight: 700, color: 'var(--ft-text-secondary)' }}>💸 Order Refunded</div>
                <div style={{ fontSize: '0.875rem', color: 'var(--ft-text-secondary)', marginTop: '0.25rem' }}>The payment refund was confirmed by the payment provider.</div>
              </div>
            )}

            {/* Delivery notes (if any) */}
            {order.delivery_notes && (
              <div style={{ background: 'var(--ft-surface)', borderRadius: 12, padding: '1.25rem', border: '1px solid rgba(167,139,250,0.2)' }}>
                <div style={{ fontWeight: 700, color: '#a78bfa', marginBottom: '0.5rem' }}>📦 Delivery Notes</div>
                <div style={{ fontSize: '0.875rem', color: 'var(--ft-text)', lineHeight: 1.6 }}>{order.delivery_notes}</div>
              </div>
            )}

            {/* Trust reward info */}
            {order.type !== 'product_basket' && (order.status === 'in_progress' || order.status === 'delivered' || order.status === 'completed') && isBuyer && (
              <div style={{ background: 'rgba(56,189,248,0.06)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: 12, padding: '1rem 1.25rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                <span style={{ fontSize: '1.4rem' }}>₮</span>
                <div>
                  <div style={{ fontWeight: 700, color: 'var(--ft-accent)', fontSize: '0.9rem' }}>+₮5 Trust Earned</div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--ft-text-secondary)' }}>Awarded for completing this purchase</div>
                </div>
              </div>
            )}

            {/* Order Activity Feed — shared real-time log for buyer and seller */}
            {order.type !== 'product_basket' && <div style={{ background: 'var(--ft-surface)', borderRadius: 14, padding: '1.25rem', border: '1px solid rgba(148,163,184,0.1)' }}>
              <OrderActivityFeed
                orderId={orderId}
                currentUserId={userId ?? undefined}
                buyerId={order.buyer_id}
                sellerId={order.seller_id ?? undefined}
              />
            </div>}

            {/* Actions */}
            {order.type !== 'product_basket' && !isRefunded && !isDisputed && (
              <div style={{ background: 'var(--ft-surface)', borderRadius: 14, padding: '1.5rem', border: '1px solid rgba(148,163,184,0.1)' }}>
                <h3 style={{ margin: '0 0 1rem', fontSize: '0.95rem', color: 'var(--ft-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Actions</h3>

                {order.type === 'custom' && isBuyer && ['pending_escrow', 'awaiting_payment'].includes(order.status) && (
                  <div style={{ marginBottom: '1.25rem', padding: '1rem', borderRadius: 10, border: '1px solid rgba(45,212,191,0.25)', background: 'rgba(45,212,191,0.06)' }}>
                    <div style={{ fontWeight: 700, color: 'var(--ft-text)', marginBottom: 6 }}>Seller proposal</div>
                    <div style={{ color: 'var(--ft-text-secondary)', fontSize: 14, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{order.notes || 'No additional delivery details were provided.'}</div>
                    <div style={{ marginTop: 12, color: 'var(--ft-text-secondary)', fontSize: 13, lineHeight: 1.5 }}>
                      Payment is collected securely by Stripe. The seller’s 8% service fee is applied, and seller payout follows delivery review. A dispute or refund reconciliation can pause payout.
                    </div>
                    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginTop: 14, color: 'var(--ft-text)', fontSize: 14, lineHeight: 1.45, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={customTermsAccepted}
                        onChange={event => setCustomTermsAccepted(event.target.checked)}
                        style={{ width: 18, height: 18, marginTop: 1, flexShrink: 0, accentColor: '#2dd4bf' }}
                      />
                      <span>I have reviewed the proposal and agree to these custom-order terms and the EUR charge shown.</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => void acceptCustomOrderAndPay()}
                      disabled={!customTermsAccepted || customAccepting}
                      style={{ marginTop: 14, minHeight: 44, width: '100%', border: 0, borderRadius: 8, padding: '0.75rem 1rem', background: customTermsAccepted ? '#2dd4bf' : 'rgba(45,212,191,0.25)', color: '#062a2a', fontWeight: 800, cursor: !customTermsAccepted || customAccepting ? 'not-allowed' : 'pointer' }}
                    >
                      {customAccepting ? 'Preparing secure checkout…' : order.status === 'awaiting_payment' ? 'Continue to secure payment' : 'Accept proposal and pay'}
                    </button>
                  </div>
                )}

                {/* SELLER: Mark as delivered + optional delivery tracking */}
                {isSeller && (order.status === 'paid' || order.status === 'in_progress' || order.status === 'paid_held') && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                    {/* ── Physical delivery tracking button ── */}
                    {showDeliveryTracking && !activeDeliverySessionId && (
                      <SellerTrackingPanel
                        order={order}
                        onDeliveryStarted={(sid) => setActiveDeliverySessionId(sid)}
                      />
                    )}

                    <div>
                      <label style={{ display: 'block', fontSize: '0.875rem', color: 'var(--ft-text-secondary)', marginBottom: '0.5rem' }}>
                        Delivery notes (optional)
                      </label>
                      <textarea
                        value={deliveryNotes}
                        onChange={e => setDeliveryNotes(e.target.value)}
                        placeholder="Describe what you've delivered, include any links or files..."
                        style={{
                          width: '100%', minHeight: 100, background: 'var(--ft-bg)', border: '1px solid rgba(148,163,184,0.15)',
                          borderRadius: 8, color: 'var(--ft-text)', padding: '0.75rem', fontSize: '0.875rem', resize: 'vertical',
                          outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box',
                        }}
                      />
                      <button
                        onClick={() => doAction('mark_delivered', { delivery_notes: deliveryNotes })}
                        disabled={actionLoading}
                        style={{
                          marginTop: '0.75rem', padding: '0.75rem 1.5rem', background: '#a78bfa',
                          color: 'var(--ft-bg)', border: 'none', borderRadius: 8, fontWeight: 700,
                          cursor: actionLoading ? 'not-allowed' : 'pointer', opacity: actionLoading ? 0.7 : 1,
                          fontSize: '0.9rem',
                        }}
                      >
                        {actionLoading ? 'Updating...' : '📦 Mark as Delivered'}
                      </button>
                    </div>
                  </div>
                )}

                {/* BUYER: Release payment or raise dispute */}
                {isBuyer && order.status === 'delivered' && (
                  <div>
                    <p style={{ color: 'var(--ft-text-secondary)', fontSize: '0.875rem', marginTop: 0 }}>
                      {isHeldOrder
                        ? `The seller has delivered your order. Review it by ${order.review_deadline_at ? formatDate(order.review_deadline_at) : 'the review deadline'}. Confirm delivery to initiate the seller’s bank payout, or report a problem.`
                        : 'The seller has delivered your order. Once you confirm delivery, payment is released to the seller.'}
                    </p>
                    <div className="order-actions" style={{ display: 'flex', gap: '0.75rem' }}>
                      <button
                        onClick={() => doAction('release_payment')}
                        disabled={actionLoading}
                        style={{
                          flex: 1, padding: '0.75rem 1.5rem', background: '#34d399',
                          color: 'var(--ft-bg)', border: 'none', borderRadius: 8, fontWeight: 700,
                          cursor: actionLoading ? 'not-allowed' : 'pointer', opacity: actionLoading ? 0.7 : 1, fontSize: '0.9rem',
                        }}
                      >
                        {actionLoading ? 'Processing...' : isHeldOrder ? '✅ Confirm delivery' : '✅ Release Payment'}
                      </button>
                      <button
                        onClick={() => setShowDispute(true)}
                        disabled={actionLoading}
                        style={{
                          padding: '0.75rem 1.2rem', background: 'rgba(248,113,113,0.1)',
                          color: 'var(--ft-danger)', border: '1px solid rgba(248,113,113,0.25)', borderRadius: 8, fontWeight: 600,
                          cursor: 'pointer', fontSize: '0.9rem',
                        }}
                      >
                        ⚠️ Report a problem
                      </button>
                    </div>
                    {isHeldOrder && !order.review_extended && (
                      <button
                        type="button"
                        onClick={() => doAction('extend_review')}
                        disabled={actionLoading}
                        style={{ marginTop: '0.75rem', padding: '0.6rem 1rem', background: 'transparent', color: 'var(--ft-text-secondary)', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 8, cursor: 'pointer' }}
                      >
                        Extend review by 3 days
                      </button>
                    )}

                    {showDispute && (
                      <div style={{ marginTop: '1rem', padding: '1rem', background: 'rgba(248,113,113,0.05)', border: '1px solid rgba(248,113,113,0.2)', borderRadius: 10 }}>
                        <label style={{ display: 'block', fontSize: '0.875rem', color: 'var(--ft-danger)', marginBottom: '0.5rem', fontWeight: 600 }}>
                          Describe the issue *
                        </label>
                        <textarea
                          value={disputeReason}
                          onChange={e => setDisputeReason(e.target.value)}
                          placeholder="Explain what's wrong with the delivery..."
                          style={{
                            width: '100%', minHeight: 80, background: 'var(--ft-bg)', border: '1px solid rgba(248,113,113,0.2)',
                            borderRadius: 8, color: 'var(--ft-text)', padding: '0.75rem', fontSize: '0.875rem', resize: 'vertical',
                            outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box',
                          }}
                        />
                        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
                          <button
                            onClick={() => doAction('raise_dispute', { dispute_reason: disputeReason })}
                            disabled={actionLoading || !disputeReason.trim()}
                            style={{
                              padding: '0.6rem 1.2rem', background: 'var(--ft-danger)', color: 'var(--ft-bg)',
                              border: 'none', borderRadius: 8, fontWeight: 700, cursor: 'pointer', fontSize: '0.875rem',
                            }}
                          >
                            Submit Dispute
                          </button>
                          <button onClick={() => setShowDispute(false)} style={{ padding: '0.6rem 1rem', background: 'transparent', color: 'var(--ft-text-secondary)', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 8, cursor: 'pointer' }}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {order.type !== 'product_basket' && ['completed', 'released'].includes(order.status) && (
                  <div style={{ color: 'var(--ft-order-success)', fontWeight: 600 }}>✅ Order complete. The seller’s payout has been confirmed.</div>
                )}

                {order.status === 'release_pending' && <div role="status" style={{ color: 'var(--ft-order-purple)', fontSize: '0.875rem' }}>The seller’s bank payout has been initiated and is awaiting Stripe confirmation.</div>}
                {order.status === 'payout_failed' && <div role="status" style={{ color: 'var(--ft-danger)', fontSize: '0.875rem' }}>The payout needs reconciliation. No second payout will be submitted until Stripe confirms the previous attempt failed.</div>}
                {order.status === 'payment_failed' && <div role="status" style={{ color: 'var(--ft-order-warning)', fontSize: '0.875rem' }}>Payment was not confirmed. Return to checkout or contact support if you were charged.</div>}

                {['pending_escrow', 'awaiting_payment'].includes(order.status) && (
                  <div style={{ color: 'var(--ft-order-warning)', fontSize: '0.875rem' }}>⏳ Waiting for payment confirmation from Stripe.</div>
                )}
              </div>
            )}
          </div>

          {/* Sidebar */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {/* Financial summary */}
            <div style={{ background: 'var(--ft-surface)', borderRadius: 14, padding: '1.25rem', border: '1px solid rgba(148,163,184,0.1)' }}>
              <h3 style={{ margin: '0 0 1rem', fontSize: '0.85rem', color: 'var(--ft-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Summary</h3>
              {(order.type === 'product_basket' ? [
                { label: 'Items subtotal', value: moneyFormat(order.item_subtotal_pence ?? order.amount_pence, order.currency ?? 'EUR') },
                { label: 'Buyer marketplace fee', value: moneyFormat(order.buyer_fee_pence ?? 0, order.currency ?? 'EUR') },
                { label: 'Seller fee', value: `−${moneyFormat(order.seller_fee_pence ?? order.platform_fee_pence, order.currency ?? 'EUR')}`, color: 'var(--ft-danger)' },
                { label: 'Order total', value: moneyFormat(order.amount_pence, order.currency ?? 'EUR'), highlight: true },
                { label: 'Seller receives', value: moneyFormat(order.seller_payout_pence, order.currency ?? 'EUR'), color: '#34d399' },
              ] : [
                { label: 'Order Total', value: moneyFormat(order.amount_pence, order.currency ?? 'GBP'), highlight: true },
                { label: 'Platform Fee', value: `−${moneyFormat(order.platform_fee_pence, order.currency ?? 'EUR')}`, color: 'var(--ft-danger)' },
                { label: 'Seller Receives', value: moneyFormat(order.seller_payout_pence, order.currency ?? 'GBP'), color: '#34d399' },
              ]).map(row => (
                <div key={row.label} style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.6rem', fontSize: '0.875rem' }}>
                  <span style={{ color: 'var(--ft-text-secondary)' }}>{row.label}</span>
                  <span style={{ fontWeight: 700, color: row.color || (row.highlight ? 'var(--ft-accent)' : 'var(--ft-text)') }}>{row.value}</span>
                </div>
              ))}
            </div>

            {/* Order details */}
            <div style={{ background: 'var(--ft-surface)', borderRadius: 14, padding: '1.25rem', border: '1px solid rgba(148,163,184,0.1)' }}>
              <h3 style={{ margin: '0 0 1rem', fontSize: '0.85rem', color: 'var(--ft-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Details</h3>
              {[
                { label: 'Type', value: order.item_type.charAt(0).toUpperCase() + order.item_type.slice(1) },
                { label: 'Buyer', value: order.buyer_name || 'Unknown' },
                { label: 'Seller', value: order.seller_name || 'Unknown' },
                { label: 'Placed', value: formatDate(order.created_at) },
                ...(order.escrow_released_at ? [{ label: 'Released', value: formatDate(order.escrow_released_at) }] : []),
              ].map(row => (
                <div key={row.label} style={{ marginBottom: '0.6rem' }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--ft-text-tertiary)', marginBottom: '0.15rem' }}>{row.label}</div>
                  <div style={{ fontSize: '0.875rem', color: 'var(--ft-text)' }}>{row.value}</div>
                </div>
              ))}
            </div>

            {/* Trust reward */}
            {order.type !== 'product_basket' && <div style={{ background: 'rgba(56,189,248,0.06)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: 12, padding: '1rem' }}>
              <div style={{ fontSize: '0.8rem', color: 'var(--ft-text-secondary)', marginBottom: '0.6rem', fontWeight: 600 }}>Trust Rewards</div>
              <div style={{ display: 'flex', gap: '0.4rem', flexDirection: 'column' }}>
                <div style={{ fontSize: '0.8rem', color: 'var(--ft-accent)' }}>🛒 +₮5 buyer on purchase</div>
                <div style={{ fontSize: '0.8rem', color: '#34d399' }}>🏷 +₮100 seller on payout completion</div>
                {isPhysical && (
                  <>
                    <div style={{ height: 1, background: 'rgba(56,189,248,0.1)', margin: '4px 0' }} />
                    <div style={{ fontSize: '0.75rem', color: 'var(--ft-text-tertiary)', fontWeight: 600 }}>Delivery bonuses:</div>
                    <div style={{ fontSize: '0.8rem', color: '#10b981' }}>⚡ +₮150 on-time delivery</div>
                    <div style={{ fontSize: '0.8rem', color: '#f59e0b' }}>📦 +₮50 late delivery</div>
                    <div style={{ fontSize: '0.8rem', color: '#a78bfa' }}>✅ +₮25 buyer confirms receipt</div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--ft-text-tertiary)' }}>📍 +₮10 tracking used</div>
                  </>
                )}
              </div>
            </div>}

            {/* Invoice download — seller only, completed/delivered orders */}
            {isSeller && order.type !== 'product_basket' && (order.status === 'completed' || order.status === 'delivered') && (
              <div style={{ background: 'rgba(16,185,129,0.06)', border: '1px solid rgba(16,185,129,0.2)', borderRadius: 12, padding: '1rem' }}>
                <div style={{ fontSize: '0.8rem', color: 'var(--ft-text-secondary)', marginBottom: '0.6rem' }}>Documents</div>
                <a
                  href={`/api/orders/${order.id}/invoice`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem',
                    padding: '0.65rem 1rem', background: '#10b981', color: 'var(--ft-bg)',
                    border: 'none', borderRadius: 8, fontWeight: 700, cursor: 'pointer',
                    fontSize: '0.875rem', textDecoration: 'none', width: '100%', boxSizing: 'border-box',
                  }}
                >
                  📄 Download Invoice (PDF)
                </a>
                <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', color: 'var(--ft-text-tertiary)', textAlign: 'center' }}>
                  Tax invoice for your accounting records
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
