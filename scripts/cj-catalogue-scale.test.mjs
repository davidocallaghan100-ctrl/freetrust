import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('catalogue scale migration removes only the one-public-product-per-country ceiling', async () => {
  const migration = await readFile(new URL('../supabase/migrations/20261126190000_cj_catalogue_scale.sql', import.meta.url), 'utf8')

  assert.match(migration, /drop index if exists public\.cj_supplier_one_public_product_per_country_idx/i)
  assert.doesNotMatch(migration, /create\s+unique\s+index/i)
  assert.match(migration, /create index if not exists cj_supplier_catalogue_public_order_idx[\s\S]*?\(destination_country_code, created_at desc, id asc\)[\s\S]*?where is_public = true and status = 'active'/i)
})
