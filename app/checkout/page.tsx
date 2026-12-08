'use client'

import { Suspense, useEffect, useState } from 'react'
import dynamic from 'next/dynamic'
import { useSearchParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { resolveServicePackageSelection, type ServicePackageKey, type ServicePackageOption } from '@/lib/service-packages'
import ServicePackageDetails from '@/components/services/ServicePackageDetails'

// Apple Pay / Google Pay button — client-only (uses browser Payment Request API)
const AppleGooglePayButton = dynamic(
  () => import('@/components/payments/AppleGooglePayButton'),
  { ssr: false }
)

interface ServiceListing {
  id: string
  title: string
  description: string | null
  price: number
  price_eur: number | null
  packages: ServicePackageOption[]
  currency: string | null
  seller_id: string | null
  avg_rating: number | null
  review_count: number | null
  seller: { full_name: string | null; avatar_url: string | null } | null
}

function fmt(amount: number, currency = 'EUR') {
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency }).format(amount)
}

function CheckoutContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const serviceId = searchParams.get('service')
  const requestedPackageKey = searchParams.get('package')

  const [status, setStatus] = useState<'loading' | 'ready' | 'paying' | 'error'>('loading')
  const [error, setError] = useState('')
  const [service, setService] = useState<ServiceListing | null>(null)
  const [selectedPackageKey, setSelectedPackageKey] = useState<ServicePackageKey | null>(null)
  const [trustBalance, setTrustBalance] = useState<number | null>(null)
  const [useTrustDiscount, setUseTrustDiscount] = useState(false)
  const [paypalEnabled, setPaypalEnabled] = useState(false)
  const [gateway, setGateway] = useState<'stripe' | 'paypal'>('stripe')

  useEffect(() => {
    if (!serviceId) {
      router.replace('/services')
      return
    }

    const supabase = createClient()

    const init = async () => {
      // ── 1. Auth check ──────────────────────────────────────────────────────
      const { data: { user } } = await supabase.auth.getUser()
      const checkoutPath = `/checkout?service=${encodeURIComponent(serviceId)}${requestedPackageKey ? `&package=${encodeURIComponent(requestedPackageKey)}` : ''}`
      if (!user) {
        // Preserve the full return URL so the user lands back here after login
        const returnUrl = encodeURIComponent(checkoutPath)
        router.replace(`/login?redirect=${returnUrl}`)
        return
      }

      // ── 2. Profile completeness check ─────────────────────────────────────
      const { data: profile } = await supabase
        .from('profiles')
        .select('full_name, bio')
        .eq('id', user.id)
        .maybeSingle()

      if (!profile?.full_name) {
        // No name on file — send to onboarding with context
        router.replace(
          `/onboarding?message=${encodeURIComponent(
            'Please complete your profile before booking a service.'
          )}&return=${encodeURIComponent(checkoutPath)}`
        )
        return
      }

      // ── 3. Fetch service details ───────────────────────────────────────────
      const { data: svc, error: svcErr } = await supabase
        .from('listings')
        .select('id, title, description, price, currency, price_eur, packages, seller_id, avg_rating, review_count, seller:profiles!seller_id(full_name, avatar_url)')
        .eq('id', serviceId)
        .eq('product_type', 'service')
        .eq('status', 'active')
        .maybeSingle()

      if (svcErr || !svc) {
        setError('This service could not be found or is no longer available.')
        setStatus('error')
        return
      }

      const packageSelection = resolveServicePackageSelection(svc.packages, requestedPackageKey)
      if (!packageSelection.valid) {
        setError('That package is no longer available. Please choose an available package from the service page.')
        setStatus('error')
        return
      }

      setSelectedPackageKey(packageSelection.selected?.key ?? null)
      setService({ ...(svc as unknown as ServiceListing), packages: packageSelection.options })
      setStatus('ready')

      fetch('/api/paypal/config', { cache: 'no-store' })
        .then(res => res.ok ? res.json() as Promise<{ enabled?: boolean }> : null)
        .then(config => { if (config?.enabled) setPaypalEnabled(true) })
        .catch(() => {})

      const paypalState = searchParams.get('paypal')
      if (paypalState === 'cancel') setError('PayPal checkout was cancelled. You can choose another payment method.')
      if (paypalState === 'error') setError('PayPal could not complete this payment. Please try again or choose Stripe.')

      // TrustCoin is optional checkout context; do not block the service
      // details from rendering if the wallet request is unavailable.
      fetch('/api/wallet', { cache: 'no-store' })
        .then(res => res.ok ? res.json() as Promise<{ trust?: { balance?: number } }> : null)
        .then(wallet => {
          if (wallet) setTrustBalance(Math.max(0, Number(wallet.trust?.balance ?? 0)))
        })
        .catch(() => setTrustBalance(0))
    }

    init().catch(err => {
      console.error('[checkout] init error:', err)
      setError('Something went wrong. Please try again.')
      setStatus('error')
    })
  }, [serviceId, requestedPackageKey, router, searchParams])

  const handlePay = async () => {
    if (!service) return
    setStatus('paying')
    try {
      const res = await fetch('/api/checkout/service', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service_id: service.id,
          ...(selectedPackageKey ? { package_key: selectedPackageKey } : {}),
          package_tier: service.packages.find(option => option.key === selectedPackageKey)?.name ?? 'Basic',
          trust_discount_tokens: trustDiscountTokens,
          gateway,
        }),
      })
      const data = await res.json() as { url?: string; error?: string }
      if (!res.ok || !data.url) {
        setError(data.error ?? 'Payment could not be initiated. Please try again.')
        setStatus('ready')
        return
      }
      window.location.href = data.url
    } catch {
      setError('Could not connect to payment provider. Please check your connection.')
      setStatus('ready')
    }
  }

  // ── Loading ──────────────────────────────────────────────────────────────────
  if (status === 'loading') {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--ft-bg)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ width: 36, height: 36, border: '3px solid rgba(56,189,248,0.2)', borderTopColor: 'var(--ft-accent)', borderRadius: '50%', animation: 'spin 0.7s linear infinite' }} />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    )
  }

  // ── Error ────────────────────────────────────────────────────────────────────
  if (status === 'error' || !service) {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--ft-bg)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '1rem', color: 'var(--ft-text)', padding: '2rem', textAlign: 'center' }}>
        <div style={{ fontSize: '3rem' }}>⚠️</div>
        <h2 style={{ fontSize: '1.4rem', fontWeight: 800, margin: 0 }}>Service unavailable</h2>
        <p style={{ color: 'var(--ft-text-tertiary)', margin: 0, maxWidth: 400 }}>{error || 'This service could not be loaded.'}</p>
        <Link href="/services" style={{ marginTop: '0.5rem', background: 'rgba(56,189,248,0.1)', border: '1px solid rgba(56,189,248,0.3)', borderRadius: 10, padding: '0.6rem 1.5rem', color: 'var(--ft-accent)', fontWeight: 700, textDecoration: 'none', fontSize: '0.9rem' }}>
          ← Browse Services
        </Link>
      </div>
    )
  }

  // ── Checkout summary ─────────────────────────────────────────────────────────
  const currency = 'EUR'
  const selectedPackage = service.packages.find(option => option.key === selectedPackageKey) ?? service.packages[0] ?? null
  const price = selectedPackage?.price ?? (service.price_eur && service.price_eur > 0 ? service.price_eur : service.price)
  const priceCents = Math.round(price * 100)
  // ₮100 = €1.00. Keep at least €0.50 payable through Stripe Checkout.
  const maxTrustDiscountTokens = trustBalance == null
    ? 0
    : Math.min(
        Math.floor(Math.max(0, priceCents - 50) / 100) * 100,
        Math.floor(trustBalance / 100) * 100,
      )
  const trustDiscountTokens = useTrustDiscount ? maxTrustDiscountTokens : 0
  const trustDiscount = trustDiscountTokens / 100
  const amountDue = Math.max(0, (priceCents - trustDiscountTokens) / 100)
  const fee = Math.round(amountDue * 0.08 * 100) / 100
  const sellerReceives = Math.round((amountDue - fee) * 100) / 100
  const sellerName = service.seller?.full_name ?? 'FreeTrust Member'

  return (
    <div style={{ minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontFamily: 'system-ui', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem 1rem' }}>
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      <div style={{ width: '100%', maxWidth: 480 }}>

        {/* Header */}
        <div style={{ textAlign: 'center', marginBottom: '2rem' }}>
          <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'linear-gradient(135deg,var(--ft-accent),#818cf8)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.5rem', margin: '0 auto 1rem' }}>
            🛠
          </div>
          <h1 style={{ fontSize: '1.6rem', fontWeight: 900, margin: '0 0 0.4rem', letterSpacing: '-0.5px' }}>Confirm Booking</h1>
          <p style={{ color: 'var(--ft-text-tertiary)', margin: 0, fontSize: '0.9rem' }}>Review your order before proceeding to payment</p>
        </div>

        {/* Order card */}
        <div style={{ background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: 16, padding: '1.5rem', marginBottom: '1rem' }}>
          <div style={{ fontSize: '0.7rem', fontWeight: 700, color: 'var(--ft-text-faint)', letterSpacing: '0.1em', textTransform: 'uppercase', marginBottom: '0.75rem' }}>Service</div>
          <div style={{ fontWeight: 800, fontSize: '1.05rem', color: 'var(--ft-text)', marginBottom: '0.35rem' }}>{service.title}</div>
          {selectedPackage && (
            <div style={{ fontSize: '0.83rem', color: 'var(--ft-accent)', fontWeight: 700, marginBottom: '0.5rem' }}>
              {selectedPackage.name} package · {fmt(selectedPackage.price, currency)}
            </div>
          )}
          <div style={{ fontSize: '0.82rem', color: 'var(--ft-text-tertiary)', marginBottom: '0.75rem', lineHeight: 1.5, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' } as React.CSSProperties}>
            {service.description ?? 'Professional service delivered with care.'}
          </div>
          {selectedPackage && <ServicePackageDetails packageOption={selectedPackage} />}
          <div style={{ fontSize: '0.8rem', color: 'var(--ft-text-secondary)' }}>by <strong style={{ color: 'var(--ft-text)' }}>{sellerName}</strong>
            {(service.avg_rating ?? 0) > 0 && (
              <span style={{ marginLeft: '0.5rem', color: '#fbbf24' }}>★ {Number(service.avg_rating).toFixed(1)} ({service.review_count})</span>
            )}
          </div>
        </div>

        {/* Price breakdown */}
        <div style={{ background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: 16, padding: '1.5rem', marginBottom: '1.5rem' }}>
          <div style={{ fontSize: '0.7rem', fontWeight: 700, color: 'var(--ft-text-faint)', letterSpacing: '0.1em', textTransform: 'uppercase', marginBottom: '0.75rem' }}>Price Breakdown</div>
          {[
            { label: 'Service price', value: fmt(price, currency) },
            ...(trustDiscountTokens > 0 ? [{ label: 'TrustCoin discount', value: `−${fmt(trustDiscount, currency)}`, muted: true }] : []),
            { label: 'Platform fee (8%)', value: fmt(fee, currency), muted: true },
            { label: 'Seller receives', value: fmt(sellerReceives, currency), muted: true },
          ].map(row => (
            <div key={row.label} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.45rem 0', borderBottom: '1px solid rgba(56,189,248,0.06)' }}>
              <span style={{ fontSize: '0.88rem', color: row.muted ? 'var(--ft-text-tertiary)' : 'var(--ft-text)' }}>{row.label}</span>
              <span style={{ fontSize: '0.88rem', fontWeight: row.muted ? 400 : 700, color: row.muted ? 'var(--ft-text-tertiary)' : 'var(--ft-accent)' }}>{row.value}</span>
            </div>
          ))}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '0.75rem', marginTop: '0.25rem' }}>
            <span style={{ fontWeight: 800, fontSize: '1rem', color: 'var(--ft-text)' }}>Total due today</span>
            <span style={{ fontWeight: 900, fontSize: '1.2rem', color: 'var(--ft-accent)' }}>{fmt(amountDue, currency)}</span>
          </div>
        </div>

        {/* Optional TrustCoin discount — discounted checkouts use the normal
            Stripe Checkout flow so reservation/reversal stays order-linked. */}
        {trustBalance !== null && (
          <div style={{ background: 'rgba(245,158,11,0.06)', border: '1px solid rgba(245,158,11,0.25)', borderRadius: 12, padding: '0.9rem 1rem', marginBottom: '1.5rem' }}>
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.7rem', cursor: maxTrustDiscountTokens > 0 ? 'pointer' : 'default' }}>
              <input
                type="checkbox"
                checked={useTrustDiscount}
                disabled={maxTrustDiscountTokens <= 0}
                onChange={e => setUseTrustDiscount(e.target.checked)}
                style={{ marginTop: 3, accentColor: '#f59e0b' }}
              />
              <span>
                <span style={{ display: 'block', color: 'var(--ft-text)', fontWeight: 800, fontSize: '0.86rem' }}>
                  Use TrustCoin discount
                </span>
                <span style={{ display: 'block', color: 'var(--ft-text-tertiary)', fontSize: '0.76rem', lineHeight: 1.45, marginTop: 3 }}>
                  {maxTrustDiscountTokens > 0
                    ? `Apply up to ₮${maxTrustDiscountTokens} (${fmt(maxTrustDiscountTokens / 100, currency)}) off. Balance: ₮${trustBalance}.`
                    : `You need at least ₮100 and a service total above €0.50. Balance: ₮${trustBalance}.`}
                </span>
              </span>
            </label>
             {useTrustDiscount && trustDiscountTokens > 0 && (
              <div style={{ color: '#fbbf24', fontSize: '0.74rem', marginTop: 8, paddingLeft: 28 }}>
                 The remaining {fmt(amountDue, currency)} will be paid securely by {gateway === 'paypal' ? 'PayPal' : 'Stripe'}.
               </div>
             )}
           </div>
         )}

        {/* Escrow note */}
        <div style={{ background: 'rgba(52,211,153,0.06)', border: '1px solid rgba(52,211,153,0.2)', borderRadius: 10, padding: '0.75rem 1rem', marginBottom: '1.5rem', display: 'flex', gap: '0.65rem', alignItems: 'flex-start' }}>
          <span style={{ fontSize: '1rem', flexShrink: 0 }}>🔒</span>
          <p style={{ fontSize: '0.8rem', color: 'var(--ft-text-secondary)', margin: 0, lineHeight: 1.5 }}>
            Payment is held in <strong style={{ color: '#34d399' }}>secure escrow</strong> until you confirm the work is complete. Your money is protected.
          </p>
        </div>

        {paypalEnabled && (
          <div style={{ background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: 16, padding: '1rem 1.1rem', marginBottom: '1rem' }}>
            <div style={{ fontSize: '0.7rem', fontWeight: 700, color: 'var(--ft-text-faint)', letterSpacing: '0.1em', textTransform: 'uppercase', marginBottom: '0.7rem' }}>Payment method</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <button type="button" onClick={() => setGateway('stripe')} style={{ minHeight: 48, borderRadius: 10, border: gateway === 'stripe' ? '1px solid var(--ft-accent)' : '1px solid var(--ft-border-strong)', background: gateway === 'stripe' ? 'rgba(56,189,248,0.12)' : 'transparent', color: 'var(--ft-text)', fontWeight: 800, cursor: 'pointer' }}>💳 Stripe</button>
              <button type="button" onClick={() => setGateway('paypal')} style={{ minHeight: 48, borderRadius: 10, border: gateway === 'paypal' ? '1px solid #60a5fa' : '1px solid var(--ft-border-strong)', background: gateway === 'paypal' ? 'rgba(37,99,235,0.15)' : 'transparent', color: 'var(--ft-text)', fontWeight: 800, cursor: 'pointer' }}>🅿️ PayPal</button>
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <div style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.25)', borderRadius: 10, padding: '0.75rem 1rem', marginBottom: '1rem', fontSize: '0.85rem', color: 'var(--ft-danger)' }}>
            ⚠️ {error}
          </div>
        )}

        {/* Apple Pay / Google Pay express checkout — only shown on supported devices */}
        {!useTrustDiscount && gateway === 'stripe' && (
          <AppleGooglePayButton
            amountCents={Math.round(price * 100)}
            currency={currency.toUpperCase()}
            label={selectedPackage ? `${service.title} — ${selectedPackage.name}` : service.title ?? 'FreeTrust Service'}
            description={selectedPackage ? `${service.title} — ${selectedPackage.name}` : service.title ?? undefined}
            metadata={{
              type: 'service_purchase',
              service_id: service.id,
              ...(selectedPackage ? { package_key: selectedPackage.key, package_name: selectedPackage.name } : {}),
            }}
            onSuccess={(piId) => {
              router.push(`/checkout/success?payment_intent=${piId}`)
            }}
            onError={(msg) => setError(msg)}
            style={{ marginBottom: 12 }}
          />
        )}

        {/* CTA */}
        <button
          onClick={handlePay}
          disabled={status === 'paying'}
          style={{ width: '100%', padding: '1rem', background: status === 'paying' ? 'rgba(56,189,248,0.4)' : 'linear-gradient(135deg,var(--ft-accent),#818cf8)', border: 'none', borderRadius: 12, fontSize: '1rem', fontWeight: 800, color: 'var(--ft-bg)', cursor: status === 'paying' ? 'default' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', transition: 'opacity 0.15s', marginBottom: '0.75rem' }}
        >
          {status === 'paying'
            ? <><div style={{ width: 18, height: 18, border: '2px solid rgba(255,255,255,0.3)', borderTopColor: '#fff', borderRadius: '50%', animation: 'spin 0.7s linear infinite' }} /> Redirecting to payment…</>
            : gateway === 'paypal' ? <>🅿️ Pay {fmt(amountDue, currency)} with PayPal</> : <>💳 Pay {fmt(amountDue, currency)} by card</>
          }
        </button>

        <Link href={`/services/${service.id}${selectedPackage ? `?package=${selectedPackage.key}` : ''}`} style={{ display: 'block', textAlign: 'center', fontSize: '0.85rem', color: 'var(--ft-text-tertiary)', textDecoration: 'none', padding: '0.5rem' }}>
          ← Back to service
        </Link>
      </div>
    </div>
  )
}

export default function CheckoutPage() {
  return (
    <Suspense fallback={
      <div style={{ minHeight: '100vh', background: 'var(--ft-bg)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ width: 36, height: 36, border: '3px solid rgba(56,189,248,0.2)', borderTopColor: 'var(--ft-accent)', borderRadius: '50%', animation: 'spin 0.7s linear infinite' }} />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    }>
      <CheckoutContent />
    </Suspense>
  )
}
