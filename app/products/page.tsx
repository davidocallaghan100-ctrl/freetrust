'use client'
import React, { useState, useEffect, Suspense, useMemo, useRef } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { loadStripe, type Stripe, type StripeElements, type StripePaymentElement } from '@stripe/stripe-js'
import { createClient } from '@/lib/supabase/client'
import { useCurrency, type CurrencyCode } from '@/context/CurrencyContext'
import LocationFilter from '@/components/location/LocationFilter'
import LocationBadge from '@/components/location/LocationBadge'
import PriceDisplay from '@/components/currency/PriceDisplay'
import { EMPTY_LOCATION, haversineKm, type StructuredLocation, type RadiusValue } from '@/lib/geo'
import { buildCountryOptions } from '@/lib/countries'
import ListingQualityBadge from '@/components/marketplace/ListingQualityBadge'
import FindOnlineTab from '@/components/marketplace/FindOnlineTab'
import { PRODUCT_CATEGORIES, PRODUCTS_INITIAL_DISPLAY, PRODUCTS_LOAD_MORE_BATCH, categoryMeta, isExternalDigitalCategory, normaliseExternalCategory } from '@/lib/externalProductCategories'
import { useBasket, type BasketItem } from '@/context/BasketContext'
import { formatEuroFromCents } from '@/lib/checkoutConfig'
import { MARKETPLACE_FEE_COPY } from '@/lib/fees/config'
import { useNativePlatform } from '@/lib/nativeApp'
import { isAffiliateTrackingEnabled, stripFreetrustReferralParams, toAffiliateUrl } from '@/lib/skimlinks'

let stripePromise: Promise<Stripe | null> | null = null

function getStripePromise() {
  if (typeof window === 'undefined') return null
  const key = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
  if (!key || !key.startsWith('pk_')) return null
  if (!stripePromise) stripePromise = loadStripe(key)
  return stripePromise
}

