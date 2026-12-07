import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeServicePackages } from '../lib/service-packages.ts'

test('normalizes all package tiers in Basic, Standard, Premium order', () => {
  const result = normalizeServicePackages({
    premium: { name: 'Premium', price: '250' },
    basic: { name: 'Basic', price: 50 },
    standard: { name: 'Standard', price: 125 },
    ignored: { name: 'Extra', price: 300 },
  })

  assert.deepEqual(result, [
    { key: 'basic', name: 'Basic', price: 50 },
    { key: 'standard', name: 'Standard', price: 125 },
    { key: 'premium', name: 'Premium', price: 250 },
  ])
})

test('uses standard tier labels and omits invalid, zero, negative, or non-numeric prices', () => {
  const result = normalizeServicePackages({
    basic: { name: '  ', price: 80 },
    standard: { name: 'Standard', price: 0 },
    premium: { name: 'Premium', price: true },
  })

  assert.deepEqual(result, [{ key: 'basic', name: 'Basic', price: 80 }])
})

test('returns no packages for malformed or absent package data', () => {
  assert.deepEqual(normalizeServicePackages(null), [])
  assert.deepEqual(normalizeServicePackages([]), [])
  assert.deepEqual(normalizeServicePackages({ basic: 'not-an-object' }), [])
  assert.deepEqual(normalizeServicePackages({ basic: { price: 'not-a-number' } }), [])
})
