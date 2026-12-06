const state = () => globalThis.__heldPayoutStripeWebhookTestState

export function createAdminClient() { return state().db }
export async function sendEmail() {}
export async function sendBasketSellerOrderEmails() {}
export async function insertNotification() {}
export async function logActivity() {}
export const FREETRUST_AD_FUNDING_TYPE = 'free-trust-ad-funding'
export async function handleAdFundingCheckoutSession() {}
export async function cancelHeldOrderBeforePayment() {}
export async function createHeldTransfer() {}
export function isHeldPayoutEventAllowed() { return true }
export function isHeldPayoutExtensionEventAllowed() { return true }
export function isHeldPayoutFlowEnabled() { return true }
export async function recordHeldPaymentAwaitingPayoutSetup() {}
export async function verifyManualPayoutSchedule() { return true }
export async function writeSettlementAudit() {}

export async function claimStripeEvent(event) {
  state().calls.claimed.push(event.id)
  return true
}

export async function completeStripeEvent(eventId, status) {
  state().calls.completed.push({ eventId, status })
}

export async function getHeldSettlementPilotIdentitiesForCharge(_db, chargeId) {
  state().calls.identityLookups.push(chargeId)
  return [{ sellerId: '11111111-1111-4111-8111-111111111111', amountCents: 10_500 }]
}

export async function handleHeldStripeDisputeEvent() {}

export async function confirmHeldRefundsFromChargeEvent(_db, _stripe, event) {
  state().calls.chargeRefunds.push(event.id)
}

export async function confirmHeldRefundsFromRefundEvent(_db, _stripe, event) {
  state().calls.refundUpdates.push(event.id)
}

export async function handleStripeAccountUpdated() {}
export function customOrderAmountCents() { return null }
export function customOrderTermsMatch() { return false }
