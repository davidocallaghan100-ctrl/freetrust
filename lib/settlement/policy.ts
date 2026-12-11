import { calculateMarketplaceFeeBreakdown } from '../fees/config.ts'

export function computeMarketplaceFeeCents(grossCents: number, itemType: 'product' | 'service'): number {
  if (!Number.isSafeInteger(grossCents) || grossCents <= 0) throw new Error('Invalid marketplace gross amount')
  const fees = calculateMarketplaceFeeBreakdown(grossCents)
  if (!fees) throw new Error('Invalid marketplace gross amount')
  return fees.sellerFeeCents
}

export function buildHeldTransferIdempotencyKey(lineId: string, chargeId: string): string {
  if (!lineId || !chargeId) throw new Error('Held transfer idempotency key requires a line and charge id')
  return `order-line-${lineId}-${chargeId}`
}

export function buildDisputeRestoreIdempotencyKey(ledgerId: string, disputeId: string): string {
  if (!ledgerId || !disputeId) throw new Error('Dispute restoration idempotency key requires a ledger and dispute id')
  return `held-dispute-restore-${ledgerId}-${disputeId}`
}

export function buildExternalRefundReversalIdempotencyKey(refundId: string, ledgerId: string): string {
  if (!refundId || !ledgerId) throw new Error('External refund reversal idempotency key requires a refund and ledger id')
  return `ext-refund-${refundId}-${ledgerId}`
}

export async function createThenRecheckPayout<T>(input: {
  createAndPersist: () => Promise<T>
  recheckRefunds: () => Promise<unknown>
}): Promise<T> {
  const payout = await input.createAndPersist()
  await input.recheckRefunds()
  return payout
}

export type ExternalRefundAllocationInput = { ledger_id: string; amount_cents: number }

export function normalizeExternalRefundAllocations(
  value: unknown,
  expectedTotalCents?: number,
): ExternalRefundAllocationInput[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error('Provide between 1 and 100 settlement-line allocations')
  }

  const allocations: ExternalRefundAllocationInput[] = []
  const seen = new Set<string>()
  let total = 0
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each external refund allocation must be an object')
    }
    const candidate = item as Record<string, unknown>
    const ledgerId = typeof candidate.ledger_id === 'string' ? candidate.ledger_id.trim() : ''
    const amountCents = candidate.amount_cents
    if (!ledgerId || !Number.isSafeInteger(amountCents) || Number(amountCents) <= 0) {
      throw new Error('Provide unique settlement lines with positive whole-cent amounts')
    }
    if (seen.has(ledgerId)) throw new Error('A settlement line may be allocated only once')
    seen.add(ledgerId)
    total += Number(amountCents)
    if (!Number.isSafeInteger(total)) throw new Error('External refund allocation total is outside the safe integer range')
    allocations.push({ ledger_id: ledgerId, amount_cents: Number(amountCents) })
  }

  if (expectedTotalCents !== undefined) {
    if (!Number.isSafeInteger(expectedTotalCents) || expectedTotalCents <= 0 || total !== expectedTotalCents) {
      throw new Error('External refund allocations must exactly match the provider refund amount')
    }
  }
  return allocations
}

export function calculateExternalRefundRecovery(input: {
  action: 'recover_seller' | 'absorb_platform_loss'
  refundCents: number
  expectedSellerReversalCents: number
  actualSellerReversalCents: number
}) {
  const { action, refundCents, expectedSellerReversalCents, actualSellerReversalCents } = input
  if (!['recover_seller', 'absorb_platform_loss'].includes(action)
    || !Number.isSafeInteger(refundCents) || refundCents <= 0
    || !Number.isSafeInteger(expectedSellerReversalCents) || expectedSellerReversalCents < 0
    || !Number.isSafeInteger(actualSellerReversalCents) || actualSellerReversalCents < 0
    || actualSellerReversalCents > expectedSellerReversalCents
    || actualSellerReversalCents > refundCents
    || (action === 'absorb_platform_loss' && actualSellerReversalCents !== 0)) {
    throw new Error('External refund recovery amounts are invalid')
  }
  return {
    sellerReversalShortfallCents: action === 'recover_seller'
      ? expectedSellerReversalCents - actualSellerReversalCents
      : 0,
    platformLossCents: refundCents - actualSellerReversalCents,
  }
}