function DeleteModal({ title, onConfirm, onCancel, deleting }: {
  title: string; onConfirm: () => void; onCancel: () => void; deleting: boolean
}) {
  const t = useTranslations('productsPage')
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 9000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 16px' }}>
      <div style={{ background: 'var(--ft-surface)', border: '1px solid #ef4444', borderRadius: 14, padding: '1.5rem', maxWidth: 420, width: '100%', boxShadow: '0 20px 60px rgba(0,0,0,0.5)' }}>
        <div style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--ft-text)', marginBottom: '0.5rem' }}>{t('delete.title')}</div>
        <div style={{ fontSize: '0.85rem', color: 'var(--ft-text-secondary)', marginBottom: '1.25rem' }}>
          {t('delete.body', { title })}
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
          <button onClick={onCancel} disabled={deleting}
            style={{ padding: '0.5rem 1rem', borderRadius: 8, border: '1px solid var(--ft-border-strong)', background: 'transparent', color: 'var(--ft-text-secondary)', cursor: 'pointer', fontFamily: 'inherit', fontSize: '0.85rem' }}>
            {t('common.cancel')}
          </button>
          <button onClick={onConfirm} disabled={deleting}
            style={{ padding: '0.5rem 1rem', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', cursor: deleting ? 'wait' : 'pointer', fontFamily: 'inherit', fontSize: '0.85rem', fontWeight: 700 }}>
            {deleting ? t('common.deleting') : t('common.delete')}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Types ────────────────────────────────────────────────────────────────────
interface Product {
  id: string
  title: string
  description: string
  price: number
  currency: string
  category: string
  type: 'digital' | 'physical'
  image?: string
  imageGradient?: string
  seller_name: string
  seller_avatar?: string
  seller_id?: string | null
  seller_verified?: boolean
  rating: number
  review_count: number
  free_shipping?: boolean
  delivery?: string
  wishlist?: boolean
  quality_score?: number | null
  // ── Globalisation fields ───────────────────────────────────────────────
  country?: string | null
  city?: string | null
  latitude?: number | null
  longitude?: number | null
  location_label?: string | null
  price_eur?: number | null
  distance_km?: number | null
  delivery_scope?: string | null
  delivery_origin_lat?: number | null
  delivery_origin_lng?: number | null
  delivery_radius_km?: number | null
}

interface ExternalProduct {
  id: string
  title: string
  price: string | null
  price_eur: number | null
  currency: string | null
  retailer_name: string
  retailer_url: string
  thumbnail: string | null
  rating: number | null
  review_count: number | null
  category: string
  subcategory: string | null
  is_trending: boolean
  click_count: number
  source?: string | null
  availability_country?: string | null
  availability_label?: string | null
  location_precision?: 'country' | 'none'
}

// ─── Category data ────────────────────────────────────────────────────────────
const ALL_CATEGORIES = [{ id: 'all', label: 'All', icon: '🌐' }, ...PRODUCT_CATEGORIES]

const SORT_OPTIONS = ['Newest', 'Top Rated', 'Popular', 'Price: Low', 'Price: High']

// ─── Category gradients ───────────────────────────────────────────────────────
const CAT_GRAD: Record<string, string> = {
  electronics:   'linear-gradient(135deg,#06b6d4,#0284c7)',
  'computer-accessories': 'linear-gradient(135deg,#0ea5e9,#2563eb)',
  laptops:       'linear-gradient(135deg,var(--ft-accent),#1d4ed8)',
  tablets:       'linear-gradient(135deg,#22d3ee,#4338ca)',
  headphones:    'linear-gradient(135deg,#14b8a6,#0f766e)',
  speakers:      'linear-gradient(135deg,#0ea5e9,#7c3aed)',
  'smart-home':   'linear-gradient(135deg,#0f766e,#164e63)',
  energy:        'linear-gradient(135deg,#22c55e,#0f766e)',
  'art-printed-products': 'linear-gradient(135deg,#f472b6,#db2777)',
  music:         'linear-gradient(135deg,#a78bfa,#7c3aed)',
  'fashion-him': 'linear-gradient(135deg,var(--ft-accent),#4338ca)',
  'fashion-her': 'linear-gradient(135deg,#f472b6,#7c3aed)',
  appliances:    'linear-gradient(135deg,var(--ft-text-secondary),#0f766e)',
  'bulk-buy':    'linear-gradient(135deg,#f59e0b,#92400e)',
  cleaning:      'linear-gradient(135deg,#67e8f9,#0f766e)',
  cooking:       'linear-gradient(135deg,#fb923c,#dc2626)',
  cooling:       'linear-gradient(135deg,#bae6fd,#0284c7)',
  diy:           'linear-gradient(135deg,#f97316,#7c2d12)',
  gaming:        'linear-gradient(135deg,#a855f7,#4c1d95)',
  jewellery:     'linear-gradient(135deg,#f9a8d4,#a855f7)',
  kitchen:       'linear-gradient(135deg,#fb923c,#be123c)',
  lighting:      'linear-gradient(135deg,#fde047,#f59e0b)',
  'mobile-phone':'linear-gradient(135deg,#22d3ee,#2563eb)',
  office:        'linear-gradient(135deg,var(--ft-text-tertiary),var(--ft-surface))',
  tv:            'linear-gradient(135deg,var(--ft-accent),var(--ft-bg))',
  shoes:         'linear-gradient(135deg,#34d399,#0891b2)',
  'shoes-her':   'linear-gradient(135deg,#f472b6,#be185d)',
  'shoes-him':   'linear-gradient(135deg,var(--ft-accent),#1e40af)',
  plants:        'linear-gradient(135deg,#86efac,#15803d)',
  'online-courses': 'linear-gradient(135deg,#60a5fa,#7c3aed)',
  clothing:      'linear-gradient(135deg,#fb7185,#be185d)',
  'home-living': 'linear-gradient(135deg,#0f766e,#164e63)',
  furniture:     'linear-gradient(135deg,#92400e,#78350f)',
  'sports-outdoor': 'linear-gradient(135deg,#22c55e,#15803d)',
  outdoor:       'linear-gradient(135deg,#65a30d,#166534)',
  'fitness-equipment': 'linear-gradient(135deg,#ef4444,#7f1d1d)',
  books:         'linear-gradient(135deg,#fbbf24,#d97706)',
  beauty:        'linear-gradient(135deg,#f9a8d4,#ec4899)',
  'toys-kids':   'linear-gradient(135deg,#fde047,#f97316)',
  'food-grocery': 'linear-gradient(135deg,#86efac,#16a34a)',
  gardening:     'linear-gradient(135deg,#84cc16,#15803d)',
  pets:          'linear-gradient(135deg,#fb923c,#92400e)',
  'digital-products': 'linear-gradient(135deg,#818cf8,#4338ca)',
  business:      'linear-gradient(135deg,var(--ft-text-tertiary),var(--ft-border-strong))',
  'hardware-tools': 'linear-gradient(135deg,#f97316,#92400e)',
  'construction-supplies': 'linear-gradient(135deg,#f59e0b,#854d0e)',
  'travel-luggage': 'linear-gradient(135deg,var(--ft-accent),#0f766e)',
}


// ─── Star rating ──────────────────────────────────────────────────────────────
function Stars({ rating }: { rating: number }) {
  return (
    <span>
      {[1,2,3,4,5].map(i => (
        <span key={i} style={{ color: i <= Math.round(rating) ? '#fbbf24' : 'var(--ft-border-strong)', fontSize: '0.7rem' }}>★</span>
      ))}
    </span>
  )
}

// ─── Product card ─────────────────────────────────────────────────────────────
function ProductCard({ p, wishlist, onWishlist, isOwner, onDelete, inBasket, addingToBasket, onAddToBasket, onOpen, onOpenSeller }: {
  p: Product
  wishlist: Set<string>
  onWishlist: (id: string) => void
  isOwner?: boolean
  onDelete?: (id: string, title: string) => void
  inBasket?: boolean
  addingToBasket?: boolean
  onAddToBasket?: (id: string) => void
  onOpen: (id: string) => void
  onOpenSeller: (sellerId: string) => void
}) {
  const { format } = useCurrency()
  const t = useTranslations('productsPage')
  const gradient = p.image ? undefined : (CAT_GRAD[p.category] ?? 'linear-gradient(135deg,var(--ft-border-strong),var(--ft-surface))')

  return (
    <div className="ft-product-card" style={{ background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.08)', borderRadius: 14, overflow: 'hidden', display: 'flex', flexDirection: 'column', transition: 'transform 0.15s, box-shadow 0.15s' }}
      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.transform='translateY(-3px)'; (e.currentTarget as HTMLElement).style.boxShadow='0 8px 32px rgba(56,189,248,0.18)' }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.transform=''; (e.currentTarget as HTMLElement).style.boxShadow='' }}>

      {/* Clickable image + title area */}
      <Link href={`/products/${p.id}`} onClick={e => { e.preventDefault(); onOpen(p.id) }} style={{ textDecoration: 'none', display: 'block' }}>
        {/* Image / gradient */}
        <div className="ft-product-image-frame" style={{ position: 'relative', height: 160, background: p.image ? undefined : gradient, flexShrink: 0 }}>
          {p.image && <img className="ft-product-image" src={p.image} alt={p.title} style={{ width: '100%', height: '100%', objectFit: 'contain', background: 'var(--ft-bg)' }} />}

          <div className="ft-product-price-badge" aria-label={t('card.productPrice')}>
            <PriceDisplay
              amountEur={(p.price_eur && p.price_eur > 0) ? p.price_eur : p.price}
              sourceCode={(p.currency || 'EUR') as CurrencyCode}
              sourceAmount={p.price}
              size="sm"
              layout="stacked"
            />
          </div>

          {/* Wishlist — top left. Keep product photos free of category/type overlay tags. */}
          <div className="ft-product-wishlist-control" style={{ position: 'absolute', top: 8, left: 8, display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              onClick={e => { e.preventDefault(); e.stopPropagation(); onWishlist(p.id) }}
              style={{ background: 'rgba(15,23,42,0.8)', border: 'none', borderRadius: '50%', width: 28, height: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: '0.85rem', flexShrink: 0 }}>
              {wishlist.has(p.id) ? '❤️' : '🤍'}
            </button>
          </div>
        </div>

        {/* Title + description */}
        <div style={{ padding: '0.85rem 0.85rem 0', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
          <div style={{ fontSize: '0.92rem', fontWeight: 800, color: 'var(--ft-text)', lineHeight: 1.25 }}>{p.title}</div>
          <p className="ft-product-card-description" style={{ fontSize: '0.75rem', color: 'var(--ft-text-tertiary)', lineHeight: 1.5, margin: 0, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>{p.description}</p>
          {(p.location_label || p.distance_km != null) && (
            <div>
              <LocationBadge label={p.location_label ?? null} distanceKm={p.distance_km ?? null} compact />
            </div>
          )}
        </div>
      </Link>

      {/* Body (non-link) */}
      <div style={{ padding: '0.4rem 0.85rem 0.85rem', flex: 1, display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
        {/* Rating + quality badge */}
        <div className="ft-product-card-rating" style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', flexWrap: 'wrap' }}>
          <>
            <Stars rating={p.rating} />
            <span style={{ fontSize: '0.72rem', color: 'var(--ft-text-secondary)' }}>{p.rating.toFixed(1)} ({p.review_count})</span>
          </>
          {p.quality_score != null && p.quality_score >= 40 && (
            <ListingQualityBadge qualityScore={p.quality_score} compact />
          )}
        </div>

        {/* Seller row */}
        <div className="ft-product-card-seller-row" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', paddingTop: '0.25rem', borderTop: '1px solid rgba(56,189,248,0.06)' }}>
          {p.seller_id
            ? <Link href={`/profile?id=${p.seller_id}`} onClick={e => { e.preventDefault(); e.stopPropagation(); if (p.seller_id) onOpenSeller(p.seller_id) }} style={{ flexShrink: 0, display: 'block' }}>
                {p.seller_avatar
                  ? <img className="ft-product-seller-avatar" src={p.seller_avatar} alt={p.seller_name} style={{ width: 20, height: 20, borderRadius: '50%', objectFit: 'cover', display: 'block' }} />
                  : <div style={{ width: 20, height: 20, borderRadius: '50%', background: 'var(--ft-border-strong)', display: 'block' }} />
                }
              </Link>
            : p.seller_avatar
              ? <img className="ft-product-seller-avatar" src={p.seller_avatar} alt={p.seller_name} style={{ width: 20, height: 20, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
              : <div style={{ width: 20, height: 20, borderRadius: '50%', background: 'var(--ft-border-strong)', flexShrink: 0 }} />
          }
          {p.seller_id
            ? <Link href={`/profile?id=${p.seller_id}`} onClick={e => { e.preventDefault(); e.stopPropagation(); if (p.seller_id) onOpenSeller(p.seller_id) }} style={{ fontSize: '0.72rem', color: 'var(--ft-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, textDecoration: 'none' }}>{p.seller_name}</Link>
            : <span style={{ fontSize: '0.72rem', color: 'var(--ft-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{p.seller_name}</span>
          }
          {p.seller_verified && <span style={{ fontSize: '0.62rem', color: 'var(--ft-accent)', flexShrink: 0 }}>✓</span>}
        </div>

        {/* Delivery info */}
        <div className="ft-product-card-delivery" style={{ fontSize: '0.7rem', color: p.type === 'digital' ? '#34d399' : 'var(--ft-text-tertiary)', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
          <span>{p.type === 'digital' ? '⚡' : '📦'}</span>
          <span>{p.delivery ?? (p.type === 'digital' ? t('card.instantDownload') : t('card.standardDelivery'))}</span>
          {p.free_shipping && <span style={{ marginLeft: 2, color: '#34d399', fontWeight: 700 }}>· {t('card.freeShipping')}</span>}
        </div>

        {/* CTA */}
        <div className="ft-product-card-actions" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: 'auto', paddingTop: '0.5rem' }}>
           <div className="ft-product-card-cta-row" style={{ marginLeft: 'auto', display: 'flex', gap: '0.35rem' }}>
            {onAddToBasket && (
              <button
                className="ft-product-card-basket-btn"
                onClick={e => { e.preventDefault(); e.stopPropagation(); onAddToBasket(p.id) }}
                disabled={addingToBasket || inBasket}
                style={{ background: inBasket ? 'rgba(52,211,153,0.12)' : 'rgba(0,194,203,0.12)', border: `1px solid ${inBasket ? 'rgba(52,211,153,0.35)' : 'rgba(0,194,203,0.35)'}`, borderRadius: 8, padding: '0.45rem 0.7rem', fontSize: '0.75rem', color: inBasket ? '#34d399' : '#00c2cb', cursor: addingToBasket || inBasket ? 'default' : 'pointer', minHeight: 36, fontWeight: 800 }}>
                {addingToBasket ? '…' : inBasket ? '✓' : '+'}
              </button>
            )}
            <Link
              className="ft-product-card-view-link"
              href={`/products/${p.id}`}
              onClick={e => { e.preventDefault(); e.stopPropagation(); onOpen(p.id) }}
              style={{ background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', border: 'none', borderRadius: 8, padding: '0.45rem 0.9rem', fontSize: '0.75rem', fontWeight: 700, color: '#fff', cursor: 'pointer', minHeight: 36, display: 'flex', alignItems: 'center', textDecoration: 'none' }}>
              {t('common.view')}
            </Link>
            <button
              className="ft-product-card-share-btn"
              onClick={e => { e.stopPropagation(); if (navigator.share) { navigator.share({ title: p.title, url: `${window.location.origin}/products/${p.id}` }) } else { navigator.clipboard.writeText(`${window.location.origin}/products/${p.id}`) } }}
              style={{ background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 8, padding: '0.45rem 0.5rem', fontSize: '0.75rem', color: 'var(--ft-accent)', cursor: 'pointer', minHeight: 36 }}
              title={t('common.share')}>↗</button>
            {isOwner && onDelete && (
              <button
                onClick={e => { e.preventDefault(); e.stopPropagation(); onDelete(p.id, p.title) }}
                style={{ background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 8, padding: '0.45rem 0.5rem', fontSize: '0.75rem', color: '#ef4444', cursor: 'pointer', minHeight: 36 }}
                title={t('common.delete')}>🗑</button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function ExternalProductCard({ product, onClick, inBasket, addingToBasket, onSaveToBasket }: {
  product: ExternalProduct
  onClick: (product: ExternalProduct) => void
  inBasket?: boolean
  addingToBasket?: boolean
  onSaveToBasket?: (product: ExternalProduct) => void
}) {
  const t = useTranslations('productsPage')
  const category = categoryMeta(product.category)
  const rating = typeof product.rating === 'number' ? Math.max(0, Math.min(5, Math.round(product.rating))) : 0

  return (
    <div className="ft-product-card ft-external-product-card" style={{
      background: '#111827',
      borderRadius: '12px',
      overflow: 'hidden',
      border: '1px solid var(--ft-surface)',
      position: 'relative',
      cursor: 'default',
      display: 'flex',
      flexDirection: 'column',
      minHeight: 320,
    }}>
      <div className="ft-product-image-frame" style={{ width: '100%', height: '160px', background: '#ffffff', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
        {product.thumbnail ? (
          <img className="ft-product-image" src={product.thumbnail} alt={product.title} style={{ width: '100%', height: '160px', objectFit: 'contain', background: '#ffffff' }} />
        ) : (
          <span style={{ fontSize: '2rem' }}>{category.icon}</span>
        )}
        <div className="ft-product-price-badge" aria-label={t('external.price')}>
          <span style={{ color: '#ffffff', fontWeight: 900, fontSize: 13, lineHeight: 1.1, whiteSpace: 'nowrap' }}>
            {product.price || (product.price_eur ? `€${product.price_eur.toFixed(2)}` : t('external.seePrice'))}
          </span>
        </div>
      </div>

      <div style={{ padding: '12px', display: 'flex', flexDirection: 'column', flex: 1 }}>
        <p style={{
          color: '#ffffff',
          fontSize: '14px',
          fontWeight: 600,
          margin: '0 0 6px 0',
          lineHeight: '1.4',
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
        }}>
          {product.title}
        </p>

        <p style={{ color: 'var(--ft-text-tertiary)', fontSize: '12px', margin: '0 0 10px 0' }}>
          {t('external.via', { retailer: product.retailer_name })}
        </p>

        {product.availability_label && (
          <p style={{ color: 'var(--ft-accent)', fontSize: '11px', margin: '0 0 10px 0', fontWeight: 700 }}>
            📍 {product.availability_label}
          </p>
        )}

        {product.rating ? (
          <p style={{ color: '#fbbf24', fontSize: '12px', margin: '0 0 10px 0' }}>
            {'★'.repeat(rating)} {product.rating} ({t('external.reviews', { count: product.review_count?.toLocaleString() ?? '0' })})
          </p>
        ) : <div style={{ height: 24 }} />}

        <p style={{ color: 'var(--ft-text-faint)', fontSize: '11px', margin: '0 0 10px 0' }}>
          ⚠ {t('external.notTrustCoinEligible')}
        </p>

        <div style={{ marginTop: 'auto', display: 'grid', gridTemplateColumns: '1fr', gap: 8 }}>
          {onSaveToBasket && (
            <button
              onClick={() => onSaveToBasket(product)}
              disabled={addingToBasket || inBasket}
              style={{
                width: '100%', padding: '10px',
                background: inBasket ? 'rgba(52,211,153,0.1)' : 'rgba(0,194,203,0.08)',
                border: `1px solid ${inBasket ? 'rgba(52,211,153,0.35)' : 'rgba(0,194,203,0.24)'}`,
                color: inBasket ? '#34d399' : '#00c2cb', borderRadius: '8px',
                fontWeight: 800, fontSize: '13px', cursor: addingToBasket || inBasket ? 'default' : 'pointer',
              }}
            >
              {addingToBasket ? t('external.saving') : inBasket ? t('external.saved') : t('external.save')}
            </button>
          )}
          <button
            onClick={() => onClick(product)}
            style={{
              width: '100%',
              padding: '10px',
              background: 'transparent',
              border: '1px solid #00c2cb',
              color: '#00c2cb',
              borderRadius: '8px',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
            }}
          >
            {t('common.view')}
          </button>
        </div>
      </div>
    </div>
  )
}

function RetailerModal({ product, onCancel, onContinue, opening }: {
  product: ExternalProduct
  onCancel: () => void
  onContinue: () => void
  opening: boolean
}) {
  const t = useTranslations('productsPage')
  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      zIndex: 9200, padding: '20px',
    }}>
      <div style={{
        background: '#111827', borderRadius: '16px',
        padding: '28px', maxWidth: '380px', width: '100%',
        border: '1px solid var(--ft-surface)',
      }}>
        <div style={{ fontSize: '32px', textAlign: 'center', marginBottom: '12px' }}>🏪</div>
        <h3 style={{ color: '#ffffff', textAlign: 'center', margin: '0 0 8px 0' }}>
          {t('retailerModal.title')}
        </h3>
        <p style={{ color: 'var(--ft-text-secondary)', textAlign: 'center', fontSize: '14px', margin: '0 0 20px 0', lineHeight: 1.5 }}>
          {t('retailerModal.viewingPrefix')} <strong style={{ color: '#fff' }}>{product.title}</strong> {t('retailerModal.on')} <strong style={{ color: '#fff' }}>{product.retailer_name}</strong>. {t('retailerModal.fulfilled')}
        </p>
        <div style={{
          background: 'var(--ft-surface)', borderRadius: '10px',
          padding: '12px', marginBottom: '20px', fontSize: '13px', color: 'var(--ft-text-tertiary)',
        }}>
          ⚠ {t('retailerModal.warning')}
        </div>
        <button
          onClick={onContinue}
          disabled={opening}
          style={{
            width: '100%', padding: '12px',
            background: '#00c2cb', color: '#000',
            border: 'none', borderRadius: '10px',
            fontWeight: 700, fontSize: '15px', cursor: opening ? 'wait' : 'pointer',
            marginBottom: '10px', opacity: opening ? 0.75 : 1,
          }}
        >
          {opening ? t('retailerModal.opening') : t('retailerModal.continue', { retailer: product.retailer_name })}
        </button>
        <button
          onClick={onCancel}
          style={{
            width: '100%', padding: '10px',
            background: 'transparent', color: 'var(--ft-text-tertiary)',
            border: 'none', fontSize: '14px', cursor: 'pointer',
          }}
        >
          {t('common.cancel')}
        </button>
      </div>
    </div>
  )
}

function BasketRow({ item, onQuantity, onRemove, onRetailer }: {
  item: BasketItem
  onQuantity: (itemId: string, quantity: number) => void
  onRemove: (itemId: string) => void
  onRetailer?: (item: BasketItem) => void
}) {
  const t = useTranslations('productsPage')
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '54px 1fr', gap: 10, padding: '12px 0', borderBottom: '1px solid rgba(148,163,184,0.12)' }}>
      <div style={{ width: 54, height: 54, borderRadius: 12, overflow: 'hidden', background: 'var(--ft-bg)', border: '1px solid rgba(148,163,184,0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {item.image ? <img src={item.image} alt={item.title} style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <span>{item.product_type === 'external' ? '🏪' : '📦'}</span>}
      </div>
      <div style={{ minWidth: 0 }}>
        <div style={{ color: '#f8fafc', fontSize: 13, fontWeight: 800, lineHeight: 1.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</div>
        <div style={{ color: 'var(--ft-text-secondary)', fontSize: 12, marginTop: 3 }}>{item.product_type === 'external' ? t('external.via', { retailer: item.retailer_name ?? t('basket.retailer') }) : t('basket.communityListing')}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 9, flexWrap: 'wrap' }}>
          <span style={{ color: '#00c2cb', fontSize: 13, fontWeight: 900 }}>{item.price_label}</span>
          {item.product_type === 'community' ? (
            <div style={{ display: 'flex', alignItems: 'center', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 999, overflow: 'hidden' }}>
              <button onClick={() => onQuantity(item.id, item.quantity - 1)} style={{ width: 28, height: 28, border: 'none', background: 'transparent', color: 'var(--ft-text-secondary)', cursor: 'pointer' }}>−</button>
              <span style={{ minWidth: 24, textAlign: 'center', color: '#f8fafc', fontSize: 12, fontWeight: 800 }}>{item.quantity}</span>
              <button onClick={() => onQuantity(item.id, item.quantity + 1)} style={{ width: 28, height: 28, border: 'none', background: 'transparent', color: 'var(--ft-text-secondary)', cursor: 'pointer' }}>+</button>
            </div>
          ) : onRetailer ? (
            <button onClick={() => onRetailer(item)} style={{ border: '1px solid rgba(0,194,203,0.35)', background: 'transparent', color: '#00c2cb', borderRadius: 999, padding: '5px 9px', fontSize: 11, fontWeight: 800, cursor: 'pointer' }}>{t('basket.completeOnRetailer')}</button>
          ) : null}
          <button onClick={() => onRemove(item.id)} style={{ marginLeft: 'auto', border: 'none', background: 'transparent', color: 'var(--ft-text-tertiary)', cursor: 'pointer', fontSize: 12 }}>{t('basket.remove')}</button>
        </div>
      </div>
    </div>
  )
}

function BasketPaymentElement({ clientSecret, totalCents, onPaid }: {
  clientSecret: string
  totalCents: number
  onPaid: () => void
}) {
  const t = useTranslations('productsPage')
  const mountRef = useRef<HTMLDivElement | null>(null)
  const elementsRef = useRef<StripeElements | null>(null)
  const paymentElementRef = useRef<StripePaymentElement | null>(null)
  const [stripe, setStripe] = useState<Stripe | null>(null)
  const [ready, setReady] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setReady(false)
    setError(null)
    setSuccess(null)

    const promise = getStripePromise()
    if (!promise) {
      setError(t('payment.stripeNotConfigured'))
      return
    }

    promise.then(stripeInstance => {
      if (cancelled || !stripeInstance || !mountRef.current) return
      setStripe(stripeInstance)
      const elements = stripeInstance.elements({
        clientSecret,
        appearance: {
          theme: 'night',
          variables: {
            colorPrimary: '#00c2cb',
            colorBackground: '#111827',
            colorText: '#f8fafc',
            colorDanger: 'var(--ft-danger)',
            borderRadius: '12px',
          },
        },
      })
      const paymentElement = elements.create('payment', { layout: 'tabs' })
      elementsRef.current = elements
      paymentElementRef.current = paymentElement
      paymentElement.on('ready', () => setReady(true))
      paymentElement.mount(mountRef.current)
    }).catch(() => setError(t('payment.stripeLoadFailed')))

    return () => {
      cancelled = true
      try { paymentElementRef.current?.unmount() } catch { /* no-op */ }
      paymentElementRef.current = null
      elementsRef.current = null
    }
  }, [clientSecret, t])

  async function confirmPayment() {
    if (!stripe || !elementsRef.current || submitting) return
    setSubmitting(true)
    setError(null)
    setSuccess(null)
    const { error: submitError } = await elementsRef.current.submit()
    if (submitError) {
      setError(submitError.message ?? t('payment.checkDetails'))
      setSubmitting(false)
      return
    }

    const { error: confirmError, paymentIntent } = await stripe.confirmPayment({
      elements: elementsRef.current,
      confirmParams: { return_url: `${window.location.origin}/products?checkout=success` },
      redirect: 'if_required',
    })

    if (confirmError) {
      setError(confirmError.message ?? t('payment.failed'))
      setSubmitting(false)
      return
    }

    if (paymentIntent?.status === 'succeeded') {
      setSuccess(t('payment.complete'))
      onPaid()
    } else if (paymentIntent?.status === 'processing') {
      setSuccess(t('payment.processing'))
      onPaid()
    } else {
      setSuccess(t('payment.status', { status: paymentIntent?.status ?? 'created' }))
    }
    setSubmitting(false)
  }

  return (
    <div style={{ marginTop: 14, borderTop: '1px solid rgba(148,163,184,0.12)', paddingTop: 14 }}>
      <div ref={mountRef} style={{ minHeight: ready ? undefined : 120 }} />
      {!ready && !error && <p style={{ margin: '10px 0 0', color: 'var(--ft-text-secondary)', fontSize: 12 }}>{t('payment.loadingFields')}</p>}
      <button
        onClick={confirmPayment}
        disabled={!ready || submitting || !!success}
        style={{ width: '100%', marginTop: 12, padding: '13px 14px', borderRadius: 12, border: 'none', background: '#00c2cb', color: '#001014', fontWeight: 950, cursor: !ready || submitting || success ? 'default' : 'pointer', opacity: !ready || success ? 0.7 : 1, fontSize: 15 }}
      >
        {submitting ? t('payment.confirming') : t('payment.paySecurely', { amount: formatEuroFromCents(totalCents) })}
      </button>
      {error && <p style={{ margin: '10px 0 0', color: 'var(--ft-danger)', fontSize: 12, lineHeight: 1.45 }}>{error}</p>}
      {success && <p style={{ margin: '10px 0 0', color: '#34d399', fontSize: 12, lineHeight: 1.45 }}>{success}</p>}
    </div>
  )
}

function BasketDrawer({ open, onClose, onRetailer, isIOSNative }: {
  open: boolean
  onClose: () => void
  onRetailer: (item: BasketItem) => void
  isIOSNative: boolean
}) {
  const t = useTranslations('productsPage')
  const basket = useBasket()
  const [checkingOut, setCheckingOut] = useState(false)
  const [checkoutMessage, setCheckoutMessage] = useState<string | null>(null)
  const [checkoutError, setCheckoutError] = useState<string | null>(null)
  const [paypalEnabled, setPaypalEnabled] = useState(false)
  const [gateway, setGateway] = useState<'stripe' | 'paypal'>('stripe')
  const [checkoutIntent, setCheckoutIntent] = useState<{
    client_secret: string
    payment_intent_id: string
    order_id: string
    total_cents: number
  } | null>(null)
  const hasDigitalCommunityItem = isIOSNative && basket.communityItems.some(item => item.listing_product_type === 'digital')

  useEffect(() => {
    if (!open) return
    fetch('/api/paypal/config', { cache: 'no-store' })
      .then(res => res.ok ? res.json() as Promise<{ enabled?: boolean }> : null)
      .then(config => { if (config?.enabled) setPaypalEnabled(true) })
      .catch(() => {})
  }, [open])

  async function checkoutCommunityItems() {
    setCheckingOut(true)
    setCheckoutMessage(null)
    setCheckoutError(null)
    setCheckoutIntent(null)
    try {
      const res = await fetch('/api/checkout/create-payment-intent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gateway }),
      })
      const data = await res.json() as { error?: string; approval_url?: string; client_secret?: string; payment_intent_id?: string; order_id?: string; total_cents?: number }
      if (!res.ok || data.error) {
        setCheckoutError(data.error ?? t('checkout.startFailed'))
        return
      }
      if (gateway === 'paypal' && data.approval_url) {
        window.location.href = data.approval_url
        return
      }
      if (!data.client_secret || !data.payment_intent_id || !data.order_id || !data.total_cents) {
        setCheckoutError(t('checkout.incomplete'))
        return
      }
      setCheckoutIntent({
        client_secret: data.client_secret,
        payment_intent_id: data.payment_intent_id,
        order_id: data.order_id,
        total_cents: data.total_cents,
      })
      setCheckoutMessage(t('checkout.ready', { amount: formatEuroFromCents(data.total_cents) }))
    } catch {
      setCheckoutError(t('checkout.connectFailed'))
    } finally {
      setCheckingOut(false)
    }
  }

  if (!open) return null

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 9300, pointerEvents: 'auto' }}>
      <button onClick={onClose} aria-label={t('basket.closeOverlay')} style={{ position: 'absolute', inset: 0, border: 'none', background: 'rgba(2,6,23,0.68)', cursor: 'pointer' }} />
      <aside style={{ position: 'absolute', top: 0, right: 0, height: '100%', width: 'min(440px, 100vw)', background: '#0a0f1e', borderLeft: '1px solid rgba(0,194,203,0.22)', boxShadow: '-24px 0 60px rgba(0,0,0,0.45)', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: 'calc(18px + env(safe-area-inset-top)) 18px 14px', borderBottom: '1px solid rgba(148,163,184,0.12)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 40, height: 40, borderRadius: 14, background: 'rgba(0,194,203,0.12)', color: '#00c2cb', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20 }}>🧺</div>
          <div style={{ flex: 1 }}>
            <div style={{ color: '#fff', fontWeight: 900, fontSize: 18 }}>{t('basket.title')}</div>
            <div style={{ color: 'var(--ft-text-secondary)', fontSize: 12 }}>{t('basket.savedItems', { count: basket.itemCount })}</div>
          </div>
          <button onClick={onClose} style={{ width: 36, height: 36, borderRadius: 999, border: '1px solid rgba(148,163,184,0.18)', background: 'transparent', color: 'var(--ft-text-secondary)', cursor: 'pointer', fontSize: 18 }}>×</button>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '16px 18px 24px' }}>
          {!basket.userId && (
            <div style={{ background: 'rgba(0,194,203,0.08)', border: '1px solid rgba(0,194,203,0.2)', borderRadius: 14, padding: 14, color: 'var(--ft-text-secondary)', fontSize: 13, lineHeight: 1.5 }}>
              {t('basket.signInPersist')}
            </div>
          )}

          <section style={{ marginTop: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <h3 style={{ margin: 0, color: '#f8fafc', fontSize: 14, fontWeight: 900 }}>{t('basket.communityItems')}</h3>
              <span style={{ color: 'var(--ft-text-tertiary)', fontSize: 12 }}>{basket.communityItems.length}</span>
            </div>
            {basket.communityItems.length === 0 ? (
              <div style={{ border: '1px dashed rgba(148,163,184,0.2)', borderRadius: 14, padding: 18, color: 'var(--ft-text-tertiary)', fontSize: 13, textAlign: 'center' }}>{t('basket.noCommunity')}</div>
            ) : basket.communityItems.map(item => (
              <BasketRow key={item.id} item={item} onQuantity={(id, qty) => void basket.updateQuantity(id, qty)} onRemove={(id) => void basket.removeItem(id)} />
            ))}
          </section>

          {basket.communityItems.length > 0 && (
            <div style={{ marginTop: 16, background: '#111827', border: '1px solid rgba(0,194,203,0.14)', borderRadius: 16, padding: 14 }}>
              {[
                [t('basket.subtotal'), formatEuroFromCents(basket.communitySubtotalCents)],
                [MARKETPLACE_FEE_COPY.buyerFeeLabel, formatEuroFromCents(basket.buyerFeeCents)],
                [MARKETPLACE_FEE_COPY.sellerFeeLabel, formatEuroFromCents(basket.sellerFeeCents)],
              ].map(([label, value]) => (
                <div key={label} style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--ft-text-secondary)', fontSize: 13, padding: '5px 0' }}>
                  <span>{label}</span><strong style={{ color: '#f8fafc' }}>{value}</strong>
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid rgba(148,163,184,0.12)', marginTop: 8, paddingTop: 12 }}>
                <span style={{ color: '#fff', fontWeight: 900 }}>{t('basket.total')}</span>
                <span style={{ color: '#00c2cb', fontWeight: 950, fontSize: 20 }}>{formatEuroFromCents(basket.communityTotalCents)}</span>
              </div>
              {hasDigitalCommunityItem && <p style={{ margin: '10px 0 0', color: 'var(--ft-text-secondary)', fontSize: 12, lineHeight: 1.45 }}>Digital purchases are available at freetrust.co in a web browser.</p>}
              {paypalEnabled && (
                <div style={{ marginTop: 14 }}>
                  <div style={{ color: 'var(--ft-text-tertiary)', fontSize: 11, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 7 }}>Payment method</div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <button type="button" onClick={() => setGateway('stripe')} style={{ minHeight: 42, borderRadius: 10, border: gateway === 'stripe' ? '1px solid #00c2cb' : '1px solid rgba(148,163,184,0.2)', background: gateway === 'stripe' ? 'rgba(0,194,203,0.1)' : 'transparent', color: '#f8fafc', fontWeight: 800, cursor: 'pointer' }}>💳 Stripe</button>
                    <button type="button" onClick={() => setGateway('paypal')} style={{ minHeight: 42, borderRadius: 10, border: gateway === 'paypal' ? '1px solid #60a5fa' : '1px solid rgba(148,163,184,0.2)', background: gateway === 'paypal' ? 'rgba(37,99,235,0.15)' : 'transparent', color: '#f8fafc', fontWeight: 800, cursor: 'pointer' }}>🅿️ PayPal</button>
                  </div>
                </div>
              )}
              <button onClick={checkoutCommunityItems} disabled={checkingOut || basket.communityTotalCents <= 0 || hasDigitalCommunityItem} style={{ width: '100%', marginTop: 14, padding: '13px 14px', borderRadius: 12, border: 'none', background: gateway === 'paypal' ? '#2563eb' : '#00c2cb', color: gateway === 'paypal' ? '#fff' : '#001014', fontWeight: 950, cursor: checkingOut || hasDigitalCommunityItem ? 'default' : 'pointer', fontSize: 15, opacity: hasDigitalCommunityItem ? 0.55 : 1 }}>
                {checkingOut ? t('checkout.creating') : checkoutIntent ? t('checkout.refresh') : gateway === 'paypal' ? `Continue with PayPal · ${formatEuroFromCents(basket.communityTotalCents)}` : t('checkout.communityItems')}
              </button>
              {checkoutMessage && <p style={{ margin: '10px 0 0', color: '#34d399', fontSize: 12, lineHeight: 1.45 }}>{checkoutMessage}</p>}
              {checkoutError && <p style={{ margin: '10px 0 0', color: 'var(--ft-danger)', fontSize: 12, lineHeight: 1.45 }}>{checkoutError}</p>}
              {checkoutIntent && (
                <BasketPaymentElement
                  key={checkoutIntent.client_secret}
                  clientSecret={checkoutIntent.client_secret}
                  totalCents={checkoutIntent.total_cents}
                  onPaid={() => { void basket.refresh() }}
                />
              )}
            </div>
          )}

          <section style={{ marginTop: 24 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <h3 style={{ margin: 0, color: '#f8fafc', fontSize: 14, fontWeight: 900 }}>{t('basket.externalSaves')}</h3>
              <span style={{ color: 'var(--ft-text-tertiary)', fontSize: 12 }}>{basket.externalItems.length}</span>
            </div>
            <p style={{ color: 'var(--ft-text-tertiary)', fontSize: 12, lineHeight: 1.45, margin: '0 0 8px' }}>{t('basket.externalDescription')}</p>
            {basket.externalItems.length === 0 ? (
              <div style={{ border: '1px dashed rgba(148,163,184,0.2)', borderRadius: 14, padding: 18, color: 'var(--ft-text-tertiary)', fontSize: 13, textAlign: 'center' }}>{t('basket.noRetailer')}</div>
            ) : basket.externalItems.map(item => (
              <BasketRow key={item.id} item={item} onQuantity={(id, qty) => void basket.updateQuantity(id, qty)} onRemove={(id) => void basket.removeItem(id)} onRetailer={onRetailer} />
            ))}
          </section>
        </div>
      </aside>
    </div>
  )
}

function ProductBasketButton({ itemCount, onClick }: { itemCount: number; onClick: () => void }) {
  const t = useTranslations('productsPage')
  return (
    <button
      onClick={onClick}
      className="ft-product-basket-button"
      aria-label={t('basket.open')}
      style={{
        minWidth: 58,
        height: 48,
        borderRadius: 999,
        border: '1px solid rgba(0,194,203,0.4)',
        background: 'linear-gradient(135deg,#00c2cb,#0891b2)',
        color: '#001014',
        boxShadow: '0 14px 34px rgba(0,194,203,0.24)',
        cursor: 'pointer',
        fontWeight: 950,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        padding: '0 15px',
        flexShrink: 0,
      }}
    >
      <span style={{ fontSize: 20 }}>🧺</span>
      <span>{itemCount}</span>
    </button>
  )
}

// ─── Inner page (needs useSearchParams) ──────────────────────────────────────
function ProductsInner() {
  const t = useTranslations('productsPage')
  const { format } = useCurrency()
  const basket = useBasket()
  const searchParams = useSearchParams()
  const nativePlatform = useNativePlatform()
  const isIOSNative = nativePlatform === 'ios'
  const initCat = normaliseExternalCategory(searchParams.get('category') ?? 'all')
  const initType = (searchParams.get('type') ?? 'all') as 'all' | 'digital' | 'physical'

  const [typeFilter, setTypeFilter] = useState<'all'|'digital'|'physical'>(initType)
  const [catFilter, setCatFilter] = useState(initCat)
  const [sortBy, setSortBy] = useState('Newest')
  const [maxPrice, setMaxPrice] = useState(500)
  const [minRating, setMinRating] = useState(0)
  const [wishlist, setWishlist] = useState<Set<string>>(new Set())
  // Globalisation — location filter state
  const [filterLoc, setFilterLoc] = useState<StructuredLocation>(EMPTY_LOCATION)
  const [radiusKm, setRadiusKm] = useState<RadiusValue>(0)
  const [countryFilter, setCountryFilter] = useState<string | null>(null)
  const [dbProducts, setDbProducts] = useState<Product[] | null>(null)
  const [externalProducts, setExternalProducts] = useState<ExternalProduct[]>([])
  const [loading, setLoading] = useState(true)
  const [userId, setUserId] = useState<string | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [activeTab, setActiveTab] = useState<'listings' | 'find-online'>('listings')
  const [clickedProduct, setClickedProduct] = useState<ExternalProduct | null>(null)
  const [openingRetailer, setOpeningRetailer] = useState(false)
  const [basketOpen, setBasketOpen] = useState(false)
  const [legacyNotice, setLegacyNotice] = useState<string | null>(null)
  const [basketBusyId, setBasketBusyId] = useState<string | null>(null)
  const [displayLimit, setDisplayLimit] = useState(PRODUCTS_INITIAL_DISPLAY)
  const [loadingMore, setLoadingMore] = useState(false)
  const [mobileColumns, setMobileColumns] = useState<1 | 2>(2)
  const [desktopColumns, setDesktopColumns] = useState<1 | 2 | 3 | 4 | 5>(4)
  const infiniteScrollRef = useRef<HTMLDivElement | null>(null)
  const router = useRouter()

  useEffect(() => {
    setDisplayLimit(PRODUCTS_INITIAL_DISPLAY)
    setLoadingMore(false)
  }, [activeTab, catFilter, typeFilter, sortBy, maxPrice, minRating, countryFilter, radiusKm, filterLoc.latitude, filterLoc.longitude])

  useEffect(() => {
    const shouldOpenBasket = searchParams.get('basket') === 'open'
    const legacyImported = searchParams.get('legacy_cart') === 'imported'
    if (!shouldOpenBasket && !legacyImported) return

    if (shouldOpenBasket) setBasketOpen(true)
    if (legacyImported) {
      const rawUnavailableCount = Number(searchParams.get('legacy_unavailable') ?? 0)
      const unavailableCount = Number.isSafeInteger(rawUnavailableCount) && rawUnavailableCount > 0 ? rawUnavailableCount : 0
      setLegacyNotice(unavailableCount > 0
        ? `Your saved cart was moved. ${unavailableCount} unavailable ${unavailableCount === 1 ? 'product was' : 'products were'} not added.`
        : 'Your saved cart was moved into your FreeTrust basket.')
    }

    const nextParams = new URLSearchParams(searchParams.toString())
    nextParams.delete('basket')
    nextParams.delete('legacy_cart')
    nextParams.delete('legacy_unavailable')
    const query = nextParams.toString()
    router.replace(query ? `/products?${query}` : '/products', { scroll: false })
  }, [router, searchParams])

  useEffect(() => {
    if (isIOSNative && typeFilter !== 'physical') setTypeFilter('physical')
  }, [isIOSNative, typeFilter])

  useEffect(() => {
    const supabase = createClient();
    (async () => {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return
      setUserId(user.id)
      const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
      if (profile?.role === 'admin') setIsAdmin(true)
    })()
  }, [])

  async function handleDelete(id: string, title: string) {
    setDeleteTarget({ id, title })
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      const res = await fetch(`/api/listings/${deleteTarget.id}`, { method: 'DELETE' })
      if (res.ok) {
        setDbProducts(prev => (prev ?? []).filter(p => p.id !== deleteTarget.id))
        setDeleteTarget(null)
      }
    } finally {
      setDeleting(false)
    }
  }

  useEffect(() => {
    const supabase = createClient()
    async function load() {
      try {
        const [communityRes, externalRes] = await Promise.all([
          supabase
            .from('listings')
            .select('id, title, description, category, price, currency, product_type, tags, images, cover_image, avg_rating, review_count, quality_score, seller_id, country, city, region, latitude, longitude, location_label, currency_code, price_eur, delivery_scope, delivery_origin_lat, delivery_origin_lng, delivery_radius_km, delivery_notes, profiles!seller_id(id, full_name, avatar_url)')
            .eq('status', 'active')
            .neq('product_type', 'service')
            .order('created_at', { ascending: false })
            .limit(200),
          (async () => {
            const rows: Record<string, unknown>[] = []
            const pageSize = 1000
            for (let from = 0; from < 3000; from += pageSize) {
              const { data, error } = await supabase
                .from('external_product_listings')
                .select('id, title, price, price_eur, currency, retailer_name, retailer_url, thumbnail, rating, review_count, category, subcategory, is_trending, click_count, source')
                .order('is_trending', { ascending: false })
                .order('click_count', { ascending: false })
                .order('last_refreshed_at', { ascending: false })
                .range(from, from + pageSize - 1)
              if (error) throw error
              rows.push(...(data ?? []))
              if (!data || data.length < pageSize) break
            }
            return rows
          })(),
        ])
        const data = communityRes.data
        if (data && data.length > 0) {
          setDbProducts(data.map((d: Record<string, unknown>) => {
            const profile = d.profiles as Record<string, unknown> | null
            const tags = Array.isArray(d.tags) ? (d.tags as string[]) : []
            const images = Array.isArray(d.images) ? (d.images as string[]) : []
            const coverImage = (d.cover_image as string | null) ?? null
            // Derive category from tags — look for known category keywords
            const CAT_KEYWORDS: Record<string, string> = {
              'charger': 'electronics', 'mouse': 'computer-accessories',
              'keyboard': 'computer-accessories', 'ssd': 'computer-accessories', 'router': 'computer-accessories',
              'led': 'electronics', 'gimbal': 'electronics', 'tracker': 'electronics',
              'stream deck': 'computer-accessories', 'power bank': 'electronics', 'wifi': 'computer-accessories',
              'phone': 'mobile-phone', 'mobile phone': 'mobile-phone', 'smartphone': 'mobile-phone', 'iphone': 'mobile-phone', 'samsung': 'mobile-phone',
              'tv': 'tv', 'television': 'tv', 'oled': 'tv', 'qled': 'tv', 'laptop': 'laptops', 'speaker': 'speakers', 'headphones': 'headphones',
              'course': 'online-courses', 'courses': 'online-courses', 'online course': 'online-courses', 'class': 'online-courses', 'training': 'online-courses', 'template': 'digital-products', 'software': 'digital-products',
              'gaming': 'gaming', 'playstation': 'gaming', 'xbox': 'gaming', 'nintendo': 'gaming', 'controller': 'gaming', 'console': 'gaming',
              'appliance': 'appliances', 'fridge': 'appliances', 'freezer': 'appliances', 'dishwasher': 'appliances', 'washing machine': 'appliances',
              'cleaning': 'cleaning', 'detergent': 'cleaning', 'mop': 'cleaning', 'vacuum': 'cleaning', 'disinfectant': 'cleaning',
              'bulk': 'bulk-buy', 'multipack': 'bulk-buy', 'multi pack': 'bulk-buy',
              'cooking': 'cooking', 'cookware': 'cooking', 'saucepan': 'cooking', 'frying pan': 'cooking', 'bakeware': 'cooking',
              'cooling': 'cooling', 'fan': 'cooling', 'air cooler': 'cooling', 'air conditioner': 'cooling',
              'jewellery': 'jewellery', 'jewelry': 'jewellery', 'ring': 'jewellery', 'necklace': 'jewellery', 'bracelet': 'jewellery', 'earrings': 'jewellery',
              'diy': 'diy', 'paint': 'diy', 'drill': 'diy', 'screw': 'diy', 'tool': 'diy',
              'lamp': 'lighting', 'lighting': 'lighting', 'light': 'lighting', 'led bulb': 'lighting',
              'kitchen': 'kitchen', 'utensil': 'kitchen', 'coffee machine': 'kitchen',
              'office': 'office', 'stationery': 'office', 'printer': 'office', 'desk': 'office', 'office chair': 'office',
              'music': 'music', 'photo': 'art-printed-products', 'art': 'art-printed-products', 'book': 'books',
              'solar': 'energy', 'battery': 'energy', 'ev charger': 'energy',
              'thermostat': 'energy', 'energy monitor': 'energy', 'portable power': 'energy',
              'mens': 'fashion-him', 'men': 'fashion-him', 'womens': 'fashion-her', 'women': 'fashion-her',
              'mens shoes': 'shoes-him', 'mens trainers': 'shoes-him', 'mens boots': 'shoes-him', 'womens shoes': 'shoes-her', 'ladies shoes': 'shoes-her', 'womens heels': 'shoes-her',
              'shoe': 'shoes', 'shoes': 'shoes', 'sneaker': 'shoes', 'sneakers': 'shoes', 'trainer': 'shoes', 'trainers': 'shoes', 'boot': 'shoes', 'boots': 'shoes', 'footwear': 'shoes',
              'handbag': 'fashion-her', 'watch': 'fashion-him',
              'merch': 'fashion-him', 'hoodie': 'clothing', 'handmade': 'art-printed-products', 'food': 'food-grocery',
              'compost': 'gardening', 'topsoil': 'gardening', 'bark': 'gardening', 'mulch': 'gardening',
              'plant': 'plants', 'plants': 'plants', 'houseplant': 'plants', 'seedling': 'plants', 'sapling': 'plants', 'flowers': 'plants',
            }
            let category = normaliseExternalCategory(typeof d.category === 'string' ? d.category : null)
            const titleLower = String(d.title ?? '').toLowerCase()
            const tagsStr = tags.join(' ').toLowerCase()
            if (!d.category || d.category === 'other') {
              for (const [kw, cat] of Object.entries(CAT_KEYWORDS)) {
                if (titleLower.includes(kw) || tagsStr.includes(kw)) { category = cat; break }
              }
            }
            const listingLatitude = typeof d.latitude === 'number' ? (d.latitude as number) : null
            const listingLongitude = typeof d.longitude === 'number' ? (d.longitude as number) : null
            const deliveryOriginLat = typeof d.delivery_origin_lat === 'number' ? (d.delivery_origin_lat as number) : null
            const deliveryOriginLng = typeof d.delivery_origin_lng === 'number' ? (d.delivery_origin_lng as number) : null
            const deliveryRadiusKm = typeof d.delivery_radius_km === 'number' ? (d.delivery_radius_km as number) : null
            const deliveryNotes = (d.delivery_notes as string | null | undefined) ?? null
            return {
              id: String(d.id),
              title: String(d.title ?? ''),
              description: String(d.description ?? ''),
              price: Number(d.price ?? 0),
              currency: String(d.currency_code ?? d.currency ?? 'EUR'),
              category,
              type: d.product_type === 'digital' ? 'digital' as const : 'physical' as const,
              image: coverImage ?? images[0] ?? undefined,
              seller_name: String(profile?.full_name ?? t('fallbacks.freetrustStore')),
              seller_avatar: profile?.avatar_url ? String(profile.avatar_url) : undefined,
              seller_id: profile?.id ? String(profile.id) : (d.seller_id ? String(d.seller_id) : null),
              seller_verified: true,
              review_count: Number(d.review_count ?? 0),
              rating: Number(d.review_count ?? 0) > 0 ? Number(d.avg_rating ?? 5) : 5,
              quality_score: typeof d.quality_score === 'number' ? (d.quality_score as number) : null,
              free_shipping: true,
              delivery: d.product_type === 'digital' ? t('card.instantDownload') : t('card.businessDays'),
              // Globalisation fields
              country:        (d.country as string | null | undefined) ?? null,
              city:           (d.city as string | null | undefined) ?? null,
              latitude:       listingLatitude ?? deliveryOriginLat,
              longitude:      listingLongitude ?? deliveryOriginLng,
              location_label: (d.location_label as string | null | undefined) ?? deliveryNotes,
              price_eur:      typeof d.price_eur === 'number' ? (d.price_eur as number) : null,
              delivery_scope: (d.delivery_scope as string | null | undefined) ?? null,
              delivery_origin_lat: deliveryOriginLat,
              delivery_origin_lng: deliveryOriginLng,
              delivery_radius_km: deliveryRadiusKm,
            }
          }))
        }
        if (externalRes) {
          setExternalProducts(externalRes.map((row: Record<string, unknown>) => ({
            id: String(row.id),
            title: String(row.title ?? ''),
            price: row.price ? String(row.price) : null,
            price_eur: row.price_eur != null && Number.isFinite(Number(row.price_eur)) ? Number(row.price_eur) : null,
            currency: row.currency ? String(row.currency) : 'EUR',
            retailer_name: String(row.retailer_name ?? t('fallbacks.onlineRetailer')),
            retailer_url: stripFreetrustReferralParams(String(row.retailer_url ?? '')),
            thumbnail: row.thumbnail ? String(row.thumbnail) : null,
            rating: row.rating != null && Number.isFinite(Number(row.rating)) ? Number(row.rating) : null,
            review_count: typeof row.review_count === 'number' ? row.review_count : null,
            category: normaliseExternalCategory(String(row.category ?? 'electronics')),
            subcategory: row.subcategory ? String(row.subcategory) : null,
            is_trending: Boolean(row.is_trending),
            click_count: Number(row.click_count ?? 0),
            source: row.source ? String(row.source) : null,
            // SerpApi catalogue refreshes are explicitly requested with gl=ie,
            // so this is a real country availability signal, not inferred shop
            // geocoding. We deliberately do not assign precise coordinates.
            availability_country: row.source === 'serpapi' || row.source == null ? 'IE' : null,
            availability_label: row.source === 'serpapi' || row.source == null ? t('fallbacks.availableIreland') : null,
            location_precision: (row.source === 'serpapi' || row.source == null ? 'country' : 'none') as 'country' | 'none',
          })).filter(row => row.title && row.retailer_url))
        }
      } catch { /* leave as empty */ }
      finally { setLoading(false) }
    }
    load()
  }, [t])

  const products = useMemo(() => dbProducts ?? ([] as Product[]), [dbProducts])

  function handleLocationFilterChange(loc: StructuredLocation) {
    setFilterLoc(loc)
    if (!loc.latitude && !loc.longitude && !loc.country) {
      setCountryFilter(null)
    }
  }

  // Country options merged with the global ISO 3166-1 reference list:
  // countries present in the data appear first (with counts), then every
  // other country alphabetically — see lib/countries.ts buildCountryOptions.
  const countryOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const p of products) {
      if (!p.country) continue
      counts.set(p.country, (counts.get(p.country) ?? 0) + 1)
    }
    for (const p of externalProducts) {
      if (!p.availability_country) continue
      counts.set(p.availability_country, (counts.get(p.availability_country) ?? 0) + 1)
    }
    return buildCountryOptions(counts)
  }, [products, externalProducts])

  // Compute distance_km per product when the filter has geocoords, then
  // filter by radius and sort so local results show first.
  let filtered = products.map(p => {
    if (
      filterLoc.latitude != null && filterLoc.longitude != null &&
      p.latitude != null && p.longitude != null
    ) {
      return {
        ...p,
        distance_km: haversineKm(
          { latitude: filterLoc.latitude, longitude: filterLoc.longitude },
          { latitude: p.latitude, longitude: p.longitude }
        ),
      }
    }
    return p
  }).filter(p => {
    if (isIOSNative && p.type === 'digital') return false
    if (typeFilter !== 'all' && p.type !== typeFilter) return false
    if (catFilter !== 'all' && p.category !== catFilter) return false
    if (p.price > maxPrice) return false
    if (p.rating > 0 && p.rating < minRating) return false
    if (countryFilter && p.country !== countryFilter) return false
    if (radiusKm > 0 && filterLoc.latitude != null) {
      if (p.distance_km != null) {
        const userRadiusMatch = p.distance_km <= radiusKm
        const deliveryRadiusMatch = p.delivery_scope === 'local' && typeof p.delivery_radius_km === 'number' && p.distance_km <= p.delivery_radius_km
        return userRadiusMatch || deliveryRadiusMatch
      }
      const sameCountry = !!filterLoc.country && !!p.country && p.country === filterLoc.country
      const sameCity = !!filterLoc.city && !!p.city && p.city.toLowerCase() === filterLoc.city.toLowerCase()
      const labelMatchesCity = !!filterLoc.city && !!p.location_label && p.location_label.toLowerCase().includes(filterLoc.city.toLowerCase())
      if (!sameCountry && !sameCity && !labelMatchesCity) return false
    }
    return true
  })

  let filteredExternal = externalProducts.filter(p => {
    const externalType = isExternalDigitalCategory(p.category) ? 'digital' : 'physical'
    if (isIOSNative && externalType === 'digital') return false
    if (typeFilter !== 'all' && externalType !== typeFilter) return false
    if (catFilter !== 'all' && p.category !== catFilter) return false
    if (p.price_eur != null && p.price_eur > maxPrice) return false
    if (p.rating != null && p.rating > 0 && p.rating < minRating) return false
    if (countryFilter && p.availability_country !== countryFilter) return false
    if (radiusKm > 0 || filterLoc.latitude != null) {
      // Retailer/referral rows do not carry precise coordinates. Include only
      // rows whose real shopping-result country matches the user's resolved
      // country; never fake a distance or retailer location.
      if (!filterLoc.country || p.availability_country !== filterLoc.country) return false
    }
    return true
  })

  filtered = [...filtered].sort((a, b) => {
    if (sortBy === 'Price: Low')  return a.price - b.price
    if (sortBy === 'Price: High') return b.price - a.price
    if (sortBy === 'Popular')     return b.review_count - a.review_count
    if (sortBy === 'Top Rated')   return (b.quality_score ?? 0) - (a.quality_score ?? 0)
    // Default: if the user set a location, sort by distance (local-first)
    if (filterLoc.latitude != null && a.distance_km != null && b.distance_km != null) {
      return a.distance_km - b.distance_km
    }
    return 0
  })

  filteredExternal = [...filteredExternal].sort((a, b) => {
    if (sortBy === 'Price: Low') return (a.price_eur ?? Number.MAX_SAFE_INTEGER) - (b.price_eur ?? Number.MAX_SAFE_INTEGER)
    if (sortBy === 'Price: High') return (b.price_eur ?? 0) - (a.price_eur ?? 0)
    if (sortBy === 'Popular') return (b.click_count ?? 0) - (a.click_count ?? 0)
    if (sortBy === 'Top Rated') return (b.rating ?? 0) - (a.rating ?? 0)
    if (b.is_trending !== a.is_trending) return b.is_trending ? 1 : -1
    return (b.click_count ?? 0) - (a.click_count ?? 0)
  })

  const mergedProducts = [
    ...filtered.map(item => ({ _type: 'community' as const, item })),
    ...filteredExternal.map(item => ({ _type: 'external' as const, item })),
  ]

  const visibleProducts = mergedProducts.slice(0, displayLimit)
  const hasMore = displayLimit < mergedProducts.length

  useEffect(() => {
    if (activeTab !== 'listings' || loading || loadingMore || !hasMore) return
    const node = infiniteScrollRef.current
    if (!node) return

    const observer = new IntersectionObserver((entries) => {
      if (!entries.some(entry => entry.isIntersecting)) return
      setLoadingMore(true)
      window.setTimeout(() => {
        setDisplayLimit(prev => Math.min(prev + PRODUCTS_LOAD_MORE_BATCH, mergedProducts.length))
        setLoadingMore(false)
      }, 120)
    }, { rootMargin: '700px 0px', threshold: 0.01 })

    observer.observe(node)
    return () => observer.disconnect()
  }, [activeTab, hasMore, loading, loadingMore, mergedProducts.length])

  const communityBasketIds = useMemo(() => new Set(basket.communityItems.map(item => item.listing_id).filter(Boolean) as string[]), [basket.communityItems])
  const externalBasketIds = useMemo(() => new Set(basket.externalItems.map(item => item.external_product_id).filter(Boolean) as string[]), [basket.externalItems])

  function toggleWishlist(id: string) {
    setWishlist(prev => { const s = new Set(prev); s.has(id) ? s.delete(id) : s.add(id); return s })
  }

  async function requireAuth(redirectPath: string) {
    if (userId) return true
    const supabase = createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (user) {
      setUserId(user.id)
      return true
    }
    router.push(`/login?redirect=${encodeURIComponent(redirectPath)}`)
    return false
  }

  async function openProductDetail(id: string) {
    router.push(`/products/${id}`)
  }

  async function openSellerProfile(sellerId: string) {
    router.push(`/profile?id=${sellerId}`)
  }

  async function openCreateProduct() {
    const path = '/products/new'
    if (!(await requireAuth(path))) return
    router.push(path)
  }

  async function openFindOnlineTab() {
    setActiveTab('find-online')
  }

  async function handleWishlistToggle(id: string) {
    if (!(await requireAuth(`/products/${id}`))) return
    toggleWishlist(id)
  }

  async function openBasket() {
    if (!(await requireAuth('/products'))) return
    setBasketOpen(true)
  }

  async function logExternalProductClick(product: ExternalProduct, clickSource: 'grid' | 'modal' | 'basket' | 'find_online' = 'modal') {
    try {
      await fetch('/api/external-products/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productId: product.id,
          userId,
          category: product.category,
          title: product.title,
          retailerName: product.retailer_name,
          retailerUrl: product.retailer_url,
          affiliateLinkGenerated: isAffiliateTrackingEnabled(),
          clickSource,
        }),
      })
      setExternalProducts(prev => prev.map(item => item.id === product.id ? { ...item, click_count: item.click_count + 1 } : item))
    } catch {
      // Non-blocking: the user can still continue to the retailer.
    }
  }

  async function handleExternalProductClick(product: ExternalProduct) {
    setClickedProduct(product)
  }

  async function handleAddCommunityToBasket(id: string) {
    if (!(await requireAuth(`/products/${id}`))) return
    setBasketBusyId(`community-${id}`)
    try {
      const result = await basket.addCommunityItem(id)
      if (!result.ok) alert(result.error ?? t('basket.addFailed'))
      else setBasketOpen(true)
    } finally {
      setBasketBusyId(null)
    }
  }

  async function handleSaveExternalToBasket(product: ExternalProduct) {
    if (!(await requireAuth('/products'))) return
    setBasketBusyId(`external-${product.id}`)
    try {
      const result = await basket.addExternalItem(product.id)
      if (!result.ok) alert(result.error ?? t('basket.saveRetailerFailed'))
      else setBasketOpen(true)
    } finally {
      setBasketBusyId(null)
    }
  }

  async function openRetailerFromBasket(item: BasketItem) {
    if (!(await requireAuth('/products'))) return
    if (!item.retailer_url) return
    const product = externalProducts.find(row => row.id === item.external_product_id)
    const cleanRetailerUrl = stripFreetrustReferralParams(item.retailer_url)
    window.open(toAffiliateUrl(cleanRetailerUrl), '_blank', 'noopener,noreferrer')
    if (product) {
      await logExternalProductClick(product, 'basket')
      return
    }
    try {
      const supabase = createClient()
      await supabase.from('external_product_clicks').insert({
        user_id: userId,
        search_query: 'basket_click',
        product_title: item.title || '',
        retailer_name: item.retailer_name || 'Retailer',
        product_url: cleanRetailerUrl,
        affiliate_link_generated: isAffiliateTrackingEnabled(),
        click_source: 'basket',
      })
    } catch {
      // Non-blocking: the retailer has already opened.
    }
  }

  async function continueToRetailer() {
    if (!clickedProduct) return
    setOpeningRetailer(true)
    const outboundProduct = clickedProduct
    window.open(toAffiliateUrl(outboundProduct.retailer_url), '_blank', 'noopener,noreferrer')
    await logExternalProductClick(outboundProduct, 'modal')
    setClickedProduct(null)
    setOpeningRetailer(false)
  }

  const pillStyle = (active: boolean, color = 'var(--ft-accent)') => ({
    padding: '0.4rem 0.85rem', borderRadius: 999, fontSize: '0.78rem', fontWeight: active ? 700 : 500,
    cursor: 'pointer', border: `1px solid ${active ? color : 'rgba(148,163,184,0.2)'}`,
    background: active ? `${color}18` : 'transparent', color: active ? color : 'var(--ft-text-secondary)',
    whiteSpace: 'nowrap' as const, minHeight: 36, flexShrink: 0 as const,
  })

  const productGridStyle: React.CSSProperties & { ['--ft-mobile-cols']?: number } = {
    display: 'grid',
    gridTemplateColumns: `repeat(${desktopColumns}, minmax(0, 1fr))`,
    gap: '1.1rem',
    '--ft-mobile-cols': mobileColumns,
  }

  const gridOptionButtonStyle = (active: boolean): React.CSSProperties => ({
    minWidth: 34,
    minHeight: 34,
    borderRadius: 999,
    border: `1px solid ${active ? '#00c2cb' : 'rgba(148,163,184,0.24)'}`,
    background: active ? 'rgba(0,194,203,0.16)' : 'transparent',
    color: active ? '#00c2cb' : 'var(--ft-text-secondary)',
    fontSize: 12,
    fontWeight: 900,
    cursor: 'pointer',
    fontFamily: 'inherit',
  })

  const mobileLayoutButtonStyle: React.CSSProperties = {
    minHeight: 42,
    borderRadius: 10,
    border: '2px solid rgba(0,194,203,0.62)',
    background: mobileColumns === 1 ? 'rgba(0,194,203,0.18)' : 'rgba(15,23,42,0.72)',
    color: '#00c2cb',
    padding: '0 14px',
    fontSize: 13,
    fontWeight: 900,
    cursor: 'pointer',
    fontFamily: 'inherit',
    boxShadow: mobileColumns === 1 ? '0 10px 24px rgba(0,194,203,0.16)' : 'none',
    whiteSpace: 'nowrap',
  }

  return (
    <div style={{ minHeight: 'calc(100vh - 58px)', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontFamily: 'system-ui', paddingTop: 64, paddingBottom: 80 }}>
      {legacyNotice && (
        <div role="status" aria-live="polite" style={{ maxWidth: 1100, margin: '0 auto 16px', padding: '0.75rem 1rem', border: '1px solid rgba(56,189,248,0.24)', borderRadius: 12, background: 'rgba(56,189,248,0.08)', color: 'var(--ft-text)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span>{legacyNotice}</span>
          <button type="button" onClick={() => setLegacyNotice(null)} aria-label="Dismiss saved-cart notice" style={{ minWidth: 44, minHeight: 44, border: 0, borderRadius: 8, background: 'transparent', color: 'var(--ft-text-secondary)', cursor: 'pointer', fontSize: 20 }}>×</button>
        </div>
      )}
      {deleteTarget && (
        <DeleteModal
          title={deleteTarget.title}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteTarget(null)}
          deleting={deleting}
        />
      )}
      {clickedProduct && (
        <RetailerModal
          product={clickedProduct}
          onCancel={() => setClickedProduct(null)}
          onContinue={continueToRetailer}
          opening={openingRetailer}
        />
      )}
      <BasketDrawer open={basketOpen} onClose={() => setBasketOpen(false)} onRetailer={openRetailerFromBasket} isIOSNative={isIOSNative} />
      <style jsx global>{`
        .ft-products-title-block {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex: 1 1 auto;
          min-width: 260px;
        }
        @media (max-width: 640px) {
          .ft-products-title-block {
            flex-basis: 100%;
            min-width: 0;
          }
          .ft-product-basket-button {
            height: 52px !important;
            min-width: 74px !important;
            padding: 0 16px !important;
          }
        }
        .ft-mobile-layout-button { display: none; }
        .ft-product-image {
          filter: brightness(1.14) saturate(1.06) contrast(1.02);
        }
        .ft-product-price-badge {
          position: absolute;
          top: 8px;
          right: 8px;
          z-index: 2;
          max-width: calc(100% - 56px);
          padding: 6px 8px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.84);
          border: 1px solid rgba(0, 194, 203, 0.38);
          box-shadow: 0 10px 26px rgba(0, 0, 0, 0.26);
          backdrop-filter: blur(10px);
          pointer-events: none;
        }
        .ft-product-price-badge * {
          line-height: 1.08 !important;
        }
        @media (max-width: 820px) {
          .ft-product-grid {
            grid-template-columns: repeat(var(--ft-mobile-cols, 2), minmax(0, 1fr)) !important;
          }
          .ft-grid-desktop-controls { display: none !important; }
          .ft-grid-density-row { display: none !important; }
          .ft-mobile-layout-button { display: inline-flex !important; align-items: center; justify-content: center; }
          .ft-products-tab-row {
            display: grid !important;
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
            gap: 8px !important;
          }
          .ft-products-tab-row > button {
            min-width: 0;
            justify-content: center;
          }
        }
        @media (max-width: 520px) {
          .ft-products-shell {
            max-width: none !important;
            padding-left: 6px !important;
            padding-right: 6px !important;
          }
          .ft-product-grid {
            grid-template-columns: repeat(var(--ft-mobile-cols, 2), minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
          .ft-product-grid > * {
            min-width: 0 !important;
          }
          .ft-product-card {
            border-radius: 12px !important;
            min-height: 0 !important;
          }
          .ft-mobile-one-col .ft-product-card {
            border-radius: 16px !important;
            min-height: 430px !important;
          }
          .ft-product-image-frame {
            height: 104px !important;
          }
          .ft-product-image {
            height: 104px !important;
            width: 100% !important;
          }
          .ft-mobile-one-col .ft-product-image-frame {
            height: 260px !important;
          }
          .ft-mobile-one-col .ft-product-image {
            height: 260px !important;
          }
          .ft-mobile-one-col .ft-product-card-description {
            display: -webkit-box !important;
            -webkit-line-clamp: 2 !important;
          }
          .ft-product-price-badge {
            top: 7px;
            right: 7px;
            padding: 5px 7px;
            max-width: calc(100% - 52px);
          }
          .ft-mobile-one-col .ft-product-price-badge {
            top: 12px;
            right: 12px;
            padding: 7px 10px;
          }
          .ft-mobile-one-col .ft-product-wishlist-control {
            top: 12px !important;
            left: 12px !important;
          }
          .ft-product-seller-avatar {
            width: 24px !important;
            height: 24px !important;
            min-width: 24px !important;
            border-radius: 50% !important;
            aspect-ratio: 1 / 1 !important;
            object-fit: cover !important;
          }
          .ft-product-card-description {
            display: none !important;
          }
          .ft-product-card-rating {
            gap: 3px !important;
          }
          .ft-product-card-rating span {
            font-size: 0.64rem !important;
          }
          .ft-product-card-seller-row {
            gap: 6px !important;
            padding-top: 6px !important;
          }
          .ft-product-card-delivery {
            display: none !important;
          }
          .ft-product-card-actions {
            align-items: stretch !important;
            flex-wrap: wrap !important;
            gap: 8px !important;
            padding-top: 4px !important;
          }
          .ft-product-card-cta-row {
            width: 100% !important;
            margin-left: 0 !important;
            display: grid !important;
            grid-template-columns: 44px minmax(0, 1fr) 38px !important;
            gap: 6px !important;
          }
          .ft-product-card-basket-btn,
          .ft-product-card-view-link,
          .ft-product-card-share-btn {
            width: 100% !important;
            min-height: 38px !important;
            justify-content: center !important;
            text-align: center !important;
            padding: 6px !important;
          }
          .ft-product-card-basket-btn,
          .ft-product-card-share-btn {
            font-size: 1rem !important;
          }
          .ft-product-card-view-link {
            font-size: 0.72rem !important;
          }
        }
      `}</style>
      <div className="ft-products-shell" style={{ maxWidth: 1480, margin: '0 auto', padding: '0 1.25rem 2rem' }}>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1.5rem' }}>
          <div className="ft-products-title-block">
            <div style={{ minWidth: 0 }}>
              <h1 style={{ fontSize: 'clamp(1.6rem,4vw,2.2rem)', fontWeight: 900, margin: '0 0 0.25rem', letterSpacing: '-0.5px' }}>{t('title')}</h1>
              <p style={{ color: 'var(--ft-text-tertiary)', margin: 0, fontSize: '0.9rem' }}>{t('foundCount', { count: activeTab === 'listings' ? mergedProducts.length : filtered.length })}</p>
            </div>
            {activeTab === 'listings' && <ProductBasketButton itemCount={basket.itemCount} onClick={openBasket} />}
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
            <select
              value={sortBy}
              onChange={e => setSortBy(e.target.value)}
              style={{ background: 'var(--ft-surface)', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 8, padding: '0.45rem 0.75rem', fontSize: '0.8rem', color: 'var(--ft-text-secondary)', cursor: 'pointer', minHeight: 36 }}>
              {SORT_OPTIONS.map(s => (
                <option key={s} value={s}>{({
                  Newest: t('sort.newest'),
                  'Top Rated': t('sort.topRated'),
                  Popular: t('sort.popular'),
                  'Price: Low': t('sort.priceLow'),
                  'Price: High': t('sort.priceHigh'),
                } as Record<string, string>)[s] ?? s}</option>
              ))}
            </select>
            <Link href="/products/new" onClick={e => { e.preventDefault(); void openCreateProduct() }} style={{ background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', color: '#fff', padding: '0.5rem 1.1rem', borderRadius: 9, fontWeight: 700, fontSize: '0.82rem', textDecoration: 'none', minHeight: 36, display: 'flex', alignItems: 'center' }}>
              ⬆ Upload Product
            </Link>
          </div>
        </div>

        <div className="ft-products-tab-row" style={{ display: 'flex', gap: 12, marginBottom: 24, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            onClick={() => setActiveTab('listings')}
            style={{
              padding: '10px 20px',
              borderRadius: 8,
              border: activeTab === 'listings' ? '2px solid #00c2cb' : '2px solid var(--ft-border-strong)',
              background: activeTab === 'listings' ? '#00c2cb22' : 'transparent',
              color: activeTab === 'listings' ? '#00c2cb' : 'var(--ft-text-secondary)',
              cursor: 'pointer',
              fontWeight: 600,
            }}
          >
            {t('tabs.listings')}
          </button>
          <button
              onClick={openFindOnlineTab}
            style={{
              padding: '10px 20px',
              borderRadius: 8,
              border: activeTab === 'find-online' ? '2px solid #00c2cb' : '2px solid var(--ft-border-strong)',
              background: activeTab === 'find-online' ? '#00c2cb22' : 'transparent',
              color: activeTab === 'find-online' ? '#00c2cb' : 'var(--ft-text-secondary)',
              cursor: 'pointer',
              fontWeight: 600,
            }}
          >
            🔍 {t('tabs.findOnline')}
          </button>
          {activeTab === 'listings' && (
            <button
              type="button"
              className="ft-mobile-layout-button"
              onClick={() => setMobileColumns(cols => cols === 1 ? 2 : 1)}
              style={mobileLayoutButtonStyle}
              aria-label={mobileColumns === 1 ? t('layout.switchTwo') : t('layout.switchOne')}
              title={mobileColumns === 1 ? t('layout.currentOne') : t('layout.currentTwo')}
            >
              {t('layout.button')}
            </button>
          )}
        </div>

        {activeTab === 'listings' && <>
          {/* Globalisation — location filter */}
          <div style={{ marginBottom: '0.75rem' }}>
              <LocationFilter
                location={filterLoc}
                onLocationChange={handleLocationFilterChange}
                radiusKm={radiusKm}
                onRadiusChange={setRadiusKm}
              country={countryFilter}
              onCountryChange={setCountryFilter}
              countryOptions={countryOptions}
            />
          </div>

          {/* Type filters */}
          <div style={{ display: 'flex', gap: '0.5rem', overflowX: 'auto', scrollbarWidth: 'none', paddingBottom: 2, marginBottom: '0.75rem' }}>
            {(['all','digital','physical'] as const).filter(type => !isIOSNative || type !== 'digital').map(type => (
              <button key={type} onClick={() => setTypeFilter(type)} style={pillStyle(typeFilter === type)}>
                {type === 'all' ? t('filters.allTypes') : type === 'digital' ? `💾 ${t('filters.digital')}` : `📦 ${t('filters.physical')}`}
              </button>
            ))}
          </div>

          {/* Category pills */}
          <div style={{
            display: 'flex',
            gap: '8px',
            overflowX: 'auto',
            paddingBottom: '8px',
            marginBottom: '1rem',
            scrollbarWidth: 'none',
            msOverflowStyle: 'none',
          }}>
            {ALL_CATEGORIES.map(c => (
              <button
                key={c.id}
                onClick={() => setCatFilter(c.id)}
                style={{
                  padding: '8px 16px',
                  borderRadius: '20px',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                  border: catFilter === c.id ? '2px solid #00c2cb' : '2px solid var(--ft-border-strong)',
                  background: catFilter === c.id ? '#00c2cb22' : 'transparent',
                  color: catFilter === c.id ? '#00c2cb' : 'var(--ft-text-secondary)',
                  cursor: 'pointer',
                  fontWeight: 600,
                  fontSize: '13px',
                  fontFamily: 'inherit',
                }}
              >
                {c.icon} {c.label}
              </button>
            ))}
          </div>

          {/* Price + rating */}
          <div style={{ display: 'flex', gap: '1.25rem', flexWrap: 'wrap', marginBottom: '1.25rem', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.8rem', color: 'var(--ft-text-tertiary)' }}>
              <span>{t('filters.maxPrice')} <strong style={{ color: 'var(--ft-text)' }}>{format(maxPrice === 500 ? 501 : maxPrice, 'GBP')}{maxPrice === 500 ? '+' : ''}</strong></span>
              <input type="range" min={5} max={500} step={5} value={maxPrice}
                onChange={e => setMaxPrice(Number(e.target.value))}
                style={{ accentColor: 'var(--ft-accent)', width: 100 }} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.8rem', color: 'var(--ft-text-tertiary)' }}>
              <span>{t('filters.minRating')}</span>
              {[0,3,4,4.5].map(r => (
                <button key={r} onClick={() => setMinRating(r)}
                  style={{ ...pillStyle(minRating === r), padding: '0.3rem 0.6rem', fontSize: '0.72rem', minHeight: 30 }}>
                  {r === 0 ? t('filters.any') : `${r}★+`}
                </button>
              ))}
            </div>
          </div>

          <div className="ft-grid-density-row" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: '1rem' }}>
            <div style={{ color: 'var(--ft-text-tertiary)', fontSize: 12, lineHeight: 1.4 }}>
              {t('layout.densityHelp')}
            </div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <div className="ft-grid-desktop-controls" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ color: 'var(--ft-text-secondary)', fontSize: 12, fontWeight: 800 }}>{t('layout.desktop')}</span>
                {([1, 2, 3, 4, 5] as const).map(cols => (
                  <button key={cols} type="button" onClick={() => setDesktopColumns(cols)} style={gridOptionButtonStyle(desktopColumns === cols)} aria-label={t('layout.desktopCols', { count: cols })}>
                    {cols}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Grid or empty state */}
          {loading ? (
            <div className={`ft-product-grid ${mobileColumns === 1 ? 'ft-mobile-one-col' : ''}`} style={productGridStyle}>
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} style={{ background: 'var(--ft-surface)', borderRadius: 14, height: 320, opacity: 0.5 }}>
                  <div style={{ height: 160, background: 'var(--ft-border-strong)', borderRadius: '14px 14px 0 0' }} />
                </div>
              ))}
            </div>
          ) : mergedProducts.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '4rem 1rem' }}>
              <div style={{ fontSize: '3.5rem', marginBottom: '1rem' }}>📦</div>
              <h2 style={{ fontSize: '1.4rem', fontWeight: 800, marginBottom: '0.5rem' }}>{t('empty.title')}</h2>
              <p style={{ color: 'var(--ft-text-tertiary)', marginBottom: '1.5rem' }}>
                {catFilter !== 'all' ? t('empty.category') : t('empty.filters')}
              </p>
              <Link href="/products/new" onClick={e => { e.preventDefault(); void openCreateProduct() }} style={{ display: 'inline-block', background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', color: '#fff', padding: '0.75rem 1.75rem', borderRadius: 10, fontWeight: 700, textDecoration: 'none' }}>
                {t('empty.listProduct')}
              </Link>
            </div>
          ) : (
            <>
              <div className={`ft-product-grid ${mobileColumns === 1 ? 'ft-mobile-one-col' : ''}`} style={productGridStyle}>
                {visibleProducts.map(entry => (
                  entry._type === 'community' ? (
                    <ProductCard
                      key={`community-${entry.item.id}`}
                      p={entry.item}
                      wishlist={wishlist}
                      onWishlist={handleWishlistToggle}
                      isOwner={isAdmin || (!!userId && entry.item.seller_id === userId)}
                      onDelete={handleDelete}
                      inBasket={communityBasketIds.has(entry.item.id)}
                      addingToBasket={basketBusyId === `community-${entry.item.id}`}
                      onAddToBasket={handleAddCommunityToBasket}
                      onOpen={openProductDetail}
                      onOpenSeller={openSellerProfile}
                    />
                  ) : (
                    <ExternalProductCard
                      key={`external-${entry.item.id}`}
                      product={entry.item}
                      onClick={handleExternalProductClick}
                      inBasket={externalBasketIds.has(entry.item.id)}
                      addingToBasket={basketBusyId === `external-${entry.item.id}`}
                      onSaveToBasket={handleSaveExternalToBasket}
                    />
                  )
                ))}
              </div>

              {hasMore && (
                <div
                  ref={infiniteScrollRef}
                  aria-live="polite"
                  style={{
                    width: '100%',
                    margin: '24px 0',
                    padding: '14px',
                    border: '1px solid rgba(51,65,85,0.8)',
                    borderRadius: '12px',
                    color: loadingMore ? 'var(--ft-accent)' : 'var(--ft-text-secondary)',
                    fontSize: '14px',
                    fontWeight: 600,
                    textAlign: 'center',
                    background: loadingMore ? 'rgba(56,189,248,0.08)' : 'transparent',
                  }}
                >
                  {loadingMore
                    ? t('loadingMore')
                    : t('moreRemaining', { count: mergedProducts.length - displayLimit })}
                </div>
              )}

              {!hasMore && mergedProducts.length > PRODUCTS_INITIAL_DISPLAY && (
                <p style={{
                  textAlign: 'center',
                  color: 'var(--ft-text-faint)',
                  fontSize: '13px',
                  padding: '24px 0',
                  margin: 0,
                }}>
                  {t('allLoaded', { count: mergedProducts.length })}
                </p>
              )}
            </>
          )}
        </>}

        {activeTab === 'find-online' && <FindOnlineTab />}
      </div>
    </div>
  )
}

export default function ProductsPage() {
  const tCommon = useTranslations('common')
  return (
    <Suspense fallback={<div style={{ paddingTop: 64, textAlign: 'center', color: 'var(--ft-text-tertiary)' }}>{tCommon('loading')}</div>}>
      <ProductsInner />
    </Suspense>
  )
}
