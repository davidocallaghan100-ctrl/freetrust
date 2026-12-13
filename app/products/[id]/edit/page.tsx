'use client'

import { useState, useEffect, useRef } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { compressImage } from '@/lib/image-compression'
import dynamic from 'next/dynamic'
import type { DeliveryZoneValue } from '@/components/DeliveryZoneMap'

const DeliveryZonePicker = dynamic(() => import('@/components/DeliveryZonePicker'), { ssr: false })

const COUNTRY_OPTIONS: { code: string; name: string }[] = [
  { code: 'IE', name: 'Ireland' },
  { code: 'GB', name: 'United Kingdom' },
  { code: 'US', name: 'United States' },
  { code: 'CA', name: 'Canada' },
  { code: 'AU', name: 'Australia' },
  { code: 'DE', name: 'Germany' },
  { code: 'FR', name: 'France' },
  { code: 'ES', name: 'Spain' },
  { code: 'IT', name: 'Italy' },
  { code: 'NL', name: 'Netherlands' },
  { code: 'BE', name: 'Belgium' },
  { code: 'PT', name: 'Portugal' },
  { code: 'PL', name: 'Poland' },
  { code: 'SE', name: 'Sweden' },
  { code: 'NO', name: 'Norway' },
  { code: 'DK', name: 'Denmark' },
  { code: 'FI', name: 'Finland' },
  { code: 'CH', name: 'Switzerland' },
  { code: 'AT', name: 'Austria' },
  { code: 'NZ', name: 'New Zealand' },
  { code: 'JP', name: 'Japan' },
  { code: 'SG', name: 'Singapore' },
  { code: 'IN', name: 'India' },
  { code: 'BR', name: 'Brazil' },
  { code: 'MX', name: 'Mexico' },
  { code: 'ZA', name: 'South Africa' },
]

// ─── Types ────────────────────────────────────────────────────────────────────

type ListingForm = {
  title: string
  description: string
  price: string
  currency: string
  stock_qty: string
  condition: string
  tags: string
  shipping_options: string
  cover_image: string
  images: string[]
}

