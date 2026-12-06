export async function claimStripeEvent(event) {
  const state = globalThis.__heldPayoutConnectTestState
  state.calls.claim.push(event.id)
  if (state.claimed.has(event.id)) return false
  state.claimed.add(event.id)
  return true
}

export async function completeStripeEvent(eventId, status) {
  globalThis.__heldPayoutConnectTestState.calls.complete.push({ eventId, status })
}
