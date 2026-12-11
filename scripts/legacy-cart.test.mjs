import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isLegacyCartImportComplete, normalizeLegacyCartItems, serializeLegacyCartItems } from '../lib/checkout/legacy-cart.ts'

const routeSource = readFileSync(new URL('../app/api/basket/import-legacy/route.ts', import.meta.url), 'utf8')
const migrationSource = readFileSync(new URL('../supabase/migrations/20261211170000_legacy_cart_basket_import.sql', import.meta.url), 'utf8')
const cartPageSource = readFileSync(new URL('../app/cart/page.tsx', import.meta.url), 'utf8')

test('normalizes listing ids and bounded quantities without trusting client metadata', () => {
  const firstId = '11111111-1111-4111-8111-111111111111'
  const secondId = '22222222-2222-4222-8222-222222222222'
  assert.deepEqual(normalizeLegacyCartItems([
    { id: secondId, qty: 3, title: 'client title', price: 0.01 },
    { id: firstId.toUpperCase(), quantity: 70 },
    { id: firstId, qty: 50 },
  ]), [
    { listingId: firstId, quantity: 99 },
    { listingId: secondId, quantity: 3 },
  ])
  assert.equal(serializeLegacyCartItems(normalizeLegacyCartItems([{ id: secondId, qty: 3 }, { id: firstId, qty: 2 }])),
    JSON.stringify([`${firstId}:2`, `${secondId}:3`]))
})

test('rejects malformed, unbounded, or non-product-like legacy payloads', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  assert.equal(normalizeLegacyCartItems(null), null)
  assert.equal(normalizeLegacyCartItems(Array.from({ length: 101 }, () => ({ id, qty: 1 }))), null)
  assert.equal(normalizeLegacyCartItems([{ id: 'not-a-uuid', qty: 1 }]), null)
  assert.equal(normalizeLegacyCartItems([{ id, qty: 0 }]), null)
  assert.equal(normalizeLegacyCartItems([{ id, qty: 1.5 }]), null)
  assert.equal(normalizeLegacyCartItems([{ id, qty: Number.MAX_SAFE_INTEGER + 1 }]), null)
})

test('legacy-cart clearing requires every unique saved listing to have been imported', () => {
  assert.equal(isLegacyCartImportComplete(2, 2, 0), true)
  assert.equal(isLegacyCartImportComplete(0, 2, 2), false)
  assert.equal(isLegacyCartImportComplete(1, 2, 1), false)
  assert.equal(isLegacyCartImportComplete(2, 2, 1), false)
  assert.equal(isLegacyCartImportComplete('2', 2, 0), false)
})

test('legacy import route uses authenticated identity, server listing checks, and ids/quantities only', () => {
  assert.match(routeSource, /authClient\.auth\.getUser\(\)/)
  assert.match(routeSource, /p_user_id: user\.id/)
  assert.match(routeSource, /p_items: normalizedItems\.map\(item => \(\{ listing_id: item\.listingId, quantity: item\.quantity \}\)\)/)
  // Production listings have no `type` column; physical/digital product_type is authoritative.
  assert.doesNotMatch(migrationSource, /listing\.type\s*=/)
  assert.match(migrationSource, /listing\.product_type IN \('physical', 'digital'\)/)
  assert.match(migrationSource, /listing\.status = 'active'/)
  assert.match(migrationSource, /to_jsonb\(listing\)->>'deleted_at' IS NULL/)
  assert.match(migrationSource, /to_jsonb\(listing\)->>'is_active'/)
  assert.match(migrationSource, /to_jsonb\(listing\)->>'active'/)
  assert.doesNotMatch(routeSource, /price|title/)
})

test('legacy import SQL is atomic, idempotent, and service-role-only', () => {
  assert.match(migrationSource, /CREATE TABLE IF NOT EXISTS public\.basket_legacy_cart_imports/)
  assert.match(migrationSource, /PRIMARY KEY \(user_id, import_id\)/)
  assert.match(migrationSource, /SECURITY DEFINER\s+SET search_path = public, pg_temp/i)
  assert.match(migrationSource, /ON CONFLICT \(user_id, import_id\) DO NOTHING/)
  assert.match(migrationSource, /Legacy cart import id reused with different contents/)
  assert.match(migrationSource, /CREATE TABLE IF NOT EXISTS public\.basket_legacy_cart_import_items/)
  assert.match(migrationSource, /ON CONFLICT \(user_id, import_id, listing_id\) DO NOTHING/)
  assert.match(migrationSource, /v_imported_count = v_total_count/)
  assert.match(migrationSource, /quantity = LEAST\(99, public\.basket_items\.quantity \+ EXCLUDED\.quantity\)/)
  assert.match(migrationSource, /REVOKE ALL ON FUNCTION[\s\S]*FROM PUBLIC, anon, authenticated/)
  assert.match(migrationSource, /GRANT EXECUTE ON FUNCTION[\s\S]*TO service_role/)
})

test('legacy cart page never initiates the obsolete client-priced checkout', () => {
  assert.match(cartPageSource, /fetch\('\/api\/basket\/import-legacy'/)
  assert.match(cartPageSource, /router\.replace\('\/products\?basket=open/)
  assert.doesNotMatch(cartPageSource, /fetch\('\/api\/checkout'/)
  assert.doesNotMatch(cartPageSource, /AppleGooglePayButton/)
  assert.match(cartPageSource, /isLegacyCartImportComplete\(importedCount, items\.length, unavailableCount\)/)
  assert.ok(cartPageSource.indexOf('isLegacyCartImportComplete') < cartPageSource.indexOf('window.localStorage.removeItem(LEGACY_CART_KEY)', cartPageSource.indexOf('const data = await response.json()')))
})
