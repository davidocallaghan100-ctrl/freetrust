import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type OrderSnapshot = {
  [key: string]: unknown
  title?: unknown
  variantLabel?: unknown
  imageUrl?: unknown
  shippingEstimate?: unknown
  sellerIdentity?: unknown
}

function object(value: unknown): OrderSnapshot {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as OrderSnapshot : {}
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const result = value.trim().slice(0, max)
  return result || null
}

function statusView(value: string) {
  switch (value) {
    case 'checkout_pending':
      return { label: 'Awaiting payment confirmation', message: 'We are waiting for Stripe to confirm your payment.', color: '#fbbf24', bg: 'rgba(251,191,36,.12)' }
    case 'paid':
    case 'processing':
    case 'supplier_payment_pending':
      return { label: 'Payment confirmed', message: 'Your supplier order is being processed.', color: '#38bdf8', bg: 'rgba(56,189,248,.12)' }
    case 'fulfilled':
      return { label: 'Supplier order placed', message: 'Your order has been submitted to the supplier and is awaiting dispatch.', color: '#34d399', bg: 'rgba(52,211,153,.12)' }
    case 'shipped':
      return { label: 'Shipped', message: 'Your order is on its way.', color: '#34d399', bg: 'rgba(52,211,153,.12)' }
    case 'delivered':
      return { label: 'Delivered', message: 'The supplier reports this order as delivered.', color: '#34d399', bg: 'rgba(52,211,153,.12)' }
    case 'refund_required':
    case 'reconciliation_required':
      return { label: 'Needs attention', message: 'We are reviewing an issue with this order. Please contact FreeTrust support if you need help.', color: '#fbbf24', bg: 'rgba(251,191,36,.12)' }
    case 'refunded':
      return { label: 'Refunded', message: 'This order has been refunded.', color: '#94a3b8', bg: 'rgba(148,163,184,.12)' }
    case 'cancelled':
      return { label: 'Cancelled', message: 'This checkout was cancelled before payment was confirmed.', color: '#94a3b8', bg: 'rgba(148,163,184,.12)' }
    default:
      return { label: 'Order status updating', message: 'Your order status will update here when confirmation is available.', color: '#94a3b8', bg: 'rgba(148,163,184,.12)' }
  }
}

