'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { isLegacyCartImportComplete, normalizeLegacyCartItems, serializeLegacyCartItems } from '@/lib/checkout/legacy-cart'

const LEGACY_CART_KEY = 'ft_cart'
const LEGACY_IMPORT_STATE_KEY = 'ft_cart_import_state_v1'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type SavedImportState = { importId: string; snapshot: string }
type ImportResponse = { error?: string; imported?: boolean; alreadyImported?: boolean; migratedCount?: number; importedCount?: number; unavailableCount?: number }

function readImportState(value: string | null): SavedImportState | null {
  if (!value) return null
  try {
    const state = JSON.parse(value) as Partial<SavedImportState>
    return typeof state.importId === 'string' && UUID_PATTERN.test(state.importId)
      && typeof state.snapshot === 'string'
      ? { importId: state.importId, snapshot: state.snapshot }
      : null
  } catch {
    return null
  }
}

function createImportId(): string {
  if (typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  window.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export default function LegacyCartPage() {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)

  const migrateAndOpenBasket = useCallback(async () => {
    setError(null)
    try {
      const rawCart = window.localStorage.getItem(LEGACY_CART_KEY)
      if (!rawCart) {
        router.replace('/products?basket=open')
        return
      }

      let parsedCart: unknown
      try {
        parsedCart = JSON.parse(rawCart)
      } catch {
        setError('Your saved cart could not be read. It has been left in this browser; please try again or contact support.')
        return
      }

      const items = normalizeLegacyCartItems(parsedCart)
      if (!items) {
        setError('Some saved cart details are invalid. Nothing was removed; please contact support before retrying.')
        return
      }
      if (items.length === 0) {
        window.localStorage.removeItem(LEGACY_CART_KEY)
        window.localStorage.removeItem(LEGACY_IMPORT_STATE_KEY)
        router.replace('/products?basket=open')
        return
      }

      const snapshot = serializeLegacyCartItems(items)
      const previous = readImportState(window.localStorage.getItem(LEGACY_IMPORT_STATE_KEY))
      if (previous && previous.snapshot !== snapshot) {
        setError('Your saved cart changed after an earlier transfer attempt. To avoid duplicate quantities, it was not uploaded again. The browser cart is untouched; open your FreeTrust basket and compare before retrying.')
        return
      }
      const importId = previous?.importId ?? createImportId()
      window.localStorage.setItem(LEGACY_IMPORT_STATE_KEY, JSON.stringify({ importId, snapshot }))

      const response = await fetch('/api/basket/import-legacy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          import_id: importId,
          items: items.map(item => ({ id: item.listingId, qty: item.quantity })),
        }),
      })
      const data = await response.json() as ImportResponse
      if (response.status === 401) {
        router.replace(`/login?redirect=${encodeURIComponent('/cart')}`)
        return
      }
      if (!response.ok || data.error) throw new Error(data.error ?? 'Could not safely move the saved cart. Please retry.')

      const importedCount = data.importedCount
      const unavailableCount = data.unavailableCount
      if (!isLegacyCartImportComplete(importedCount, items.length, unavailableCount)) {
        const moved = Number.isSafeInteger(data.migratedCount) ? Math.max(0, Number(data.migratedCount)) : 0
        const unavailable = Number.isSafeInteger(unavailableCount) ? Math.max(0, Number(unavailableCount)) : items.length
        setError(moved > 0
          ? `${moved} saved item${moved === 1 ? '' : 's'} moved into your FreeTrust basket; ${unavailable} item${unavailable === 1 ? ' is' : 's are'} unavailable. Your browser cart remains intact. Retry later to pick up any items that become available; imported items will not be duplicated.`
          : `None of the ${items.length} saved item${items.length === 1 ? ' is' : 's are'} currently available. Your browser cart remains intact; retry later or compare it with your FreeTrust basket.`)
        return
      }

      const currentRaw = window.localStorage.getItem(LEGACY_CART_KEY)
      let currentItems: ReturnType<typeof normalizeLegacyCartItems> = null
      try {
        currentItems = normalizeLegacyCartItems(currentRaw ? JSON.parse(currentRaw) : [])
      } catch {
        // Keep the cart untouched if another tab changed it while importing.
      }
      if (!currentItems || serializeLegacyCartItems(currentItems) !== snapshot) {
        setError('Your saved cart changed while it was moving. It was not cleared or re-imported; open your FreeTrust basket and compare the two carts before retrying.')
        return
      }

      window.localStorage.removeItem(LEGACY_CART_KEY)
      window.localStorage.removeItem(LEGACY_IMPORT_STATE_KEY)
      window.dispatchEvent(new Event('ft-cart-updated'))
      router.replace('/products?basket=open&legacy_cart=imported&legacy_unavailable=0')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not safely move the saved cart. Please retry.')
    }
  }, [router])

  useEffect(() => { void migrateAndOpenBasket() }, [migrateAndOpenBasket, retryCount])

  return (
    <main style={{ minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', display: 'grid', placeItems: 'center', padding: '88px 20px 32px', fontFamily: 'system-ui, sans-serif' }}>
      <section style={{ width: 'min(100%, 440px)', background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.14)', borderRadius: 18, padding: 24, textAlign: 'center', boxShadow: '0 20px 50px rgba(0,0,0,0.24)' }}>
        <div style={{ fontSize: 36, marginBottom: 10 }}>🧺</div>
        <h1 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 900 }}>Moving your saved cart</h1>
        {error ? (
          <>
            <p role="alert" style={{ color: 'var(--ft-danger)', fontSize: 13, lineHeight: 1.55 }}>{error}</p>
            <div style={{ display: 'grid', gap: 10, marginTop: 18 }}>
              <button type="button" onClick={() => setRetryCount(count => count + 1)} style={{ minHeight: 46, border: 0, borderRadius: 10, background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', color: '#fff', fontWeight: 850, cursor: 'pointer' }}>Try again</button>
              <button type="button" onClick={() => router.push('/products?basket=open')} style={{ minHeight: 44, border: '1px solid rgba(56,189,248,0.25)', borderRadius: 10, background: 'transparent', color: 'var(--ft-text)', fontWeight: 750, cursor: 'pointer' }}>Open my FreeTrust basket</button>
            </div>
          </>
        ) : (
          <p style={{ margin: 0, color: 'var(--ft-text-secondary)', fontSize: 13, lineHeight: 1.55 }}>Your saved products are being moved into your secure FreeTrust basket. This page will open it when the transfer is confirmed.</p>
        )}
        <p style={{ margin: '16px 0 0', color: 'var(--ft-text-tertiary)', fontSize: 11, lineHeight: 1.5 }}>Prices are rechecked from FreeTrust listings. Unavailable items are not added, and your saved cart is only cleared after the server confirms the transfer.</p>
        <Link href="/products" style={{ display: 'inline-block', marginTop: 16, color: 'var(--ft-accent)', fontSize: 12, textDecoration: 'none' }}>Browse products</Link>
      </section>
    </main>
  )
}
