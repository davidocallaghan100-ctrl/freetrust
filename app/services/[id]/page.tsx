'use client'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { ALL_CATEGORIES } from '@/lib/service-categories'
import ListingQualityBadge from '@/components/marketplace/ListingQualityBadge'
import { useCurrency, type CurrencyCode } from '@/context/CurrencyContext'
import ReviewsSection from '@/components/ReviewsSection'
import { trackEvent, trackEventOnce } from '@/lib/analytics'
import { normalizeServicePackages, resolveServicePackageSelection, type ServicePackageKey, type ServicePackageOption } from '@/lib/service-packages'
import ServicePackageDetails from '@/components/services/ServicePackageDetails'

// ─── Message Seller Hook ──────────────────────────────────────────────────────

function useMessageSeller() {
  const router = useRouter()
  const [msgLoading, setMsgLoading] = useState(false)

  const messageSeller = async (sellerId: string, listingTitle: string, listingId: string) => {
    setMsgLoading(true)
    try {
      const sb = createClient()
      const { data: { user } } = await sb.auth.getUser()
      if (!user) { router.push('/login'); return }
      const res = await fetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipientId: sellerId, content: `Hi, I'm interested in your listing: ${listingTitle}` }),
      })
      if (res.ok) {
        const data = await res.json()
        void trackEvent({
          userId: sellerId,
          eventType: 'service_enquiry',
          entityType: 'service',
          entityId: listingId,
          metadata: { title: listingTitle },
        })
        router.push(data.conversation_id ? `/messages?conversation=${encodeURIComponent(data.conversation_id)}` : '/messages')
      }
    } catch {
      alert('Could not send message. Please try again.')
    } finally {
      setMsgLoading(false)
    }
  }

  return { messageSeller, msgLoading }
}

// ─── Types ────────────────────────────────────────────────────────────────────