function money(cents: number, currency: string) {
  try {
    return new Intl.NumberFormat('en-IE', { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100)
  } catch {
    return `€${(cents / 100).toFixed(2)}`
  }
}

export default async function CjOrderStatusPage({ params }: { params: { id: string } }) {
  if (!ORDER_ID_PATTERN.test(params.id)) notFound()
  const sessionClient = await createClient()
  const { data: { user }, error: authError } = await sessionClient.auth.getUser()
  if (authError || !user) redirect(`/login?redirect=${encodeURIComponent(`/orders/cj/${params.id}`)}`)

  const admin = createAdminClient()
  const { data, error } = await admin
    .from('cj_supplier_orders')
    .select('id,buyer_id,amount_cents,currency,status,cj_status,tracking_provider,tracking_number,tracking_url,created_at,updated_at,paid_at,shipped_at,delivered_at,catalogue_snapshot')
    .eq('id', params.id)
    .eq('buyer_id', user.id)
    .maybeSingle()
  if (error) throw new Error('Supplier order status is temporarily unavailable')
  if (!data) notFound()

  const snapshot = object(data.catalogue_snapshot)
  const title = text(snapshot.title, 240) ?? 'Supplier product order'
  const variantLabel = text(snapshot.variantLabel, 240)
  const imageCandidate = text(snapshot.imageUrl, 2000)
  const imageUrl = imageCandidate?.startsWith('https://') ? imageCandidate : null
  const shippingEstimate = text(snapshot.shippingEstimate, 120)
  const sellerIdentity = object(snapshot.sellerIdentity)
  const sellerDisplayName = text(sellerIdentity.displayName, 200)
  const sellerCompanyNumber = text(sellerIdentity.companyNumber, 20)
  const sellerRegisteredAddress = text(sellerIdentity.registeredAddress, 600)
  const status = statusView(String(data.status ?? ''))
  const amount = Number(data.amount_cents)
  const orderDate = new Date(data.created_at).toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'short' })
  const trackingUrl = typeof data.tracking_url === 'string' && data.tracking_url.startsWith('https://') ? data.tracking_url : null

  return (
    <main style={{ maxWidth: 880, margin: '0 auto', padding: '24px 18px 56px', color: 'var(--ft-text)' }}>
      <Link href="/orders" style={{ color: 'var(--ft-accent)', textDecoration: 'none', fontSize: 14, fontWeight: 750 }}>← My orders</Link>
      <header style={{ margin: '20px 0 22px' }}>
        <p style={{ color: 'var(--ft-accent)', fontSize: 12, fontWeight: 850, letterSpacing: '.11em', margin: '0 0 8px' }}>SUPPLIER ORDER</p>
        <h1 style={{ fontSize: 'clamp(1.7rem,4vw,2.25rem)', margin: '0 0 8px' }}>Order status</h1>
        <p style={{ color: 'var(--ft-text-tertiary)', margin: 0 }}>Order placed {orderDate}</p>
      </header>

      <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,300px),1fr))', gap: 16 }}>
        <article style={{ background: 'var(--ft-surface)', border: '1px solid var(--ft-border)', borderRadius: 18, padding: 18 }}>
          <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
            {imageUrl && <img src={imageUrl} alt="" width={76} height={76} style={{ width: 76, height: 76, objectFit: 'cover', borderRadius: 12, flexShrink: 0 }} />}
            <div style={{ minWidth: 0, flex: 1 }}>
              <h2 style={{ margin: '0 0 5px', fontSize: 18, lineHeight: 1.3 }}>{title}</h2>
              {variantLabel && <p style={{ margin: 0, color: 'var(--ft-text-tertiary)', fontSize: 13 }}>{variantLabel}</p>}
              <p style={{ margin: '11px 0 0', fontWeight: 800, fontSize: 20 }}>{Number.isSafeInteger(amount) && amount > 0 ? money(amount, String(data.currency ?? 'EUR')) : '—'}</p>
            </div>
          </div>
          {shippingEstimate && <p style={{ margin: '16px 0 0', paddingTop: 12, borderTop: '1px solid var(--ft-border)', color: 'var(--ft-text-tertiary)', fontSize: 13 }}>Supplier delivery estimate: {shippingEstimate} (not guaranteed)</p>}
        </article>

        <article style={{ background: 'var(--ft-surface)', border: '1px solid var(--ft-border)', borderRadius: 18, padding: 18 }}>
          <span style={{ display: 'inline-flex', borderRadius: 999, padding: '6px 11px', background: status.bg, color: status.color, fontSize: 12, fontWeight: 800 }}>{status.label}</span>
          <p style={{ color: 'var(--ft-text-secondary)', fontSize: 14, lineHeight: 1.55, margin: '12px 0 0' }}>{status.message}</p>
          {data.tracking_number && (
            <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--ft-border)' }}>
              <div style={{ color: 'var(--ft-text-tertiary)', fontSize: 12 }}>Tracking{data.tracking_provider ? ` · ${String(data.tracking_provider).slice(0, 80)}` : ''}</div>
              {trackingUrl
                ? <a href={trackingUrl} target="_blank" rel="noreferrer" style={{ display: 'inline-block', marginTop: 5, color: 'var(--ft-accent)', fontWeight: 750, overflowWrap: 'anywhere' }}>{String(data.tracking_number).slice(0, 120)} ↗</a>
                : <div style={{ marginTop: 5, overflowWrap: 'anywhere' }}>{String(data.tracking_number).slice(0, 120)}</div>}
            </div>
          )}
        </article>
      </section>

      {sellerDisplayName && sellerCompanyNumber && sellerRegisteredAddress ? (
        <section aria-label="Seller details" style={{ marginTop: 16, padding: 16, borderRadius: 14, background: 'var(--ft-surface)', border: '1px solid var(--ft-border)', color: 'var(--ft-text-secondary)', fontSize: 13, lineHeight: 1.65 }}>
          <div><strong style={{ color: 'var(--ft-text)' }}>Seller</strong> · {sellerDisplayName} (company no. {sellerCompanyNumber})</div>
          <div><strong style={{ color: 'var(--ft-text)' }}>Registered business address</strong> · {sellerRegisteredAddress}</div>
        </section>
      ) : null}

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 18 }}>
        <Link href="/orders" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minHeight: 44, padding: '0 15px', borderRadius: 11, background: 'var(--ft-accent)', color: 'var(--ft-bg)', fontWeight: 800, textDecoration: 'none' }}>Back to my orders</Link>
        <Link href="/products/cj" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minHeight: 44, padding: '0 15px', borderRadius: 11, background: 'var(--ft-surface)', color: 'var(--ft-text)', border: '1px solid var(--ft-border)', fontWeight: 750, textDecoration: 'none' }}>Browse supplier products</Link>
      </div>
    </main>
  )
}
