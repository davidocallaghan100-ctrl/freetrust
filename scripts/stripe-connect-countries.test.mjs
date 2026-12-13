import assert from 'node:assert/strict'
import test from 'node:test'
import {
  normalizeStripeConnectCountryCode,
  STRIPE_CONNECT_COUNTRY_CODES,
} from '../lib/stripe/connect-countries.ts'

test('allows EEA destinations and Stripe cross-border payout regions', () => {
  const expected = [
    'AT', 'BE', 'BG', 'CA', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI',
    'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV',
    'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'US',
  ]
  assert.deepEqual([...STRIPE_CONNECT_COUNTRY_CODES], expected)
})

test('normalizes valid country codes and rejects unsupported payout destinations', () => {
  assert.equal(normalizeStripeConnectCountryCode(' us '), 'US')
  assert.equal(normalizeStripeConnectCountryCode('ie'), 'IE')
  assert.equal(normalizeStripeConnectCountryCode('AE'), null)
  assert.equal(normalizeStripeConnectCountryCode(''), null)
  assert.equal(normalizeStripeConnectCountryCode(undefined), null)
})
