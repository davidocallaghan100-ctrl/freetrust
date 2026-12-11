import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { basketLineEarningsCents, buildSellerAccountingEntries } from '../lib/orders/accounting.ts'

const invoiceRoute = readFileSync(new URL('../app/api/orders/[id]/invoice/route.ts', import.meta.url), 'utf8')

const versionedLine = (overrides = {}) => ({
  order_id: 'basket-order',
  seller_id: 'seller-a',
  title: 'Tea set',
  subtotal_cents: 1001,
  buyer_fee_cents: 50,
  seller_fee_cents: 50,
  platform_fee_cents: 50,
  seller_payout_cents: 951,
  buyer_fee_rate_bps: 500,
  seller_fee_rate_bps: 500,
  fee_policy_version: 'marketplace-fixed-5x5-v1',
  ...overrides,
})

test('basket line earnings validate versioned per-line fee snapshots', () => {
  assert.deepEqual(basketLineEarningsCents(versionedLine()), {
    grossCents: 1001,
    sellerFeeCents: 50,
    sellerPayoutCents: 951,
  })
  assert.equal(basketLineEarningsCents(versionedLine({ seller_payout_cents: 950 })), null)
  assert.equal(basketLineEarningsCents(versionedLine({ fee_policy_version: 'unknown' })), null)
})

test('basket line earnings preserve saved legacy fees and reject unreconciled rows', () => {
  assert.deepEqual(basketLineEarningsCents({ subtotal_cents: 5000, platform_fee_cents: 400, seller_payout_cents: 4600 }), {
    grossCents: 5000,
    sellerFeeCents: 400,
    sellerPayoutCents: 4600,
  })
  assert.equal(basketLineEarningsCents({ subtotal_cents: 5000, platform_fee_cents: 400, seller_payout_cents: 4500 }), null)
  assert.equal(basketLineEarningsCents({ subtotal_cents: 'bad' }), null)
})

test('seller accounting aggregates only that seller basket lines, once per order', () => {
  const orders = [
    { id: 'basket-order', type: 'product_basket', buyer_id: 'buyer-a', created_at: '2026-12-01T10:00:00Z', status: 'completed' },
    { id: 'ordinary-order', type: 'product', seller_id: 'seller-a', buyer_id: 'buyer-b', amount: 2000, created_at: '2026-12-02T10:00:00Z', status: 'completed' },
  ]
  const lines = [
    versionedLine({ subtotal_cents: 1001, seller_fee_cents: 50, seller_payout_cents: 951 }),
    versionedLine({ title: 'Cup', subtotal_cents: 501, buyer_fee_cents: 25, seller_fee_cents: 25, platform_fee_cents: 25, seller_payout_cents: 476 }),
    versionedLine({ seller_id: 'seller-b', subtotal_cents: 999, seller_fee_cents: 50, platform_fee_cents: 50, seller_payout_cents: 949 }),
    { ...versionedLine(), order_id: 'not-loaded-parent' },
  ]

  const entries = buildSellerAccountingEntries(orders, lines, 'seller-a')
  assert.ok(entries)
  assert.equal(entries.length, 2)
  assert.deepEqual(entries[0], {
    id: 'basket-order',
    sellerId: 'seller-a',
    invoiceNumber: null,
    date: '2026-12-01T10:00:00Z',
    buyerId: 'buyer-a',
    itemTitle: 'Basket items (2 lines)',
    type: 'product_basket',
    status: 'completed',
    lineCount: 2,
    earnings: { grossCents: 1502, sellerFeeCents: 75, sellerPayoutCents: 1427 },
  })
  assert.equal(buildSellerAccountingEntries(orders, [versionedLine({ seller_fee_cents: 42 })], 'seller-a'), null)
})

test('basket invoice authorization uses seller-owned order lines because parent seller_id is null', () => {
  assert.match(invoiceRoute, /order\.type !== 'product_basket' && order\.seller_id !== user\.id/)
  assert.match(invoiceRoute, /\.eq\('order_id', id\)[\s\S]*?\.eq\('seller_id', user\.id\)/)
  assert.match(invoiceRoute, /if \(!data\?\.length\) return NextResponse\.json\(\{ error: 'Forbidden' \}, \{ status: 403 \}\)/)
})