export function calculateDisputeReversalCents(transferAmountCents: number, alreadyReversedCents: number): number {
  if (!Number.isSafeInteger(transferAmountCents) || transferAmountCents <= 0
    || !Number.isSafeInteger(alreadyReversedCents) || alreadyReversedCents < 0
    || alreadyReversedCents > transferAmountCents) {
    throw new Error('Stripe transfer reversal amounts are invalid')
  }
  return transferAmountCents - alreadyReversedCents
}

export function stripeDisputeAdminAction(status: string): 'restore_seller' | 'confirm_chargeback' | null {
  if (['won', 'warning_closed', 'prevented'].includes(status)) return 'restore_seller'
  if (status === 'lost') return 'confirm_chargeback'
  return null
}

/** Only Stripe's documented terminal event/status pairs can be reconciled. */
export function isStripeDisputeAdminActionableEvent(eventType: string, status: string): boolean {
  return (eventType === 'charge.dispute.closed' && ['won', 'lost', 'warning_closed'].includes(status))
    || (eventType === 'charge.dispute.updated' && status === 'prevented')
}

export function stripeDisputeEventPriority(eventType: string, status: string): number {
  if (eventType === 'charge.dispute.closed') return 3
  if (eventType === 'charge.dispute.updated' && ['won', 'lost', 'warning_closed', 'prevented'].includes(status)) return 2
  if (eventType === 'charge.dispute.updated') return 1
  if (eventType === 'charge.dispute.created') return 0
  return -1
}

export type OrderedStripeDisputeEvent = {
  stripe_event_id: string
  dispute_id: string
  charge_id?: string
  event_type: string
  status: string
  event_created_at: string
  created_at?: string
}

export function compareStripeDisputeEvents(
  left: OrderedStripeDisputeEvent,
  right: OrderedStripeDisputeEvent,
): number {
  const eventTimeDifference = Date.parse(right.event_created_at) - Date.parse(left.event_created_at)
  if (eventTimeDifference) return eventTimeDifference
  const priorityDifference = stripeDisputeEventPriority(right.event_type, right.status)
    - stripeDisputeEventPriority(left.event_type, left.status)
  if (priorityDifference) return priorityDifference
  const insertedAtDifference = Date.parse(right.created_at ?? '') - Date.parse(left.created_at ?? '')
  if (insertedAtDifference) return insertedAtDifference
  // Match the database lock RPC's final deterministic event-id ordering.
  return right.stripe_event_id > left.stripe_event_id ? 1
    : right.stripe_event_id < left.stripe_event_id ? -1
      : 0
}

export function stripeTestModeReady(): boolean {
  return Boolean(
    process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')
      && process.env.VERCEL_ENV !== 'production',
  )
}

export type HeldPayoutMode = 'test' | 'live'

export type HeldPayoutPilotIdentity = {
  sellerId: string | null | undefined
  amountCents?: number
}

export type HeldPayoutEligibility = {
  enabled: boolean
  mode: HeldPayoutMode | null
  blockLegacyFallback: boolean
  reason: 'feature_disabled' | 'test_mode' | 'live_pilot_disabled' | 'seller_not_allowlisted' | 'order_over_cap' | 'invalid_live_pilot_config' | 'invalid_order_amount' | 'live_pilot'
}

export type HeldPayoutExtensionEligibility = {
  enabled: boolean
  mode: HeldPayoutMode | null
  blockLegacyFallback: boolean
  reason: 'feature_disabled' | 'unsupported_stripe_environment' | 'live_pilot_disabled' | 'seller_not_allowlisted' | 'invalid_order_amount' | 'order_over_cap' | 'invalid_live_pilot_config' | 'eligible'
}

export type HeldPayoutPolicyConfig = {
  marketplaceEnabled: boolean
  livePilotEnabled: boolean
  stripeSecretKey?: string
  vercelEnv?: string
  sellerIds?: string
  maxOrderEur?: string
}