// ─── Hooks ────────────────────────────────────────────────────────────────────
//
// useIsNarrow — returns `true` when the viewport is narrower than
// `breakpoint` pixels. Starts at `false` so the SSR render matches
// desktop (avoids hydration mismatch), then flips on mount once we
// can actually read window.innerWidth. Updates on resize.
//
// Used for the Price/Currency + Stock/Condition grids below, which
// have no native CSS media query (the file uses inline styles, not
// Tailwind or CSS modules). Without this hook the 1fr 1fr grid stays
// fixed on mobile, producing cramped 130 px-wide inputs on iPhone SE.
function useIsNarrow(breakpoint = 480): boolean {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const check = () => setNarrow(window.innerWidth < breakpoint)
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [breakpoint])
  return narrow
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export default function EditListingPage() {
  const params = useParams()
  const router = useRouter()
  const id = typeof params.id === 'string' ? params.id : ''
  const supabase = createClient()
  const isNarrow = useIsNarrow(480)

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [notAllowed, setNotAllowed] = useState(false)
  const [saved, setSaved] = useState(false)
  const [productType, setProductType] = useState<'physical' | 'digital' | 'service'>('physical')
  const [error, setError] = useState<string | null>(null)

  // Delivery zone (physical products only)
  const [deliveryScope, setDeliveryScope] = useState<'local' | 'national' | 'international' | 'worldwide' | ''>('')
  const [deliveryZone, setDeliveryZone] = useState<DeliveryZoneValue | null>(null)
  const [deliveryCountries, setDeliveryCountries] = useState<string[]>([])
  const [deliveryNotes, setDeliveryNotes] = useState('')

  const fileInputRef = useRef<HTMLInputElement>(null)

  const [form, setForm] = useState<ListingForm>({
    title: '',
    description: '',
    price: '',
    currency: 'EUR',
    stock_qty: '',
    condition: 'new',
    tags: '',
    shipping_options: '',
    cover_image: '',
    images: [],
  })

  useEffect(() => {
    if (!id) return
    async function load() {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) { setNotAllowed(true); setLoading(false); return }

      const { data: listing, error: lstErr } = await supabase
        .from('listings')
        .select('*')
        .eq('id', id)
        .single()

      if (lstErr || !listing) { setNotAllowed(true); setLoading(false); return }
      if (listing.seller_id !== user.id) { setNotAllowed(true); setLoading(false); return }

      setProductType(listing.product_type || 'physical')
      setForm({
        title: listing.title || '',
        description: listing.description || '',
        price: listing.price?.toString() || '',
        currency: listing.currency || 'EUR',
        stock_qty: listing.stock_qty?.toString() || '',
        condition: listing.condition || 'new',
        tags: (listing.tags || []).join(', '),
        shipping_options: listing.shipping_options || '',
        cover_image: listing.cover_image || '',
        images: Array.isArray(listing.images) ? listing.images : [],
      })

      // Load existing delivery zone data
      if (listing.product_type === 'physical' || !listing.product_type) {
        setDeliveryScope(listing.delivery_scope || '')
        if (listing.delivery_origin_lat && listing.delivery_origin_lng) {
          setDeliveryZone({
            lat: Number(listing.delivery_origin_lat),
            lng: Number(listing.delivery_origin_lng),
            radiusKm: listing.delivery_radius_km ?? 25,
          })
        }
        setDeliveryCountries(listing.delivery_countries || [])
        setDeliveryNotes(listing.delivery_notes || '')
      }

      setLoading(false)
    }
    load().catch(() => { setNotAllowed(true); setLoading(false) })
  }, [id])

  function set(field: keyof ListingForm, value: string) {
    setForm(f => ({ ...f, [field]: value }))
  }

  async function handleImageUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setUploading(true)
    setError(null)
    // Route through /api/upload/media instead of direct client-to-Supabase
    // upload. That route is the one we hardened for mobile in commits
    // 1f9c98f + 097ecd2:
    //   * MIME sniffing from the extension when file.type is empty
    //     (older iOS / Android report '' for HEIC camera uploads)
    //   * 100% synthetic lowercase filename built from Date.now() +
    //     Math.random() + a MIME-derived extension, so Supabase Storage's
    //     path validator can't reject on uppercase ".HEIC" / spaces /
    //     parentheses / unicode filenames
    //   * Admin (service-role) client bypasses any RLS weirdness on the
    //     storage bucket
    //   * Full error diagnostics (code, message, hint) surfaced back in
    //     the response body instead of being swallowed
    //
    // Same pattern used by app/products/new/page.tsx, onboarding, and
    // the gig create flow — now all four product/service upload paths
    // route through the same hardened endpoint.
    try {
      // Client-side compression — mobile camera photos are 8–15 MB and
      // exceed Vercel's 4.5 MB body limit (HTTP 413). Shrinks to ~2 MB
      // before the request is built. Falls back to the original file
      // on any failure (HEIC without decoder, canvas error, etc.).
      const compressed = await compressImage(file, 2)
      const fd = new FormData()
      fd.append('file', compressed)
      fd.append('type', 'listing')
      const res = await fetch('/api/upload/media', { method: 'POST', body: fd })
      const data = await res.json().catch(() => ({} as { url?: string; error?: string }))
      if (!res.ok || !data.url) {
        console.error('[edit] image upload failed:', res.status, data)
        throw new Error(data.error ?? `Upload failed (HTTP ${res.status})`)
      }
      const url = data.url
      setForm(f => ({
        ...f,
        cover_image: f.cover_image || url,
        images: f.images.includes(url) ? f.images : [...f.images, url],
      }))
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Upload failed'
      console.error('[edit] handleImageUpload threw:', err)
      setError(msg)
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  function removeImage(url: string) {
    setForm(f => ({
      ...f,
      images: f.images.filter(i => i !== url),
      cover_image: f.cover_image === url ? (f.images.find(i => i !== url) || '') : f.cover_image,
    }))
  }

  function setCover(url: string) {
    setForm(f => ({ ...f, cover_image: url }))
  }

  async function handleSave() {
    if (!form.title.trim()) { setError('Title is required'); return }
    const price = parseFloat(form.price)
    if (isNaN(price) || price < 0) { setError('Enter a valid price'); return }

    if (productType === 'physical') {
      if (!deliveryScope) { setError('Please select a delivery scope'); return }
      if (deliveryScope === 'local' && !deliveryZone) { setError('Please click the map to set your delivery origin'); return }
      if (deliveryScope === 'national' && deliveryCountries.length === 0) { setError('Please select a country'); return }
    }

    setSaving(true)
    setError(null)

    const tags = form.tags.split(',').map(t => t.trim()).filter(Boolean)
    // text[] columns are sent as raw JS arrays. The PATCH handler at
    // app/api/listings/[id]/route.ts re-encodes them with
    // toPgTagArray / toPgUrlArray on the server, which sidesteps the
    // PostgREST JSON→text[] coercion bug. Encoding here too would
    // double-encode: toPgTagArray('{}') hits `!Array.isArray` and
    // returns '{}', wiping the value on every save.
    // See lib/supabase/text-array.ts for the bug history.
    const updates: Record<string, unknown> = {
      title: form.title.trim(),
      description: form.description.trim() || null,
      price,
      currency: form.currency,
      tags,
      cover_image: form.cover_image || null,
      images: form.images,
    }
    if (productType === 'physical') {
      updates.stock_qty = parseInt(form.stock_qty) || 0
      updates.condition = form.condition
      updates.shipping_options = form.shipping_options.trim() || null
      updates.delivery_scope = deliveryScope || null
      updates.delivery_origin_lat = deliveryZone?.lat ?? null
      updates.delivery_origin_lng = deliveryZone?.lng ?? null
      updates.delivery_radius_km = deliveryZone?.radiusKm ?? null
      updates.delivery_countries = deliveryCountries.length > 0 ? deliveryCountries : null
      updates.delivery_notes = deliveryNotes.trim() || null
    }

    // Route through the PATCH endpoint so:
    //   * text[] columns are pre-encoded server-side (avoids the
    //     "expected pattern" PostgREST bug — see lib/supabase/text-array.ts)
    //   * Supabase errors are logged in full to Vercel instead of being
    //     swallowed by the client
    //   * any column that isn't in the server allowlist is dropped
    //     safely rather than causing a schema-cache miss
    try {
      const res = await fetch(`/api/listings/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      })
      const data = await res.json().catch(() => ({}))
      setSaving(false)
      if (!res.ok) {
        // Log the full error for diagnosis — the server returns `error`
        // plus a `detail` object with code/details/hint from PostgREST.
        console.error('[edit] PATCH failed:', res.status, data)
        const detail = data?.detail
        const extra = detail
          ? ` (${[detail.code, detail.hint, detail.details].filter(Boolean).join(' · ')})`
          : ''
        setError(`${data?.error ?? 'Save failed'}${extra}`)
        return
      }
      setSaved(true)
      setTimeout(() => { setSaved(false); router.back() }, 1200)
    } catch (err: unknown) {
      setSaving(false)
      const msg = err instanceof Error ? err.message : 'Network error while saving'
      console.error('[edit] PATCH threw:', err)
      setError(msg)
    }
  }

  // ─── Theme ─────────────────────────────────────────────────────────────────
  const bg = 'var(--ft-product-page-bg)'
  const card = 'var(--ft-product-page-card)'
  const border = 'var(--ft-product-page-control-border)'
  const accent = 'var(--ft-product-page-accent)'
  const text = 'var(--ft-text)'
  const muted = 'var(--ft-text-tertiary)'
  const inputStyle = {
    width: '100%', background: 'var(--ft-product-page-input-bg)', border: '1px solid var(--ft-product-page-control-border)',
    borderRadius: 10, padding: '0.75rem 1rem', color: text, fontSize: '0.9rem',
    outline: 'none', boxSizing: 'border-box' as const,
  }
  const labelStyle = { fontSize: '0.8rem', fontWeight: 600, color: 'var(--ft-text-secondary)', marginBottom: 6, display: 'block' as const }

  if (loading) {
    return (
      <main style={{ minHeight: '100vh', background: bg, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ textAlign: 'center' }}>
          <div style={{ width: 36, height: 36, border: `3px solid ${border}`, borderTopColor: accent, borderRadius: '50%', animation: 'spin 0.8s linear infinite', margin: '0 auto 1rem' }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
          <p style={{ color: muted, fontSize: '0.85rem' }}>Loading…</p>
        </div>
      </main>
    )
  }

  if (notAllowed) {
    return (
      <main style={{ minHeight: '100vh', background: bg, display: 'flex', alignItems: 'center', justifyContent: 'center', color: text }}>
        <div style={{ textAlign: 'center', padding: '2rem' }}>
          <div style={{ fontSize: '2.5rem', marginBottom: '1rem' }}>🔒</div>
          <h2 style={{ fontWeight: 800, margin: '0 0 0.5rem' }}>Not authorised</h2>
          <p style={{ color: muted, marginBottom: '1.5rem' }}>Only the listing owner can edit this.</p>
          <button onClick={() => router.back()} style={{ background: accent, color: '#fff', border: 'none', borderRadius: 10, padding: '0.65rem 1.5rem', fontWeight: 700, cursor: 'pointer' }}>Go back</button>
        </div>
      </main>
    )
  }

  return (
    <main className="ft-page-content" style={{ minHeight: '100vh', background: bg, color: text, fontFamily: 'system-ui, sans-serif', paddingBottom: 100 }}>
      <style>{`
        input:focus, textarea:focus, select:focus { border-color: ${accent} !important; box-shadow: 0 0 0 3px var(--ft-product-page-accent-focus); }
        .img-thumb:hover .img-remove { opacity: 1 !important; }
      `}</style>

      <div style={{ maxWidth: 680, margin: '0 auto', padding: '0 1.25rem' }}>

        {/* Header — flexWrap so the title drops to its own line on
            very narrow viewports instead of overflowing or clipping. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '2rem', flexWrap: 'wrap' }}>
          <button onClick={() => router.back()} style={{ background: 'var(--ft-product-page-input-bg)', border: `1px solid ${border}`, borderRadius: 10, padding: '0.5rem 1rem', color: text, fontSize: '0.85rem', fontWeight: 600, cursor: 'pointer' }}>
            ← Back
          </button>
          <h1 style={{ fontSize: '1.4rem', fontWeight: 900, margin: 0 }}>Edit listing</h1>
        </div>

        {/* Error */}
        {error && (
          <div style={{ background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 10, padding: '0.75rem 1rem', color: 'var(--ft-danger)', fontSize: '0.85rem', marginBottom: '1.25rem' }}>
            {error}
          </div>
        )}

        {/* Images */}
        <section style={{ background: card, border: `1px solid ${border}`, borderRadius: 14, padding: '1.25rem', marginBottom: '1rem' }}>
          <h3 style={{ fontWeight: 700, fontSize: '0.95rem', margin: '0 0 1rem', color: text }}>📸 Photos</h3>

          {/* Image grid */}
          {form.images.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: 10, marginBottom: '1rem' }}>
              {form.images.map((url, i) => (
                <div key={i} className="img-thumb" style={{ position: 'relative', borderRadius: 10, overflow: 'hidden', aspectRatio: '1/1', border: `2px solid ${form.cover_image === url ? accent : border}`, cursor: 'pointer' }}
                  onClick={() => setCover(url)}>
                  <img src={url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                  {form.cover_image === url && (
                    <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, background: accent, color: '#fff', fontSize: '0.6rem', fontWeight: 700, textAlign: 'center', padding: '2px 0' }}>COVER</div>
                  )}
                  {/* Remove button — 44x44 to meet the Apple/Google
                      touch-target minimum. Was 22x22 which was
                      essentially impossible to tap accurately with a
                      finger and kept getting mis-tapped as a
                      set-cover gesture on the thumbnail underneath.
                      On mobile (isNarrow) we keep it always visible
                      because there's no hover state to reveal it. */}
                  <button className="img-remove" onClick={(e) => { e.stopPropagation(); removeImage(url) }}
                    style={{ position: 'absolute', top: 6, right: 6, background: 'rgba(239,68,68,0.9)', border: '2px solid rgba(15,23,42,0.65)', borderRadius: '50%', width: 44, height: 44, color: '#fff', fontSize: '1rem', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: isNarrow ? 1 : 0, transition: 'opacity 0.15s', lineHeight: 1, fontWeight: 700 }}>
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
          <p style={{ fontSize: '0.75rem', color: muted, marginBottom: '0.75rem' }}>Tap a photo to set it as the cover image.</p>

          {/* Upload button */}
          {/* accept list is explicit (not just image/*) so HEIC/HEIF
              iPhone camera photos are pickable on Android Chrome, which
              filters files not in the exact accept list. Matches the
              app/products/new/page.tsx input. */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif"
            onChange={handleImageUpload}
            style={{ display: 'none' }}
          />
          <button onClick={() => fileInputRef.current?.click()} disabled={uploading}
            style={{ background: 'var(--ft-product-page-accent-soft)', border: `1.5px dashed ${border}`, borderRadius: 10, padding: '0.75rem 1.25rem', color: uploading ? muted : accent, fontSize: '0.85rem', fontWeight: 600, cursor: uploading ? 'wait' : 'pointer', width: '100%' }}>
            {uploading ? '⏳ Uploading…' : '+ Add photo'}
          </button>
        </section>

        {/* Core details */}
        <section style={{ background: card, border: `1px solid ${border}`, borderRadius: 14, padding: '1.25rem', marginBottom: '1rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <h3 style={{ fontWeight: 700, fontSize: '0.95rem', margin: 0, color: text }}>📝 Details</h3>

          <div>
            <label style={labelStyle}>Title *</label>
            <input style={inputStyle} value={form.title} onChange={e => set('title', e.target.value)} placeholder="Listing title" maxLength={120} />
          </div>

          <div>
            <label style={labelStyle}>Description</label>
            <textarea style={{ ...inputStyle, minHeight: 140, resize: 'vertical' }} value={form.description} onChange={e => set('description', e.target.value)} placeholder="Describe what you're offering…" maxLength={2000} />
          </div>

          {/* Stack to 1 column below 480px so each input has the full
              content width. The 1fr 1fr grid was cramped to ~130 px
              per column on iPhone SE, making the number keypad touch
              targets unusable. */}
          <div style={{ display: 'grid', gridTemplateColumns: isNarrow ? '1fr' : '1fr 1fr', gap: '0.75rem' }}>
            <div>
              <label style={labelStyle}>Price *</label>
              <input style={inputStyle} type="number" min="0" step="0.01" value={form.price} onChange={e => set('price', e.target.value)} placeholder="0.00" />
            </div>
            <div>
              <label style={labelStyle}>Currency</label>
              <select style={inputStyle} value={form.currency} onChange={e => set('currency', e.target.value)}>
                <option value="EUR">EUR €</option>
                <option value="GBP">GBP £</option>
                <option value="USD">USD $</option>
              </select>
            </div>
          </div>

          <div>
            <label style={labelStyle}>Tags <span style={{ fontWeight: 400, color: muted }}>(comma-separated)</span></label>
            <input style={inputStyle} value={form.tags} onChange={e => set('tags', e.target.value)} placeholder="e.g. web design, React, freelance" />
          </div>
        </section>

        {/* Physical-only fields */}
        {productType === 'physical' && (
          <section style={{ background: card, border: `1px solid ${border}`, borderRadius: 14, padding: '1.25rem', marginBottom: '1rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <h3 style={{ fontWeight: 700, fontSize: '0.95rem', margin: 0, color: text }}>📦 Stock & Shipping</h3>

            {/* Same responsive stack as Price/Currency — one column
                below 480 px so the stock number pad and condition
                dropdown aren't squeezed. */}
            <div style={{ display: 'grid', gridTemplateColumns: isNarrow ? '1fr' : '1fr 1fr', gap: '0.75rem' }}>
              <div>
                <label style={labelStyle}>Stock quantity</label>
                <input style={inputStyle} type="number" min="0" value={form.stock_qty} onChange={e => set('stock_qty', e.target.value)} placeholder="0" />
              </div>
              <div>
                <label style={labelStyle}>Condition</label>
                <select style={inputStyle} value={form.condition} onChange={e => set('condition', e.target.value)}>
                  <option value="new">New</option>
                  <option value="like_new">Like New</option>
                  <option value="good">Good</option>
                  <option value="fair">Fair</option>
                </select>
              </div>
            </div>

            <div>
              <label style={labelStyle}>Shipping info</label>
              <input style={inputStyle} value={form.shipping_options} onChange={e => set('shipping_options', e.target.value)} placeholder="e.g. Free tracked delivery 3–5 days" maxLength={200} />
            </div>
          </section>
        )}

        {/* Delivery Zone — physical only */}
        {productType === 'physical' && (
          <section style={{ background: card, border: `1px solid ${border}`, borderRadius: 14, padding: '1.25rem', marginBottom: '1rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h3 style={{ fontWeight: 700, fontSize: '0.95rem', margin: 0, color: text }}>🚚 Delivery Zone</h3>
              <span style={{ fontSize: '11px', color: '#ef4444', fontWeight: 600 }}>required</span>
            </div>
            <p style={{ margin: 0, color: muted, fontSize: '13px' }}>Showcase this product in the marketplace and choose where buyers can receive it.</p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {(['local', 'national', 'international', 'worldwide'] as const).map((scope) => (
                <label key={scope} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', cursor: 'pointer', color: '#e5e7eb' }}>
                  <input
                    type="radio"
                    name="deliveryScope"
                    value={scope}
                    checked={deliveryScope === scope}
                    onChange={() => setDeliveryScope(scope)}
                    style={{ accentColor: accent, marginTop: '2px', flexShrink: 0 }}
                  />
                  <span style={{ fontSize: '14px' }}>
                    {scope === 'local' && <><strong>📍 Local</strong> — set a delivery radius on the map</>}
                    {scope === 'national' && <><strong>🏴 National</strong> — deliver within a country</>}
                    {scope === 'international' && <><strong>✈️ International</strong> — select specific countries</>}
                    {scope === 'worldwide' && <><strong>🌍 Worldwide</strong> — deliver anywhere</>}
                  </span>
                </label>
              ))}
            </div>

            {deliveryScope === 'local' && (
              <DeliveryZonePicker value={deliveryZone} onChange={setDeliveryZone} />
            )}

            {deliveryScope === 'national' && (
              <div>
                <label style={labelStyle}>Country</label>
                <select
                  value={deliveryCountries[0] || 'IE'}
                  onChange={(e) => setDeliveryCountries([e.target.value])}
                  style={{ ...inputStyle, maxWidth: 300 }}
                >
                  {COUNTRY_OPTIONS.map((c) => (
                    <option key={c.code} value={c.code}>{c.name}</option>
                  ))}
                </select>
              </div>
            )}

            {deliveryScope === 'international' && (
              <div>
                <label style={labelStyle}>Select countries</label>
                {deliveryCountries.length > 0 && (
                  <p style={{ color: muted, fontSize: 12, marginBottom: 8, marginTop: 4 }}>
                    {deliveryCountries.length} countr{deliveryCountries.length === 1 ? 'y' : 'ies'} selected: {deliveryCountries.join(', ')}
                  </p>
                )}
                <div style={{
                  maxHeight: 220,
                  overflowY: 'auto',
                  border: '1px solid #374151',
                  borderRadius: 8,
                  background: 'var(--ft-bg)',
                }}>
                  {COUNTRY_OPTIONS.map((c) => {
                    const checked = deliveryCountries.includes(c.code)
                    return (
                      <label key={c.code} style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        padding: '10px 14px',
                        cursor: 'pointer',
                        borderBottom: '1px solid #1f2937',
                        background: checked ? 'rgba(139,92,246,0.08)' : 'transparent',
                      }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setDeliveryCountries((prev) =>
                              checked ? prev.filter((x) => x !== c.code) : [...prev, c.code]
                            )
                          }
                          style={{ accentColor: '#8b5cf6', width: 18, height: 18, flexShrink: 0 }}
                        />
                        <span style={{ fontSize: 14, color: '#e5e7eb' }}>{c.name}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}

            <div>
              <label style={labelStyle}>Delivery notes (optional, max 200 chars)</label>
              <textarea
                value={deliveryNotes}
                onChange={(e) => setDeliveryNotes(e.target.value.slice(0, 200))}
                placeholder="e.g. Free delivery on orders over €50, 2–3 business days…"
                rows={3}
                style={{ ...inputStyle, resize: 'vertical' }}
              />
              <p style={{ color: muted, fontSize: 12, marginTop: 4 }}>{deliveryNotes.length}/200</p>
            </div>
          </section>
        )}

        {/* Save button */}
        <button onClick={handleSave} disabled={saving || saved}
          style={{ width: '100%', background: saved ? 'rgba(52,211,153,0.2)' : 'linear-gradient(135deg,#8b5cf6,#6d28d9)', color: saved ? '#34d399' : '#fff', border: saved ? '1.5px solid rgba(52,211,153,0.4)' : 'none', borderRadius: 12, padding: '1rem', fontWeight: 800, fontSize: '1rem', cursor: saving || saved ? 'default' : 'pointer', boxShadow: saved ? 'none' : '0 4px 20px rgba(139,92,246,0.3)', transition: 'all 0.2s', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
          {saving ? '💾 Saving…' : saved ? '✓ Saved!' : 'Save changes'}
        </button>
      </div>
    </main>
  )
}
