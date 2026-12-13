export type ConnectAccountRecoverySnapshot = {
  currentCountry: string | null
  targetCountry: string
  accountType: string | null
  detailsSubmitted: boolean
  chargesEnabled: boolean
  payoutsEnabled: boolean
  availableBalances: Array<{ amount: number }>
  pendingBalances: Array<{ amount: number }>
  hasDirectCharges: boolean
  hasTransfers: boolean
  hasPayouts: boolean
  hasSellerOrders: boolean
  hasSellerOrderItems: boolean
  hasSettlementLedgerRows: boolean
  hasFinalizedSettlementRows: boolean
}

export type ConnectAccountRecoveryBlockReason =
  | 'missing-country'
  | 'same-country'
  | 'not-express'
  | 'details-submitted'
  | 'account-enabled'
  | 'nonzero-balance'
  | 'stripe-activity'
  | 'freetrust-activity'

/** Pure fail-closed policy; callers must treat failed evidence reads as errors, never as false. */
export function getConnectAccountRecoveryBlockReason(
  snapshot: ConnectAccountRecoverySnapshot,
): ConnectAccountRecoveryBlockReason | null {
  if (!snapshot.currentCountry || !snapshot.targetCountry) return 'missing-country'
  if (snapshot.currentCountry.toUpperCase() === snapshot.targetCountry.toUpperCase()) return 'same-country'
  if (snapshot.accountType !== 'express') return 'not-express'
  if (snapshot.detailsSubmitted) return 'details-submitted'
  if (snapshot.chargesEnabled || snapshot.payoutsEnabled) return 'account-enabled'
  if ([...snapshot.availableBalances, ...snapshot.pendingBalances]
    .some(balance => !Number.isSafeInteger(balance.amount) || balance.amount !== 0)) {
    return 'nonzero-balance'
  }
  if (snapshot.hasDirectCharges || snapshot.hasTransfers || snapshot.hasPayouts) return 'stripe-activity'
  if (snapshot.hasSellerOrders || snapshot.hasSellerOrderItems
    || snapshot.hasSettlementLedgerRows || snapshot.hasFinalizedSettlementRows) {
    return 'freetrust-activity'
  }
  return null
}