const DEFAULT_HELD_PAYOUT_PILOT_MAX_ORDER_CENTS = 2_000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Settlement of an already-persisted held order must remain available when
 * admission flags are switched off. The Stripe key and deployment mode still
 * have to agree, and callers must supply identities loaded from saved order or
 * settlement records.
 */
export function isHeldPayoutProcessingEnvironmentSupported(config: HeldPayoutPolicyConfig): boolean {
  return (config.vercelEnv === 'production' && config.stripeSecretKey?.startsWith('sk_live_') === true)
    || (config.vercelEnv !== 'production' && config.stripeSecretKey?.startsWith('sk_test_') === true)
}

export function isHeldPayoutProcessingIdentityAllowed(
  config: HeldPayoutPolicyConfig,
  identity: HeldPayoutPilotIdentity,
): boolean {
  return isHeldPayoutProcessingEnvironmentSupported(config)
    && typeof identity.sellerId === 'string'
    && UUID_PATTERN.test(identity.sellerId)
    && Number.isSafeInteger(identity.amountCents)
    && Number(identity.amountCents) > 0
}

export function isHeldPayoutExtensionProcessingContextAllowed(
  config: HeldPayoutPolicyConfig,
  sellerIds: Array<string | null | undefined>,
  totalAmountCents: number,
): boolean {
  return isHeldPayoutProcessingEnvironmentSupported(config)
    && Number.isSafeInteger(totalAmountCents)
    && totalAmountCents > 0
    && sellerIds.length > 0
    && sellerIds.every(sellerId => typeof sellerId === 'string' && UUID_PATTERN.test(sellerId))
}

export function parseHeldPayoutPilotSellerIds(value?: string): Set<string> {
  return new Set((value ?? '')
    .split(',')
    .map(sellerId => sellerId.trim().toLowerCase())
    .filter(sellerId => UUID_PATTERN.test(sellerId)))
}

export function parseHeldPayoutPilotMaxOrderCents(value?: string): number | null {
  if (value === undefined) return DEFAULT_HELD_PAYOUT_PILOT_MAX_ORDER_CENTS
  const normalized = value.trim()
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(normalized)) return null
  const [whole, fraction = ''] = normalized.split('.')
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null
}

export function resolveHeldPayoutEligibility(input: {
  config: HeldPayoutPolicyConfig
  sellerId?: string | null
  amountCents?: number
}): HeldPayoutEligibility {
  const { config, sellerId, amountCents } = input
  if (!config.marketplaceEnabled) {
    return { enabled: false, mode: null, blockLegacyFallback: false, reason: 'feature_disabled' }
  }

  if (config.stripeSecretKey?.startsWith('sk_test_') && config.vercelEnv !== 'production') {
    return { enabled: true, mode: 'test', blockLegacyFallback: false, reason: 'test_mode' }
  }

  if (config.vercelEnv !== 'production' || !config.stripeSecretKey?.startsWith('sk_live_') || !config.livePilotEnabled) {
    return { enabled: false, mode: null, blockLegacyFallback: false, reason: 'live_pilot_disabled' }
  }

  const sellerIds = parseHeldPayoutPilotSellerIds(config.sellerIds)
  if (sellerIds.size === 0) {
    return { enabled: false, mode: 'live', blockLegacyFallback: false, reason: 'invalid_live_pilot_config' }
  }

  if (sellerId !== undefined && (!sellerId || !sellerIds.has(sellerId.trim().toLowerCase()))) {
    return { enabled: false, mode: 'live', blockLegacyFallback: false, reason: 'seller_not_allowlisted' }
  }

  const maxOrderCents = parseHeldPayoutPilotMaxOrderCents(config.maxOrderEur)
  if (maxOrderCents === null) {
    return {
      enabled: false,
      mode: 'live',
      blockLegacyFallback: sellerId !== undefined,
      reason: 'invalid_live_pilot_config',
    }
  }

  if (sellerId !== undefined && amountCents !== undefined) {
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      return { enabled: false, mode: 'live', blockLegacyFallback: true, reason: 'invalid_order_amount' }
    }
    if (amountCents > maxOrderCents) {
      return { enabled: false, mode: 'live', blockLegacyFallback: true, reason: 'order_over_cap' }
    }
  }

  return { enabled: true, mode: 'live', blockLegacyFallback: false, reason: 'live_pilot' }
}

