import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeServicePackages, resolveServicePackageSelection } from '../lib/service-packages.ts'

test('normalizes all package tiers in Basic, Standard, Premium order', () => {
  const result = normalizeServicePackages({
    premium: { name: 'Premium', price: '250', description: 'Complete growth plan', features: ['Lead research'], deliveryTime: '30 days', revisions: 2 },
    basic: { name: 'Basic', price: 50, description: '  Strategy session  ', features: [' Audit ', '', 7] },
    standard: { name: 'Standard', price: 125 },
    ignored: { name: 'Extra', price: 300 },
  })

  assert.deepEqual(result, [
    { key: 'basic', name: 'Basic', price: 50, description: 'Strategy session', features: ['Audit'], deliveryTime: '', revisions: '' },
    { key: 'standard', name: 'Standard', price: 125, description: '', features: [], deliveryTime: '', revisions: '' },
    { key: 'premium', name: 'Premium', price: 250, description: 'Complete growth plan', features: ['Lead research'], deliveryTime: '30 days', revisions: '2' },
  ])
})

test('uses standard tier labels and omits invalid, zero, negative, or non-numeric prices', () => {
  const result = normalizeServicePackages({
    basic: { name: '  ', price: 80 },
    standard: { name: 'Standard', price: 0 },
    premium: { name: 'Premium', price: true },
  })

  assert.deepEqual(result, [{ key: 'basic', name: 'Basic', price: 80, description: '', features: [], deliveryTime: '', revisions: '' }])
})

test('returns no packages for malformed or absent package data', () => {
  assert.deepEqual(normalizeServicePackages(null), [])
  assert.deepEqual(normalizeServicePackages([]), [])
  assert.deepEqual(normalizeServicePackages({ basic: 'not-an-object' }), [])
  assert.deepEqual(normalizeServicePackages({ basic: { price: 'not-a-number' } }), [])
})

test('selects the requested tier and defaults to Basic or the first valid tier', () => {
  const packages = {
    standard: { name: 'Standard', price: 120 },
    basic: { name: 'Basic', price: 50 },
    premium: { name: 'Premium', price: 250 },
  }

  assert.deepEqual(resolveServicePackageSelection(packages, 'STANDARD'), {
    options: [
      { key: 'basic', name: 'Basic', price: 50, description: '', features: [], deliveryTime: '', revisions: '' },
      { key: 'standard', name: 'Standard', price: 120, description: '', features: [], deliveryTime: '', revisions: '' },
      { key: 'premium', name: 'Premium', price: 250, description: '', features: [], deliveryTime: '', revisions: '' },
    ],
    selected: { key: 'standard', name: 'Standard', price: 120, description: '', features: [], deliveryTime: '', revisions: '' },
    valid: true,
  })
  assert.equal(resolveServicePackageSelection(packages).selected?.key, 'basic')
  assert.equal(resolveServicePackageSelection({ standard: { price: 120 } }).selected?.key, 'standard')
})

test('rejects unavailable tiers while preserving single-price legacy listings', () => {
  assert.equal(resolveServicePackageSelection({ basic: { price: 50 } }, 'premium').valid, false)
  assert.equal(resolveServicePackageSelection(null, 'standard').valid, false)
  assert.equal(resolveServicePackageSelection(null, 'basic').valid, true)
  assert.equal(resolveServicePackageSelection(null).valid, true)
})
