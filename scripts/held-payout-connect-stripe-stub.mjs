export default class StripeTestStub {
  constructor() {
    this.webhooks = {
      constructEvent(body, signature, secret) {
        if (signature !== 'test-signature' || secret !== 'whsec_connect_runtime_test') {
          throw new Error('invalid test signature')
        }
        return JSON.parse(body)
      },
    }
    this.transfers = {
      async listReversals(transferId, params) {
        const state = globalThis.__heldPayoutConnectTestState
        state.calls.reversalLists.push({ transferId, params })
        if (!params.starting_after) return state.reversalPages[0]
        const next = state.reversalPages.find((page, index) =>
          state.reversalPages[index - 1]?.data?.at(-1)?.id === params.starting_after,
        )
        return next ?? { data: [], has_more: false }
      },
    }
  }
}
