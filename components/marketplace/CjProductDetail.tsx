'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import type { CjPublicProduct } from '@/lib/fulfillment/cj-catalogue'
import {
  CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE,
  CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE,
  CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE,
  CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE,
  formatCjReturnAddress,
} from '@/lib/fulfillment/cj-compliance'

function euro(cents: number) {
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(cents / 100)
}

function returnMethodLabel(method: CjPublicProduct['returnMethod']) {
  return method === 'postal' ? 'Postal service' : method === 'courier' ? 'Courier' : 'Collection'
}

export default function CjProductDetail({ productId }: { productId: string }) {
  const [product, setProduct] = useState<CjPublicProduct | null>(null)
  const [loading, setLoading] = useState(true)
  const [buying, setBuying] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    fetch(`/api/products/cj/${encodeURIComponent(productId)}`, { cache: 'no-store' })
      .then(async (response) => {
        const payload = await response.json().catch(() => null) as { product?: CjPublicProduct; error?: string } | null
        if (!response.ok || !payload?.product) throw new Error(payload?.error ?? 'This product is no longer available.')
        if (!cancelled) setProduct(payload.product)
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'This product is temporarily unavailable.')
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [productId])

  async function checkout() {
    if (!product || buying) return
    setBuying(true)
    setError('')
    try {
      const response = await fetch('/api/checkout/cj', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ productId: product.id }),
      })
      const payload = await response.json().catch(() => null) as { url?: string; error?: string } | null
      if (response.status === 401) {
        window.location.href = `/login?redirect=${encodeURIComponent(window.location.pathname)}`
        return
      }
      if (!response.ok || !payload?.url) throw new Error(payload?.error ?? 'Checkout could not be started.')
      window.location.assign(payload.url)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Checkout could not be started.')
    } finally {
      setBuying(false)
    }
  }

  return (
    <main style={{ maxWidth: 1060, margin: '0 auto', padding: '24px 18px 56px', color: 'var(--ft-text)' }}>
      <Link href="/products/cj" style={{ color: 'var(--ft-accent)', textDecoration: 'none', fontSize: 14, fontWeight: 750 }}>← Supplier products</Link>
      {loading ? <p role="status" style={{ color: 'var(--ft-text-tertiary)', marginTop: 28 }}>Loading product…</p> : null}
      {!loading && !product ? (
        <section style={{ marginTop: 32, padding: 24, border: '1px solid var(--ft-border-strong)', borderRadius: 16, background: 'var(--ft-surface)' }}>
          <h1 style={{ marginTop: 0 }}>Product unavailable</h1>
          <p style={{ color: 'var(--ft-text-secondary)' }}>{error || 'This product is not currently available.'}</p>
          <Link href="/products" style={{ color: 'var(--ft-accent)' }}>Back to products</Link>
        </section>
      ) : null}
      {product ? (
        <section style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.05fr) minmax(290px, .95fr)', gap: 28, marginTop: 24 }}>
          <div style={{ display: 'grid', gap: 10, alignContent: 'start' }}>
            <div style={{ minHeight: 360, borderRadius: 18, overflow: 'hidden', background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {product.imageUrl ? <img src={product.imageUrl} alt={product.title} style={{ width: '100%', height: 360, objectFit: 'contain' }} /> : <span aria-hidden="true" style={{ fontSize: 56 }}>▱</span>}
            </div>
            {product.images.length > 1 ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,minmax(0,1fr))', gap: 8 }}>{product.images.slice(1, 5).map((image, index) => <img key={`${image}-${index}`} src={image} alt={`${product.title} image ${index + 2}`} loading="lazy" style={{ width: '100%', height: 88, objectFit: 'contain', background: 'var(--ft-surface)', borderRadius: 10 }} />)}</div> : null}
          </div>
          <div style={{ padding: '8px 0' }}>
            {product.category ? <p style={{ color: 'var(--ft-accent)', fontSize: 12, fontWeight: 850, textTransform: 'uppercase', letterSpacing: '.1em' }}>{product.category}</p> : null}
            <h1 style={{ fontSize: 'clamp(1.6rem,4vw,2.4rem)', lineHeight: 1.14, margin: '8px 0 12px' }}>{product.title}</h1>
            {product.variantLabel ? <p style={{ color: 'var(--ft-text-secondary)', margin: '0 0 16px' }}>{product.variantLabel}</p> : null}
            <strong style={{ fontSize: 26 }}>{euro(product.priceEurCents)}</strong>
            {product.description ? <div style={{ marginTop: 12 }}><strong>Product characteristics</strong><p style={{ color: 'var(--ft-text-secondary)', lineHeight: 1.7, whiteSpace: 'pre-line', margin: '6px 0 0' }}>{product.description}</p></div> : null}
            <div style={{ margin: '22px 0', padding: 16, borderRadius: 12, background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', color: 'var(--ft-text-secondary)', lineHeight: 1.6 }}>
              <div><strong style={{ color: 'var(--ft-text)' }}>Delivery area</strong> · Ireland</div>
              <div><strong style={{ color: 'var(--ft-text)' }}>Delivery arrangements</strong> · {product.deliveryDisclosure}</div>
              {product.shippingEstimate ? <div><strong style={{ color: 'var(--ft-text)' }}>Supplier estimate</strong> · {product.shippingEstimate} (not guaranteed)</div> : null}
              <div><strong style={{ color: 'var(--ft-text)' }}>Availability</strong> · In stock</div>
            </div>
            <section aria-label="Seller and price information" style={{ margin: '-8px 0 18px', padding: '14px 16px', borderRadius: 12, background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', color: 'var(--ft-text-secondary)', fontSize: 13, lineHeight: 1.65 }}>
              <div><strong style={{ color: 'var(--ft-text)' }}>Seller</strong> · {product.sellerDisplayName} (company no. {product.sellerCompanyNumber})</div>
              <div><strong style={{ color: 'var(--ft-text)' }}>Registered business address</strong> · {product.sellerRegisteredAddress}</div>
              <div><strong style={{ color: 'var(--ft-text)' }}>Seller contact</strong> · <a href={`mailto:${product.sellerContactEmail}`} style={{ color: 'var(--ft-accent)' }}>{product.sellerContactEmail}</a></div>
              <div style={{ marginTop: 8 }}><strong style={{ color: 'var(--ft-text)' }}>Price and additional charges</strong> · {product.priceAndChargesDisclosure}</div>
              <div style={{ marginTop: 8 }}><strong style={{ color: 'var(--ft-text)' }}>Manufacturer</strong> · {product.manufacturerName} ({product.manufacturerCountryCode})</div>
              {product.responsiblePersonName && product.responsiblePersonRole ? <div><strong style={{ color: 'var(--ft-text)' }}>EU responsible person</strong> · {product.responsiblePersonName} ({product.responsiblePersonRole.replaceAll('_', ' ')})</div> : null}
            </section>
            <p style={{ margin: '0 0 18px', padding: '12px 14px', borderRadius: 10, background: 'rgba(251,191,36,.08)', border: '1px solid rgba(251,191,36,.24)', color: 'var(--ft-text-secondary)', fontSize: 13, lineHeight: 1.6 }}>
              <strong style={{ color: 'var(--ft-text)' }}>Import charges:</strong> {product.noIossDisclosure}
            </p>
            <section aria-label="Returns, withdrawal and statutory consumer rights" style={{ margin: '0 0 18px', padding: '16px', borderRadius: 12, background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', color: 'var(--ft-text-secondary)', fontSize: 13, lineHeight: 1.65 }}>
              <h2 style={{ margin: '0 0 10px', color: 'var(--ft-text)', fontSize: 16 }}>Returns, withdrawal and your rights</h2>
              <p style={{ margin: '0 0 8px' }}>{CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE}</p>
              <p style={{ margin: '0 0 8px' }}>{CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE}</p>
              <p style={{ margin: '0 0 8px' }}>{CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE}</p>
              <p style={{ margin: '0 0 12px' }}>{CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE}</p>
              <div><strong style={{ color: 'var(--ft-text)' }}>Verified return destination</strong> · {formatCjReturnAddress(product.returnAddress)}</div>
              <div><strong style={{ color: 'var(--ft-text)' }}>Return method</strong> · {returnMethodLabel(product.returnMethod)}</div>
              <div><strong style={{ color: 'var(--ft-text)' }}>Change-of-mind return cost</strong> · {product.changeOfMindReturnCostPayer === 'consumer' ? 'You pay only the direct cost of return, as disclosed here before purchase.' : 'FreeTrust pays the direct cost of a change-of-mind return for this product.'}</div>
              {product.nonPostalReturnCostEstimate ? <div><strong style={{ color: 'var(--ft-text)' }}>{product.nonPostalReturnCostEstimate.basis === 'maximum' ? 'Maximum direct return cost' : 'Estimated direct return cost'}</strong> · {euro(product.nonPostalReturnCostEstimate.amountEurCents)} for a change-of-mind return that cannot normally be returned by post.</div> : null}
              <p style={{ margin: '10px 0 0' }}>These product-specific return arrangements and the applicable cost information are shown before you place your order. <Link href="/terms" style={{ color: 'var(--ft-accent)' }}>Read the Terms of Service</Link>.</p>
            </section>
            <button type="button" onClick={() => void checkout()} disabled={buying} style={{ width: '100%', minHeight: 50, border: 0, borderRadius: 11, background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', color: '#fff', fontSize: 16, fontWeight: 900, cursor: buying ? 'wait' : 'pointer', opacity: buying ? .7 : 1 }}>
              {buying ? 'Preparing secure checkout…' : `Order with obligation to pay · ${euro(product.priceEurCents)}`}
            </button>
            {error ? <p role="alert" style={{ color: 'var(--ft-danger)', fontSize: 13, lineHeight: 1.5 }}>{error}</p> : null}
            <p style={{ color: 'var(--ft-text-tertiary)', fontSize: 12, lineHeight: 1.6 }}>Checkout accepts Ireland delivery addresses only. Selecting Pay at checkout places an order with an obligation to pay. Supplier fulfilment starts only after confirmed payment.</p>
          </div>
        </section>
      ) : null}
      <style jsx>{`@media (max-width: 720px) { section[style*="grid-template-columns"] { grid-template-columns: minmax(0, 1fr) !important; gap: 18px !important; } }`}</style>
    </main>
  )
}