type ServiceListing = {
  id: string
  title: string
  description: string
  price: number
  price_eur: number | null
  packages: ServicePackageOption[]
  currency: string
  service_mode: 'online' | 'offline' | 'both' | null
  tags: string[] | null
  location: string | null
  images: string[] | null
  category_id: string | null
  category: string | null
  delivery_types: string[] | null
  quality_score: number | null
  avg_rating: number | null
  review_count: number | null
  seller: {
    id: string
    full_name: string | null
    avatar_url: string | null
    bio: string | null
    location: string | null
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function Stars({ rating, size = 14 }: { rating: number; size?: number }) {
  return (
    <span style={{ display: 'inline-flex', gap: '1px' }}>
      {[1, 2, 3, 4, 5].map(n => (
        <span key={n} style={{ color: n <= Math.round(rating) ? 'var(--ft-warning-text)' : 'var(--ft-border-strong)', fontSize: size + 'px' }}>★</span>
      ))}
    </span>
  )
}

function Avatar({ url, name, size = 48 }: { url: string | null; name: string; size?: number }) {
  const initials = name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase()
  if (url) return <img src={url} alt={name} style={{ width: size, height: size, borderRadius: '50%', objectFit: 'cover', flexShrink: 0, display: 'block' }} />
  return <div style={{ width: size, height: size, borderRadius: '50%', background: 'linear-gradient(135deg,var(--ft-accent),#818cf8)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: Math.round(size * 0.33) + 'px', color: 'var(--ft-bg)', flexShrink: 0 }}>{initials}</div>
}

// ─── Book CTA Card (desktop sidebar + mobile) ─────────────────────────────────

function BookCard({
  svc,
  selectedPackageKey,
  onSelectPackage,
}: {
  svc: ServiceListing
  selectedPackageKey: ServicePackageKey | null
  onSelectPackage: (key: ServicePackageKey) => void
}) {
  const { format } = useCurrency()
  const currency = 'EUR' as CurrencyCode
  const selectedPackage = svc.packages.find(option => option.key === selectedPackageKey) ?? svc.packages[0] ?? null
  const displayPrice = selectedPackage?.price ?? (svc.price_eur && svc.price_eur > 0 ? svc.price_eur : svc.price)
  const checkoutHref = `/checkout?service=${encodeURIComponent(svc.id)}${selectedPackage ? `&package=${selectedPackage.key}` : ''}`

  return (
    <div style={{ background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: '16px', overflow: 'hidden' }}>
      <div style={{ padding: '20px' }}>
        {svc.packages.length > 0 ? (
          <>
            <div style={{ fontSize: '12px', color: 'var(--ft-text-secondary)', fontWeight: 800, marginBottom: 8 }}>Choose a package</div>
            <div role="group" aria-label="Choose service package" style={{ display: 'flex', flexDirection: 'column', gap: 7, marginBottom: 14 }}>
              {svc.packages.map(option => {
                const selected = option.key === selectedPackage?.key
                const teaser = option.description
                  .split(/\r?\n/)
                  .map(line => line.replace(/^\s*(?:[-•]\s+|\*\s*|\d+[.)]\s+)/, '').trim())
                  .find(Boolean) ?? option.features[0] ?? ''
                return (
                  <button
                    key={option.key}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onSelectPackage(option.key)}
                    style={{ minHeight: 48, width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, textAlign: 'left', padding: '10px 12px', borderRadius: 10, border: selected ? '1px solid var(--ft-accent)' : '1px solid var(--ft-border-strong)', background: selected ? 'rgba(56,189,248,0.1)' : 'var(--sd-package-option-bg)', color: 'var(--ft-text)', cursor: 'pointer', fontFamily: 'inherit' }}
                  >
                    <span style={{ display: 'flex', alignItems: 'flex-start', gap: 9, minWidth: 0 }}>
                      <span aria-hidden="true" style={{ width: 17, height: 17, borderRadius: '50%', border: selected ? '5px solid var(--ft-accent)' : '1.5px solid var(--ft-text-tertiary)', flexShrink: 0 }} />
                      <span style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                        <span style={{ fontSize: 14, fontWeight: 700 }}>{option.name}</span>
                        {teaser && <span style={{ color: 'var(--ft-text-tertiary)', fontSize: 11, lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' } as React.CSSProperties}>{teaser}</span>}
                      </span>
                    </span>
                    <span style={{ color: 'var(--ft-success-text)', fontSize: 15, fontWeight: 800, whiteSpace: 'nowrap' }}>{format(option.price, currency)}</span>
                  </button>
                )
              })}
            </div>
            {selectedPackage && (
              <div role="region" aria-live="polite" aria-label={`${selectedPackage.name} package details`}>
                <div style={{ color: 'var(--ft-text)', fontSize: 12, fontWeight: 800 }}>What’s included with {selectedPackage.name}</div>
                <ServicePackageDetails packageOption={selectedPackage} />
              </div>
            )}
          </>
        ) : (
          <>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', marginBottom: '6px' }}>
              <span style={{ fontSize: '36px', fontWeight: 900, color: 'var(--ft-text)', letterSpacing: '-1px' }}>
                {format(displayPrice, currency)}
              </span>
              <span style={{ fontSize: '13px', color: 'var(--ft-text-tertiary)' }}>/ project</span>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--ft-text-secondary)', margin: '0 0 18px', lineHeight: 1.5 }}>
              One clear price. No surprises.
            </p>
          </>
        )}

        {/* CTA */}
        <Link
          href={checkoutHref}
          style={{ display: 'block', background: 'var(--ft-action-gradient)', borderRadius: '12px', padding: '15px', textAlign: 'center', fontWeight: 800, fontSize: '16px', color: '#fff', textDecoration: 'none', boxShadow: '0 4px 20px rgba(56,189,248,0.25)', marginBottom: '10px' }}
        >
          {selectedPackage ? `Continue with ${selectedPackage.name} — ${format(displayPrice, currency)}` : `Book Now — ${format(displayPrice, currency)}`}
        </Link>

        {/* AI Agent link */}
        <Link
          href="/ai"
          style={{ display: 'block', padding: '12px', textAlign: 'center', border: '1px solid var(--ft-border-strong)', borderRadius: '12px', fontSize: '13px', fontWeight: 600, color: 'var(--ft-text-secondary)', textDecoration: 'none' }}
        >
          🤖 Ask AI Agent
        </Link>
      </div>
    </div>
  )
}

// ─── Mobile sticky bottom bar ─────────────────────────────────────────────────

function MobileStickyBar({ svc, selectedPackageKey }: { svc: ServiceListing; selectedPackageKey: ServicePackageKey | null }) {
  const { format } = useCurrency()
  const currency = 'EUR' as CurrencyCode
  const selectedPackage = svc.packages.find(option => option.key === selectedPackageKey) ?? svc.packages[0] ?? null
  const displayPrice = selectedPackage?.price ?? (svc.price_eur && svc.price_eur > 0 ? svc.price_eur : svc.price)
  const checkoutHref = `/checkout?service=${encodeURIComponent(svc.id)}${selectedPackage ? `&package=${selectedPackage.key}` : ''}`

  return (
    <div style={{ position: 'fixed', bottom: '60px', left: 0, right: 0, zIndex: 90, background: 'var(--ft-bg)', borderTop: '1px solid var(--ft-surface)', padding: '10px 16px 12px', display: 'flex', gap: '10px', alignItems: 'center', boxShadow: '0 -10px 30px rgba(2,6,23,0.35)' }}>
      {/* Price pill */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: '12px', padding: '8px 12px', minWidth: 90 }}>
        <span style={{ fontSize: '10px', color: 'var(--ft-text-tertiary)', fontWeight: 700, textTransform: 'uppercase' }}>{selectedPackage?.name ?? 'Price'}</span>
        <span style={{ fontSize: '16px', fontWeight: 900, color: 'var(--ft-text)' }}>{format(displayPrice, currency)}</span>
      </div>

      {/* CTA */}
      <Link
        href={checkoutHref}
        style={{ flex: 1, display: 'block', background: 'var(--ft-action-gradient)', borderRadius: '12px', padding: '14px', textAlign: 'center', fontWeight: 800, fontSize: '15px', color: '#fff', textDecoration: 'none', boxShadow: '0 4px 20px rgba(56,189,248,0.25)' }}
      >
        {selectedPackage ? `Book ${selectedPackage.name} — ${format(displayPrice, currency)}` : `Book Now — ${format(displayPrice, currency)}`}
      </Link>
    </div>
  )
}

// ─── Loading skeleton ─────────────────────────────────────────────────────────

function LoadingSkeleton() {
  const pulse: React.CSSProperties = { background: 'linear-gradient(90deg,var(--ft-surface) 25%,var(--sd-skeleton-mid) 50%,var(--ft-surface) 75%)', backgroundSize: '200% 100%', animation: 'shimmer 1.4s infinite', borderRadius: '8px' }
  return (
    <div className="sd-loading-skeleton" style={{ minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', paddingTop: 64 }}>
      <style>{`
        .sd-loading-skeleton { --sd-skeleton-mid: #273548; }
        [data-theme="light"] .sd-loading-skeleton { --sd-skeleton-mid: var(--ft-border-strong); }
        @keyframes shimmer { 0% { background-position: 200% 0 } 100% { background-position: -200% 0 } }
      `}</style>
      <div style={{ maxWidth: '1100px', margin: '0 auto', padding: '16px' }}>
        <div style={{ ...pulse, height: 12, width: 200, marginBottom: 24 }} />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 340px', gap: 24 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ ...pulse, height: 28, width: '80%' }} />
            <div style={{ ...pulse, height: 16, width: '40%' }} />
            <div style={{ ...pulse, height: 280, borderRadius: 14 }} />
            <div style={{ ...pulse, height: 120, borderRadius: 14 }} />
          </div>
          <div style={{ ...pulse, height: 300, borderRadius: 16 }} />
        </div>
      </div>
    </div>
  )
}

// ─── Not Found ────────────────────────────────────────────────────────────────

function NotFound() {
  return (
    <div style={{ minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', paddingTop: 64, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 16, padding: '104px 24px 0' }}>
      <div style={{ fontSize: 64 }}>🔍</div>
      <h1 style={{ fontSize: '1.5rem', fontWeight: 800, margin: 0 }}>Service Not Found</h1>
      <p style={{ color: 'var(--ft-text-tertiary)', margin: 0 }}>This listing doesn't exist or has been removed.</p>
      <Link href="/services" style={{ background: 'var(--ft-accent)', color: 'var(--ft-bg)', borderRadius: 10, padding: '10px 20px', fontWeight: 700, fontSize: '14px', textDecoration: 'none' }}>
        ← Browse Services
      </Link>
    </div>
  )
}

function ServiceLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div style={{ minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', padding: '104px 24px 24px', display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 14, textAlign: 'center' }}>
      <div style={{ fontSize: 48 }}>⚠️</div>
      <h1 style={{ fontSize: '1.35rem', fontWeight: 800, margin: 0 }}>Couldn’t load this service</h1>
      <p role="status" style={{ color: 'var(--ft-text-tertiary)', margin: 0, maxWidth: 420 }}>{message}</p>
      <button onClick={onRetry} style={{ border: 0, borderRadius: 10, padding: '10px 18px', background: 'var(--ft-accent)', color: 'var(--ft-bg)', fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit' }}>
        Try again
      </button>
      <Link href="/services" style={{ color: 'var(--ft-text-secondary)', textDecoration: 'none', fontSize: 14 }}>Browse Services</Link>
    </div>
  )
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function ServiceDetailPage() {
  const params = useParams()
  const router = useRouter()
  const id = typeof params.id === 'string' ? params.id : ''
  const { messageSeller, msgLoading } = useMessageSeller()

  const [svc, setSvc] = useState<ServiceListing | null>(null)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  // reviews/reviewsAvg/reviewsLoading removed — ReviewsSection component handles display
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [isAdmin, setIsAdmin] = useState(false)
  const [selectedPackageKey, setSelectedPackageKey] = useState<ServicePackageKey | null>(null)
  const [showDeleteModal, setShowDeleteModal] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    const sb = createClient();
    (async () => {
      try {
        const { data: { user } } = await sb.auth.getUser()
        if (!user) return
        setCurrentUserId(user.id)
        const { data: profile } = await sb.from('profiles').select('role').eq('id', user.id).single()
        if (profile?.role === 'admin') setIsAdmin(true)
      } finally {
        setAuthChecked(true)
      }
    })()
  }, [])

  async function handleDelete() {
    if (!id) return
    setDeleting(true)
    try {
      const res = await fetch(`/api/listings/${id}`, { method: 'DELETE' })
      if (res.ok) router.push('/services')
    } finally {
      setDeleting(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), 10_000)

    setLoading(true)
    setNotFound(false)
    setLoadError(null)
    setSvc(null)

    if (!id) {
      setNotFound(true)
      setLoading(false)
      window.clearTimeout(timeoutId)
      return () => { cancelled = true }
    }

    const load = async () => {
      try {
        const requestedPackageKey = new URLSearchParams(window.location.search).get('package')
        const response = await fetch(`/api/services/marketplace/${encodeURIComponent(id)}`, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        })
        const payload = await response.json().catch(() => null) as { service?: Record<string, unknown>; error?: string } | null

        if (response.status === 404) {
          if (!cancelled) setNotFound(true)
          return
        }
        if (!response.ok) {
          throw new Error(response.status === 504
            ? 'This service is taking longer than usual to load. Please try again.'
            : payload?.error || 'We could not load this service. Please try again.')
        }

        const raw = payload?.service
        if (!raw || typeof raw !== 'object') {
          throw new Error('The service response was incomplete. Please try again.')
        }

        const sellerRaw = raw.seller as Record<string, unknown> | null
        const packageOptions = normalizeServicePackages(raw.packages)
        const packageSelection = resolveServicePackageSelection(raw.packages, requestedPackageKey)
        const selectedPackage = packageSelection.valid
          ? packageSelection.selected
          : resolveServicePackageSelection(raw.packages).selected
        if (!cancelled) {
          setSelectedPackageKey(selectedPackage?.key ?? null)
          setSvc({
            id: String(raw.id ?? id),
            title: String(raw.title ?? ''),
            description: String(raw.description ?? ''),
            price: Number(raw.price ?? 0),
            price_eur: raw.price_eur == null ? null : Number(raw.price_eur),
            packages: packageOptions,
            currency: 'EUR',
            service_mode: raw.service_mode as ServiceListing['service_mode'],
            tags: Array.isArray(raw.tags) ? raw.tags as string[] : null,
            location: typeof raw.location === 'string' ? raw.location : null,
            images: Array.isArray(raw.images) ? raw.images as string[] : null,
            category_id: typeof raw.category_id === 'string' ? raw.category_id : null,
            category: typeof raw.category === 'string' ? raw.category : null,
            delivery_types: Array.isArray(raw.delivery_types) ? raw.delivery_types as string[] : null,
            quality_score: raw.quality_score == null ? null : Number(raw.quality_score),
            avg_rating: raw.avg_rating == null ? null : Number(raw.avg_rating),
            review_count: raw.review_count == null ? null : Number(raw.review_count),
            seller: {
              id: typeof sellerRaw?.id === 'string' ? sellerRaw.id : '',
              full_name: typeof sellerRaw?.full_name === 'string' ? sellerRaw.full_name : 'FreeTrust Member',
              avatar_url: typeof sellerRaw?.avatar_url === 'string' ? sellerRaw.avatar_url : null,
              bio: typeof sellerRaw?.bio === 'string' ? sellerRaw.bio : null,
              location: typeof sellerRaw?.location === 'string' ? sellerRaw.location : null,
            },
          })
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(controller.signal.aborted
            ? 'This service is taking longer than usual to load. Please try again.'
            : error instanceof Error ? error.message : 'We could not load this service. Please try again.')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void load()
    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
      controller.abort()
    }
  }, [id, loadAttempt])

  useEffect(() => {
    if (!authChecked) return
    if (!svc?.id || !svc.seller?.id) return
    if (currentUserId === svc.seller.id || isAdmin) return
    trackEventOnce(`service_view:${svc.id}`, {
      userId: svc.seller.id,
      eventType: 'service_view',
      entityType: 'service',
      entityId: svc.id,
      metadata: { title: svc.title },
    })
  }, [authChecked, currentUserId, isAdmin, svc?.id, svc?.seller?.id, svc?.title])

  if (loading) return <LoadingSkeleton />
  if (loadError) return <ServiceLoadError message={loadError} onRetry={() => setLoadAttempt(attempt => attempt + 1)} />
  if (notFound || !svc) return <NotFound />

  const catInfo = ALL_CATEGORIES.find(c => c.id === svc.category_id)
    ?? ALL_CATEGORIES.find(c => c.label === svc.category)
  const reviewCount = svc.review_count ?? 0
  const rating = reviewCount > 0 ? svc.avg_rating : null
  const images = svc.images ?? []
  const tags = svc.tags ?? []
  const mode = svc.service_mode

  const card: React.CSSProperties = { background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: '14px', padding: '20px' }

  const isOwner = svc ? (isAdmin || currentUserId === svc.seller.id) : false

  return (
      <div className="ft-service-detail-page" style={{ minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontFamily: 'system-ui, sans-serif', paddingTop: 64 }}>
      {showDeleteModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 9000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 16px' }}>
          <div style={{ background: 'var(--ft-surface)', border: '1px solid #ef4444', borderRadius: 14, padding: '1.5rem', maxWidth: 420, width: '100%', boxShadow: '0 20px 60px rgba(0,0,0,0.5)' }}>
            <div style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--ft-text)', marginBottom: '0.5rem' }}>Delete service?</div>
            <div style={{ fontSize: '0.85rem', color: 'var(--ft-text-secondary)', marginBottom: '1.25rem' }}>
              &ldquo;{svc?.title}&rdquo; will be permanently deleted and cannot be recovered.
            </div>
            <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
              <button onClick={() => setShowDeleteModal(false)} disabled={deleting}
                style={{ padding: '0.5rem 1rem', borderRadius: 8, border: '1px solid var(--ft-border-strong)', background: 'transparent', color: 'var(--ft-text-secondary)', cursor: 'pointer', fontFamily: 'inherit', fontSize: '0.85rem' }}>
                Cancel
              </button>
              <button onClick={handleDelete} disabled={deleting}
                style={{ padding: '0.5rem 1rem', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', cursor: deleting ? 'wait' : 'pointer', fontFamily: 'inherit', fontSize: '0.85rem', fontWeight: 700 }}>
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
      <style>{`
        .ft-service-detail-page { --sd-package-option-bg: rgba(15,23,42,0.28); }
        [data-theme="light"] .ft-service-detail-page { --sd-package-option-bg: var(--ft-control-bg); }
        .sd-grid { display: grid; grid-template-columns: 1fr 340px; gap: 24px; align-items: start; }
        .sd-right { position: sticky; top: 112px; }
        @media (max-width: 768px) {
          .sd-grid { grid-template-columns: 1fr; }
          .sd-right { position: static; display: none !important; }
          .sd-mobile-pkg { display: block !important; }
          .sd-mobile-bar { display: flex !important; }
          .sd-main { padding-bottom: 180px !important; }
        }
        @media (min-width: 769px) {
          .sd-mobile-pkg { display: none !important; }
          .sd-mobile-bar { display: none !important; }
        }
        @keyframes shimmer { 0% { background-position: 200% 0 } 100% { background-position: -200% 0 } }
      `}</style>

      <div style={{ maxWidth: '1100px', margin: '0 auto', padding: '16px 16px 80px' }} className="sd-main">

        {/* Breadcrumb */}
        <nav style={{ fontSize: '12px', color: 'var(--ft-text-faint)', marginBottom: '16px', display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
          <button onClick={() => router.back()} style={{ background: 'none', border: 'none', color: 'var(--ft-text-tertiary)', cursor: 'pointer', padding: 0, fontSize: '12px', fontFamily: 'inherit' }}>← Back</button>
          <span>·</span>
          <Link href="/services" style={{ color: 'var(--ft-text-tertiary)', textDecoration: 'none' }}>Services</Link>
          {catInfo && <><span>›</span><span style={{ color: 'var(--ft-text-secondary)' }}>{catInfo.icon} {catInfo.label}</span></>}
          {isOwner && (
            <div style={{ marginLeft: 'auto', display: 'flex', gap: '6px' }}>
              <Link href={`/products/${id}/edit`} style={{ background: 'rgba(139,92,246,0.15)', border: '1px solid rgba(139,92,246,0.35)', color: '#8b5cf6', padding: '4px 12px', borderRadius: 999, fontSize: '12px', fontWeight: 700, textDecoration: 'none', display: 'flex', alignItems: 'center', gap: 4 }}>
                ✏️ Edit
              </Link>
              <button onClick={() => setShowDeleteModal(true)}
                style={{ background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', color: '#ef4444', padding: '4px 12px', borderRadius: 999, fontSize: '12px', fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' }}>
                🗑 Delete
              </button>
            </div>
          )}
        </nav>

        {/* Mobile: book card at top */}
        <div className="sd-mobile-pkg" style={{ marginBottom: '20px' }}>
          <BookCard svc={svc} selectedPackageKey={selectedPackageKey} onSelectPackage={setSelectedPackageKey} />
        </div>

        <div className="sd-grid">

          {/* ── Left / main column ── */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>

            {/* Title + rating */}
            <div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' }}>
                {catInfo && (
                  <span style={{ fontSize: '11px', fontWeight: 700, background: 'rgba(56,189,248,0.1)', color: 'var(--ft-accent)', padding: '3px 10px', borderRadius: '20px' }}>
                    {catInfo.icon} {catInfo.label}
                  </span>
                )}
                {mode && (
                  <span style={{ fontSize: '11px', fontWeight: 700, background: mode === 'online' ? 'rgba(56,189,248,0.08)' : 'rgba(52,211,153,0.08)', color: mode === 'online' ? 'var(--ft-accent)' : 'var(--ft-success-text)', padding: '3px 10px', borderRadius: '20px' }}>
                    {mode === 'online' ? '💻 Online' : mode === 'offline' ? '📍 Local' : '🌐 Online & Local'}
                  </span>
                )}
                {svc.location && (
                  <span style={{ fontSize: '11px', color: 'var(--ft-text-tertiary)', padding: '3px 10px', borderRadius: '20px', background: 'var(--ft-surface)' }}>
                    📍 {svc.location}
                  </span>
                )}
              </div>
              <h1 style={{ fontSize: 'clamp(17px,4vw,22px)', fontWeight: 800, lineHeight: 1.3, margin: '0 0 10px' }}>{svc.title}</h1>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '13px', color: 'var(--ft-text-secondary)' }}>
                  {rating != null ? (
                    <>
                      <Stars rating={rating} />
                      <strong style={{ color: 'var(--ft-warning-text)' }}>{rating.toFixed(1)}</strong>
                      <span>({reviewCount} {reviewCount === 1 ? 'review' : 'reviews'})</span>
                    </>
                  ) : (
                    <span style={{ color: 'var(--ft-text-tertiary)' }}>No reviews yet</span>
                  )}
                  <ListingQualityBadge
                    qualityScore={svc.quality_score}
                    avgRating={svc.avg_rating}
                    reviewCount={svc.review_count}
                    compact
                  />
                </div>
            </div>

            {/* Seller mini row */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: '12px', padding: '12px' }}>
              <Avatar url={svc.seller.avatar_url} name={svc.seller.full_name || 'Seller'} size={40} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <Link href={`/profile?id=${svc.seller.id}`} style={{ fontSize: '13px', fontWeight: 700, color: 'var(--ft-text)', textDecoration: 'none' }}>
                    {svc.seller.full_name || 'FreeTrust Member'}
                  </Link>
                  <span style={{ fontSize: '10px', fontWeight: 700, color: 'var(--ft-accent)', background: 'rgba(56,189,248,0.1)', padding: '2px 7px', borderRadius: 999 }}>Verified Seller</span>
                </div>
                {svc.seller.location && (
                  <div style={{ fontSize: '11px', color: 'var(--ft-text-tertiary)', marginTop: '2px' }}>
                    📍 {svc.seller.location}
                  </div>
                )}
              </div>
              <Link href="/ai" style={{ fontSize: '12px', fontWeight: 700, color: 'var(--ft-accent)', background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: '8px', padding: '7px 12px', textDecoration: 'none', whiteSpace: 'nowrap', flexShrink: 0 }}>
                🤖 AI Agent
              </Link>
            </div>

            {/* Cover image */}
            {images[0] ? (
              <div style={{ borderRadius: '14px', overflow: 'hidden', border: '1px solid var(--ft-border-strong)', background: 'var(--ft-surface)' }}>
                <img src={images[0]} alt={svc.title} style={{ width: '100%', maxHeight: '340px', objectFit: 'cover', display: 'block' }} />
              </div>
            ) : (
              <div style={{ borderRadius: '14px', overflow: 'hidden', border: '1px solid var(--ft-border-strong)', background: 'linear-gradient(135deg,var(--ft-surface),var(--ft-bg))', height: '220px', display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '48px', opacity: 0.4 }}>🎯</div>
                <div style={{ fontSize: '12px', color: 'var(--ft-text-faint)' }}>No preview image yet</div>
              </div>
            )}

            {/* Description */}
            <div style={card}>
              <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--ft-text)', marginBottom: '10px' }}>About This Service</div>
              <p style={{ fontSize: '13px', color: 'var(--ft-text-secondary)', lineHeight: 1.75, whiteSpace: 'pre-wrap', margin: 0 }}>{svc.description}</p>
            </div>

            {/* Tags */}
            {tags.length > 0 && (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {tags.map(t => (
                  <Link key={t} href={`/search?q=${encodeURIComponent(t)}`} style={{ background: 'rgba(148,163,184,0.08)', border: '1px solid var(--ft-border-strong)', borderRadius: '20px', padding: '4px 12px', fontSize: '12px', color: 'var(--ft-text-tertiary)', textDecoration: 'none' }}>
                    #{t}
                  </Link>
                ))}
              </div>
            )}

            {/* Seller full card */}
            <div style={card}>
              <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--ft-text)', marginBottom: '14px' }}>About the Seller</div>
              <div style={{ display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '12px' }}>
                <Avatar url={svc.seller.avatar_url} name={svc.seller.full_name || 'Seller'} size={52} />
                <div>
                  <Link href={`/profile?id=${svc.seller.id}`} style={{ fontSize: '15px', fontWeight: 700, color: 'var(--ft-text)', textDecoration: 'none', display: 'block' }}>
                    {svc.seller.full_name || 'FreeTrust Member'}
                  </Link>
                  <div style={{ fontSize: '11px', color: 'var(--ft-accent)', fontWeight: 600 }}>Verified Seller</div>
                  {svc.seller.location && <div style={{ fontSize: '11px', color: 'var(--ft-text-tertiary)' }}>📍 {svc.seller.location}</div>}
                </div>
              </div>
              {svc.seller.bio && (
                <p style={{ fontSize: '12px', color: 'var(--ft-text-secondary)', lineHeight: 1.65, margin: '0 0 14px' }}>{svc.seller.bio}</p>
              )}
              <div style={{ display: 'flex', gap: '8px' }}>
                <Link href={`/profile?id=${svc.seller.id}`} style={{ flex: 1, display: 'block', padding: '9px', textAlign: 'center', border: '1px solid var(--ft-border-strong)', borderRadius: '10px', fontSize: '12px', fontWeight: 600, color: 'var(--ft-text-secondary)', textDecoration: 'none' }}>
                  View Profile
                </Link>
                {currentUserId !== svc.seller.id && (
                  <button
                    onClick={() => messageSeller(svc.seller.id, svc.title, svc.id)}
                    disabled={msgLoading}
                    style={{ flex: 1, padding: '9px', textAlign: 'center', border: '1px solid rgba(56,189,248,0.3)', borderRadius: '10px', fontSize: '12px', fontWeight: 700, color: 'var(--ft-accent)', background: 'rgba(56,189,248,0.07)', cursor: 'pointer', fontFamily: 'inherit', opacity: msgLoading ? 0.6 : 1 }}
                  >
                    {msgLoading ? '...' : '💬 Message'}
                  </button>
                )}
              </div>
            </div>

            {/* Reviews Section */}
            <div style={card}>
              <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--ft-text)', marginBottom: '16px' }}>
                Reviews
              </div>
              <ReviewsSection
                listingId={id}
                revieweeId={svc.seller.id}
                canReview={!!currentUserId && currentUserId !== svc.seller.id}
              />
            </div>

            {/* Trust guarantee */}
            <div style={{ background: 'rgba(56,189,248,0.05)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: '12px', padding: '14px', fontSize: '12px', color: 'var(--ft-text-tertiary)', display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
              <span style={{ fontSize: '20px', flexShrink: 0 }}>🛡️</span>
              <div>
                <div style={{ fontWeight: 700, color: 'var(--ft-accent)', marginBottom: '3px', fontSize: '13px' }}>FreeTrust Guarantee</div>
                Your payment is held securely in escrow and only released when you confirm delivery. If something goes wrong, we step in and make it right.
              </div>
            </div>

          </div>

          {/* ── Right column (desktop only) ── */}
          <div className="sd-right" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <BookCard svc={svc} selectedPackageKey={selectedPackageKey} onSelectPackage={setSelectedPackageKey} />

            {/* Trust badge desktop */}
            <div style={{ background: 'rgba(56,189,248,0.05)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: '12px', padding: '14px', fontSize: '12px', color: 'var(--ft-text-tertiary)', display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
              <span style={{ fontSize: '18px', flexShrink: 0 }}>🛡️</span>
              <div>
                <div style={{ fontWeight: 700, color: 'var(--ft-accent)', marginBottom: '2px' }}>FreeTrust Guarantee</div>
                Payment held securely. Released only on confirmed delivery.
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Mobile sticky bottom bar */}
      <div className="sd-mobile-bar" style={{ display: 'none' }}>
        <MobileStickyBar svc={svc} selectedPackageKey={selectedPackageKey} />
      </div>
    </div>
  )
}
