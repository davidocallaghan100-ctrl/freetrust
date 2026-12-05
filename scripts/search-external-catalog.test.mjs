import assert from 'node:assert/strict'
import test from 'node:test'

import { createExternalCatalogHit, safeExternalUrl } from '../lib/search/externalCatalog.ts'

test('external product results are namespaced, labelled, and point to safe retailer URLs', () => {
  const hit = createExternalCatalogHit('product', {
    id: 'product-123',
    title: 'Organic Topsoil',
    retailer_name: 'Garden Store',
    retailer_url: 'https://shop.example/products/topsoil?ref=search',
    category: 'gardening',
    source: 'serpapi',
    thumbnail: 'https://images.example/topsoil.jpg',
    created_at: '2026-12-01T10:00:00Z',
  })

  assert.equal(hit?.id, 'external:product:product-123')
  assert.equal(hit?.type, 'product')
  assert.equal(hit?.external, true)
  assert.equal(hit?.sourceLabel, 'External retailer')
  assert.equal(hit?.url, 'https://shop.example/products/topsoil?ref=search')
  assert.equal(hit?.subtitle, 'Garden Store · gardening')
  assert.equal(hit?.thumbnailUrl, 'https://images.example/topsoil.jpg')
})

test('external Awin service results prefer the stored partner deep link', () => {
  const hit = createExternalCatalogHit('service', {
    id: 'service-456',
    title: 'Remote bookkeeping support',
    provider_name: 'Accountancy Partner',
    provider_url: 'https://provider.example/bookkeeping',
    awin_deeplink: 'https://awin.example/redirect?merchant=42',
    is_awin: true,
    source: 'awin',
    freetrust_category_id: 'business-consulting',
    service_type: 'remote',
    description: 'Monthly bookkeeping and reporting.',
  }, 'Monthly bookkeeping and reporting.')

  assert.equal(hit?.id, 'external:service:service-456')
  assert.equal(hit?.type, 'service')
  assert.equal(hit?.sourceLabel, 'Affiliate provider')
  assert.equal(hit?.url, 'https://awin.example/redirect?merchant=42')
  assert.equal(hit?.category, 'business-consulting')
  assert.equal(hit?.snippet, 'Monthly bookkeeping and reporting.')
})

test('a service without a safe Awin destination is labelled as an external provider', () => {
  const hit = createExternalCatalogHit('service', {
    id: 'service-without-awin-link',
    title: 'Local design advice',
    provider_name: 'Design Studio',
    provider_url: 'https://provider.example/design',
    is_awin: true,
    source: 'awin',
  })

  assert.equal(hit?.url, 'https://provider.example/design')
  assert.equal(hit?.sourceLabel, 'External provider')
})

test('legacy FreeTrust referral tags are stripped from external outbound links', () => {
  const hit = createExternalCatalogHit('product', {
    id: 'product-with-legacy-tags',
    title: 'Planter',
    retailer_name: 'Garden Store',
    retailer_url: 'https://shop.example/planter?utm_source=freetrust&utm_medium=referral&utm_campaign=external_catalogue&utm_content=old&sku=4',
    source: 'serpapi',
  })

  assert.equal(hit?.url, 'https://shop.example/planter?sku=4')
})

test('unsafe, credential-bearing, and malformed external URLs are rejected', () => {
  assert.equal(safeExternalUrl('javascript:alert(1)'), null)
  assert.equal(safeExternalUrl('ftp://shop.example/item'), null)
  assert.equal(safeExternalUrl('https://user:password@shop.example/item'), null)
  assert.equal(safeExternalUrl('http://127.0.0.1/item'), null)
  assert.equal(safeExternalUrl('https://service.local/item'), null)
  assert.equal(safeExternalUrl('not a URL'), null)
  assert.equal(createExternalCatalogHit('product', { id: 'x', title: 'No destination', retailer_url: 'javascript:alert(1)' }), null)
  assert.equal(createExternalCatalogHit('service', { id: 'y', title: 'No destination', provider_url: 'ftp://provider.example' }), null)
})
