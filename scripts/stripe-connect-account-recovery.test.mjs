import assert from 'node:assert/strict'
import test from 'node:test'
import { getConnectAccountRecoveryBlockReason } from '../lib/stripe/connect-account-recovery.ts'

const safe = {
  currentCountry: 'IE',
  targetCountry: 'US',
  accountType: 'express',
  detailsSubmitted: false,
  chargesEnabled: false,
  payoutsEnabled: false,
  availableBalances: [{ amount: 0 }],
  pendingBalances: [{ amount: 0 }],
  hasDirectCharges: false,
  hasTransfers: false,
  hasPayouts: false,
  hasSellerOrders: false,
  hasSellerOrderItems: false,
  hasSettlementLedgerRows: false,
  hasFinalizedSettlementRows: false,
}

test('allows only a different-country, empty, incomplete Express account with no history', () => {
  assert.equal(getConnectAccountRecoveryBlockReason(safe), null)
})

test('blocks missing or unchanged country and non-Express accounts', () => {
  assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, currentCountry: null }), 'missing-country')
  assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, targetCountry: 'ie' }), 'same-country')
  assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, accountType: 'standard' }), 'not-express')
})

test('blocks submitted, active, or non-empty Stripe accounts', () => {
  assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, detailsSubmitted: true }), 'details-submitted')
  assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, chargesEnabled: true }), 'account-enabled')
  assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, payoutsEnabled: true }), 'account-enabled')
  assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, availableBalances: [{ amount: 1 }] }), 'nonzero-balance')
  assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, pendingBalances: [{ amount: Number.NaN }] }), 'nonzero-balance')
})

test('blocks any Stripe or FreeTrust financial history', () => {
  for (const key of ['hasDirectCharges', 'hasTransfers', 'hasPayouts']) {
    assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, [key]: true }), 'stripe-activity', key)
  }
  for (const key of ['hasSellerOrders', 'hasSellerOrderItems', 'hasSettlementLedgerRows', 'hasFinalizedSettlementRows']) {
    assert.equal(getConnectAccountRecoveryBlockReason({ ...safe, [key]: true }), 'freetrust-activity', key)
  }
})
