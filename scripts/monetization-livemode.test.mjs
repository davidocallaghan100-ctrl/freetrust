import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { getStripeSecretLivemode } from '../lib/monetization/stripeMode.ts'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

test('Stripe key mode parsing accepts supported secret keys and fails closed for unknown prefixes', () => {
  assert.equal(getStripeSecretLivemode('sk_test_abc123'), false)
  assert.equal(getStripeSecretLivemode('rk_test_abc123'), false)
  assert.equal(getStripeSecretLivemode('sk_live_abc123'), true)
  assert.equal(getStripeSecretLivemode('rk_live_abc123'), true)
  assert.equal(getStripeSecretLivemode('  sk_test_abc123  '), false)
  assert.equal(getStripeSecretLivemode(undefined), null)
  assert.equal(getStripeSecretLivemode('pk_live_abc123'), null)
  assert.equal(getStripeSecretLivemode('sk_live_'), null)
})

test('mode-isolation migration refuses to infer existing billing rows and uses livemode in identity constraints', () => {
  const migration = read('../supabase/migrations/20261201130000_freetrust_monetization_livemode_isolation.sql')

  assert.match(migration, /if exists \(select 1 from public\.monetization_customers\)[\s\S]*monetization_checkout_intents[\s\S]*monetization_subscriptions[\s\S]*monetization_payments/)
  assert.match(migration, /explicit reviewed backfill/)
  assert.match(migration, /unique \(owner_type, owner_id, livemode\)/)
  assert.match(migration, /unique \(stripe_customer_id, livemode\)/)
  assert.match(migration, /unique \(stripe_subscription_id, livemode\)/)
  assert.match(migration, /unique \(stripe_checkout_session_id, livemode\)/)
  assert.match(migration, /unique \(stripe_invoice_id, livemode\)/)
  assert.match(migration, /foreign key \(stripe_subscription_id, livemode\)/)
  assert.match(migration, /on public\.monetization_subscriptions\(owner_type, owner_id, livemode\)[\s\S]*where status in \('incomplete', 'trialing', 'active', 'past_due', 'unpaid', 'paused'\)/)
  assert.match(migration, /on public\.monetization_checkout_intents\(owner_type, owner_id, livemode\)[\s\S]*where status = 'pending'/)
})

test('application reads, writes, and webhook classification scope subscription records by configured event mode', () => {
  const modeFilter = /\.eq\(['"]livemode['"],\s*livemode\)/
  const eventModeFilter = /\.eq\(["']livemode["'],\s*event\.livemode\)/

  assert.match(read('../lib/monetization/entitlements.ts'), modeFilter)
  assert.match(read('../lib/monetization/subscriptions.ts'), modeFilter)
  assert.match(read('../app/api/billing/owners/route.ts'), modeFilter)
  assert.match(read('../app/api/billing/checkout/route.ts'), modeFilter)
  assert.match(read('../app/api/billing/change/route.ts'), modeFilter)
  assert.match(read('../lib/monetization/webhooks.ts'), modeFilter)
  assert.match(read('../lib/monetization/webhooks.ts'), eventModeFilter)
  assert.match(read('../app/api/webhooks/stripe/route.ts'), eventModeFilter)

  const reporting = read('../supabase/migrations/20261128090600_admin_monetization_reporting.sql')
  assert.match(reporting, /where s\.livemode = true/)
  assert.match(reporting, /where p\.livemode = true/)
})