/**
 * Basket/custom extensions always use the held-payout policy. Test mode and
 * the live pilot both require every seller to be allowlisted and the aggregate
 * buyer charge to fit the configured cap. A rejected extension must not fall
 * through to the legacy instant-transfer basket path when either held-payout
 * flag is enabled or a live Stripe key is configured.
 */
export function resolveHeldPayoutExtensionEligibility(input: {
  config: HeldPayoutPolicyConfig
  sellerIds: Array<string | null | undefined>
  totalAmountCents: number
}): HeldPayoutExtensionEligibility {
  const { config, sellerIds, totalAmountCents } = input
  const blockLegacyFallback = config.marketplaceEnabled
    || config.livePilotEnabled
    || config.stripeSecretKey?.startsWith('sk_live_') === true
  if (!config.marketplaceEnabled) {
    return { enabled: false, mode: null, blockLegacyFallback, reason: 'feature_disabled' }
  }

  if (!Number.isSafeInteger(totalAmountCents) || totalAmountCents <= 0) {
    return { enabled: false, mode: null, blockLegacyFallback: true, reason: 'invalid_order_amount' }
  }
  if (!sellerIds.length || sellerIds.some(sellerId => typeof sellerId !== 'string' || !UUID_PATTERN.test(sellerId))) {
    return { enabled: false, mode: null, blockLegacyFallback: true, reason: 'seller_not_allowlisted' }
  }

  const sellerAllowlist = parseHeldPayoutPilotSellerIds(config.sellerIds)
  if (!sellerAllowlist.size) {
    return { enabled: false, mode: null, blockLegacyFallback: true, reason: 'invalid_live_pilot_config' }
  }
  if (sellerIds.some(sellerId => !sellerAllowlist.has(sellerId!.trim().toLowerCase()))) {
    return { enabled: false, mode: null, blockLegacyFallback: true, reason: 'seller_not_allowlisted' }
  }
  const maxOrderCents = parseHeldPayoutPilotMaxOrderCents(config.maxOrderEur)
  if (maxOrderCents === null) {
    return { enabled: false, mode: null, blockLegacyFallback: true, reason: 'invalid_live_pilot_config' }
  }
  if (totalAmountCents > maxOrderCents) {
    return { enabled: false, mode: null, blockLegacyFallback: true, reason: 'order_over_cap' }
  }

  if (config.stripeSecretKey?.startsWith('sk_test_') && config.vercelEnv !== 'production') {
    return { enabled: true, mode: 'test', blockLegacyFallback: false, reason: 'eligible' }
  }

  if (!config.stripeSecretKey?.startsWith('sk_live_') || config.vercelEnv !== 'production') {
    return { enabled: false, mode: null, blockLegacyFallback: true, reason: 'unsupported_stripe_environment' }
  }
  if (!config.livePilotEnabled) {
    return { enabled: false, mode: 'live', blockLegacyFallback: true, reason: 'live_pilot_disabled' }
  }

  return { enabled: true, mode: 'live', blockLegacyFallback: false, reason: 'eligible' }
}

export function isHeldPayoutExtensionEventAllowed(input: {
  config: HeldPayoutPolicyConfig
  livemode: boolean
  sellerIds: Array<string | null | undefined>
  totalAmountCents: number
}): boolean {
  const { config, livemode, sellerIds, totalAmountCents } = input
  return livemode === (config.vercelEnv === 'production')
    && isHeldPayoutExtensionProcessingContextAllowed(config, sellerIds, totalAmountCents)
}

export function isHeldPayoutPolicyEventAllowed(input: {
  config: HeldPayoutPolicyConfig
  livemode: boolean
  identities: HeldPayoutPilotIdentity[]
}): boolean {
  const { config, livemode, identities } = input
  if (livemode !== (config.vercelEnv === 'production')
    || !isHeldPayoutProcessingEnvironmentSupported(config)) return false

  // Non-production test webhooks may include account-level events with no
  // matching held ledger row. Preserve the previous harmless test-mode path;
  // live events must always identify a persisted settlement row.
  if (!identities.length) return livemode === false

  return identities.every(identity => isHeldPayoutProcessingIdentityAllowed(config, identity))
}

export function computeReviewDeadline(deliveredAt: Date, fulfilmentType: 'service' | 'shipped'): Date {
  if (!Number.isFinite(deliveredAt.getTime())) throw new Error('Invalid delivery timestamp')
  const deadline = new Date(deliveredAt)
  deadline.setUTCDate(deadline.getUTCDate() + (fulfilmentType === 'service' ? 3 : 14))
  return deadline
}

export function calculateFullLineRefundAmountCents(input: {
  grossAmountCents: number
  buyerFeeCents: number
  buyerRefundedCents: number
  grossRefundedCents: number
}): number {
  const { grossAmountCents, buyerFeeCents, buyerRefundedCents, grossRefundedCents } = input
  if (!Number.isSafeInteger(grossAmountCents) || grossAmountCents <= 0
    || !Number.isSafeInteger(buyerFeeCents) || buyerFeeCents < 0
    || !Number.isSafeInteger(buyerRefundedCents) || buyerRefundedCents < 0
    || !Number.isSafeInteger(grossRefundedCents) || grossRefundedCents < 0) {
    throw new Error('Full-line refund contains invalid cents')
  }
  if (buyerRefundedCents !== 0 || grossRefundedCents !== 0) {
    throw new Error('A line with any prior refund cannot be refunded again during the full-line-only pilot')
  }
  const amountCents = grossAmountCents + buyerFeeCents
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new Error('Full-line refund total is outside the safe integer range')
  }
  return amountCents
}

export function assertFullHeldRefundAmountCents(
  input: {
    grossAmountCents: number
    buyerFeeCents: number
    buyerRefundedCents: number
    grossRefundedCents: number
  },
  requestedAmountCents: number,
): number {
  const expectedAmountCents = calculateFullLineRefundAmountCents(input)
  if (!Number.isSafeInteger(requestedAmountCents) || requestedAmountCents !== expectedAmountCents) {
    throw new Error('Held-payout refunds during the pilot must refund the full amount, including the buyer fee')
  }
  return expectedAmountCents
}

export function isHeldPayoutAppDisputeOutcomeAllowed(action: 'release' | 'refund', outcome: unknown): boolean {
  return action === 'release' ? outcome === 'seller' : outcome === 'buyer'
}

export function calculateRefundAllocation(input: {
  refundCents: number
  grossAmountCents: number
  buyerFeeCents: number
  buyerRefundedCents: number
  originalSellerAmountCents: number
  sellerReversedCents: number
}) {
  const values = Object.values(input)
  if (values.some(value => !Number.isSafeInteger(value) || value < 0) || input.refundCents <= 0 || input.grossAmountCents <= 0) {
    throw new Error('Refund allocation contains invalid cents')
  }
  const buyerTotalCents = input.grossAmountCents + input.buyerFeeCents
  if (input.buyerRefundedCents > buyerTotalCents || input.sellerReversedCents > input.originalSellerAmountCents) {
    throw new Error('Existing refund allocation exceeds the original line amount')
  }
  const remainingBuyerCents = buyerTotalCents - input.buyerRefundedCents
  if (input.refundCents > remainingBuyerCents) throw new Error('Refund amount exceeds the unrefunded line total')

  const targetSellerReversedCents = input.refundCents === remainingBuyerCents
    ? input.originalSellerAmountCents
    : Math.min(
      input.originalSellerAmountCents,
      Math.round(input.originalSellerAmountCents * (input.buyerRefundedCents + input.refundCents) / buyerTotalCents),
    )

  return {
    buyerTotalCents,
    remainingBuyerCents,
    sellerReversalCents: Math.max(0, targetSellerReversedCents - input.sellerReversedCents),
    totalSellerReversedCents: targetSellerReversedCents,
  }
}
