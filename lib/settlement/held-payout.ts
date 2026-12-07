import Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createHash } from 'node:crypto'
import {
  buildHeldTransferIdempotencyKey,
  assertFullHeldRefundAmountCents,
  calculateFullLineRefundAmountCents,
  calculateRefundAllocation,
  createThenRecheckPayout,
  isHeldPayoutAppDisputeOutcomeAllowed,
  isHeldPayoutExtensionEventAllowed as resolveHeldPayoutExtensionEventAllowed,
  isHeldPayoutExtensionProcessingContextAllowed,
  isHeldPayoutPolicyEventAllowed,
  isHeldPayoutProcessingEnvironmentSupported as resolveHeldPayoutProcessingEnvironmentSupported,
  isHeldPayoutProcessingIdentityAllowed as resolveHeldPayoutProcessingIdentityAllowed,
  resolveHeldPayoutEligibility,
  resolveHeldPayoutExtensionEligibility,
  type HeldPayoutExtensionEligibility,
  type HeldPayoutPilotIdentity,
} from '@/lib/settlement/policy'

export { computeMarketplaceFeeCents, computeReviewDeadline, stripeTestModeReady } from '@/lib/settlement/policy'

export const HELD_PAYOUT_FLAG = 'MARKETPLACE_HELD_PAYOUTS_ENABLED'
export const HELD_PAYOUT_LIVE_PILOT_FLAG = 'HELD_PAYOUTS_LIVE_PILOT'
export const HELD_PAYOUT_PILOT_SELLERS = 'HELD_PAYOUTS_PILOT_SELLER_IDS'
export const HELD_PAYOUT_PILOT_MAX_ORDER_EUR = 'HELD_PAYOUTS_PILOT_MAX_ORDER_EUR'

function heldPayoutPolicyConfig() {
  return {
    marketplaceEnabled: process.env[HELD_PAYOUT_FLAG] === 'true',
    livePilotEnabled: process.env[HELD_PAYOUT_LIVE_PILOT_FLAG] === 'true',
    stripeSecretKey: process.env.STRIPE_SECRET_KEY,
    vercelEnv: process.env.VERCEL_ENV,
    sellerIds: process.env[HELD_PAYOUT_PILOT_SELLERS],
    maxOrderEur: process.env[HELD_PAYOUT_PILOT_MAX_ORDER_EUR],
  }
}

export function heldPayoutsEnabled(): boolean {
  return process.env[HELD_PAYOUT_FLAG] === 'true'
}

export function isHeldPayoutFlowEnabled(sellerId?: string | null, amountCents?: number): boolean {
  return resolveHeldPayoutEligibility({ config: heldPayoutPolicyConfig(), sellerId, amountCents }).enabled
}

export function getHeldPayoutEligibility(sellerId?: string | null, amountCents?: number) {
  return resolveHeldPayoutEligibility({ config: heldPayoutPolicyConfig(), sellerId, amountCents })
}

export function getHeldPayoutExtensionEligibility(sellerIds: Array<string | null | undefined>, totalAmountCents: number) {
  return resolveHeldPayoutExtensionEligibility({
    config: heldPayoutPolicyConfig(),
    sellerIds,
    totalAmountCents,
  })
}

export function isHeldPayoutExtensionEventAllowed(
  livemode: boolean,
  sellerIds: Array<string | null | undefined>,
  totalAmountCents: number,
): boolean {
  return resolveHeldPayoutExtensionEventAllowed({
    config: heldPayoutPolicyConfig(),
    livemode,
    sellerIds,
    totalAmountCents,
  })
}

export function heldPayoutExtensionBlockMessage(reason: HeldPayoutExtensionEligibility['reason']): string {
  switch (reason) {
    case 'feature_disabled':
      return 'The held-payout pilot is unavailable for this order.'
    case 'unsupported_stripe_environment':
      return 'Held-payout checkout is unavailable in this Stripe environment.'
    case 'live_pilot_disabled':
      return 'The live held-payout pilot is not enabled for this order.'
    case 'seller_not_allowlisted':
      return 'Every seller in this order must be approved for the held-payout pilot.'
    case 'invalid_order_amount':
      return 'The order total is invalid for held-payout checkout.'
    case 'order_over_cap':
      return 'The order total exceeds the held-payout pilot maximum.'
    case 'invalid_live_pilot_config':
      return 'The held-payout pilot is not configured for this order.'
    case 'eligible':
      return 'The held-payout order is eligible.'
  }
}

export function isHeldPayoutEventAllowed(livemode: boolean, identities: HeldPayoutPilotIdentity[] = []): boolean {
  return isHeldPayoutPolicyEventAllowed({
    config: heldPayoutPolicyConfig(),
    livemode,
    identities,
  })
}

export function isHeldPayoutProcessingEnvironmentAvailable(): boolean {
  return resolveHeldPayoutProcessingEnvironmentSupported(heldPayoutPolicyConfig())
}

export function isHeldPayoutProcessingIdentityAvailable(identity: HeldPayoutPilotIdentity): boolean {
  return resolveHeldPayoutProcessingIdentityAllowed(heldPayoutPolicyConfig(), identity)
}

export function isHeldPayoutExtensionProcessingContextAvailable(
  sellerIds: Array<string | null | undefined>,
  totalAmountCents: number,
): boolean {
  return isHeldPayoutExtensionProcessingContextAllowed(heldPayoutPolicyConfig(), sellerIds, totalAmountCents)
}

export function assertHeldPayoutProcessingAllowed(identities: HeldPayoutPilotIdentity[]): void {
  if (!isHeldPayoutProcessingEnvironmentAvailable()) {
    throw new Error('Held-payout processing is unavailable for the configured Stripe environment')
  }
  if (!identities.length || identities.some(identity => !isHeldPayoutProcessingIdentityAvailable(identity))) {
    throw new Error('Held-payout processing requires persisted seller identities and positive amounts')
  }
}

async function assertHeldAppDisputeAllowsSettlement(input: {
  db: SupabaseClient
  orderId: string
  action: 'release' | 'refund'
  orderStatus: string
}) {
  const { data: activeDisputes, error } = await input.db.from('disputes')
    .select('status, resolved_in_favour_of, resolved_at, closed_at')
    .eq('order_id', input.orderId)
    .is('closed_at', null)
  if (error || !activeDisputes) {
    throw new Error(`Could not verify app-dispute state before ${input.action}: ${error?.message ?? 'no dispute result returned'}`)
  }

  if (activeDisputes.some(dispute => dispute.status !== 'reviewing'
    || !dispute.resolved_at
    || !isHeldPayoutAppDisputeOutcomeAllowed(input.action, dispute.resolved_in_favour_of))) {
    throw new Error(`An unresolved or split app dispute blocks this held-payout ${input.action}`)
  }

  if (['disputed', 'chargeback_open'].includes(input.orderStatus)) {
    const { data: latestDecision, error: decisionError } = await input.db.from('disputes')
      .select('status, resolved_in_favour_of, resolved_at')
      .eq('order_id', input.orderId)
      .is('closed_at', null)
      .not('resolved_at', 'is', null)
      .order('resolved_at', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (decisionError) throw new Error(`Could not verify the latest app-dispute decision before ${input.action}: ${decisionError.message}`)
    if (!latestDecision || latestDecision.status !== 'reviewing'
      || !isHeldPayoutAppDisputeOutcomeAllowed(input.action, latestDecision.resolved_in_favour_of)) {
      throw new Error(`A disputed order requires a matching buyer/seller decision before held-payout ${input.action}`)
    }
  }
}

async function assertHeldBasketLineAppDisputeAllowsSettlement(input: {
  db: SupabaseClient
  orderId: string
  orderLineId: string
  action: 'release' | 'refund'
}) {
  const { data: disputes, error } = await input.db.from('disputes')
    .select('order_item_id, status, resolved_in_favour_of, resolved_at')
    .eq('order_id', input.orderId)
    .is('closed_at', null)
  if (error || !disputes) {
    throw new Error(`Could not verify basket item app-dispute state before ${input.action}`)
  }

  const relevantDisputes = disputes.filter(dispute =>
    dispute.order_item_id === null || dispute.order_item_id === input.orderLineId,
  )
  if (input.action === 'refund') {
    if (relevantDisputes.length > 0) {
      throw new Error('An open or split app dispute keeps this basket item held against refund')
    }
    return
  }

  if (relevantDisputes.some(dispute => dispute.status !== 'reviewing'
    || !dispute.resolved_at
    || !isHeldPayoutAppDisputeOutcomeAllowed('release', dispute.resolved_in_favour_of))) {
    throw new Error('An unresolved, buyer-favourable, or split app dispute blocks this basket item release')
  }
}

export type SettlementLedgerRow = {
  id: string
  order_id: string
  order_line_id: string | null
  seller_id: string
  stripe_account_id: string
  amount_cents: number
  original_amount_cents: number
  seller_reversed_cents: number
  gross_amount_cents: number
  gross_refunded_cents: number
  buyer_fee_cents: number
  buyer_refunded_cents: number
  platform_fee_cents: number
  currency: string
  charge_id: string
  transfer_id: string | null
  transfer_reversal_id: string | null
  refund_id: string | null
  payout_id: string | null
  payout_attempt?: number
  release_batch_key?: string | null
  state: string
}

export async function writeSettlementAudit(
  db: SupabaseClient,
  input: { who: string; what: string; orderId?: string | null; beforeState?: string | null; afterState?: string | null; metadata?: Record<string, unknown> },
) {
  const { error } = await db.from('settlement_audit_log').insert({
    who: input.who,
    what: input.what,
    order_id: input.orderId ?? null,
    before_state: input.beforeState ?? null,
    after_state: input.afterState ?? null,
    metadata: input.metadata ?? {},
  })
  if (error) throw new Error(`Settlement audit write failed: ${error.message}`)
}

export async function cancelHeldOrderBeforePayment(
  db: SupabaseClient,
  orderId: string,
  reason: string,
  metadata: Record<string, unknown> = {},
) {
  const { data, error } = await db.from('orders')
    .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('status', 'awaiting_payment')
    .select('id')
    .maybeSingle()
  if (error) throw error
  if (!data) return false
  await writeSettlementAudit(db, {
    who: 'system', what: 'held_checkout_cancelled', orderId,
    beforeState: 'awaiting_payment', afterState: 'cancelled', metadata: { reason, ...metadata },
  })
  return true
}

async function setHeldOrderRefundState(input: {
  db: SupabaseClient
  orderId: string
  expectedStatus: string | null
  status: string
  refundStatus: 'none' | 'pending' | 'reconciliation_required' | 'refunded'
  who: string
  what: string
  metadata?: Record<string, unknown>
}) {
  const { data, error } = await input.db.rpc('set_held_order_refund_state', {
    p_order_id: input.orderId,
    p_expected_status: input.expectedStatus,
    p_new_status: input.status,
    p_new_refund_status: input.refundStatus,
    p_who: input.who,
    p_what: input.what,
    p_metadata: input.metadata ?? {},
  })
  if (error) throw new Error(`Could not update order refund state: ${error.message}`)
  return data === true
}

async function markHeldRefundReconciliation(input: {
  db: SupabaseClient
  orderId: string
  orderStatusBefore: string | null
  who: string
  what: string
  metadata: Record<string, unknown>
}) {
  const { data: order, error } = await input.db.from('orders').select('status, refund_status').eq('id', input.orderId).maybeSingle()
  if (error || !order) throw new Error(error?.message ?? 'Order for refund reconciliation was not found')
  if (order.status === 'refunded' && order.refund_status === 'refunded') return

  const status = order.status === 'refund_pending' || order.status === 'refunded'
    ? (input.orderStatusBefore ?? 'paid_held')
    : order.status
  const updated = await setHeldOrderRefundState({
    db: input.db, orderId: input.orderId, expectedStatus: order.status, status,
    refundStatus: 'reconciliation_required', who: input.who, what: input.what, metadata: input.metadata,
  })
  if (!updated) throw new Error('Order changed while recording refund reconciliation')
}

async function persistHeldRefundProviderState(
  db: SupabaseClient,
  refundRequestId: string,
  values: Record<string, unknown>,
) {
  const { data, error } = await db.from('settlement_refunds').update({
    ...values,
    updated_at: new Date().toISOString(),
  }).eq('id', refundRequestId).neq('state', 'succeeded').select('id, state').maybeSingle()
  if (error) throw new Error(`Could not save refund provider evidence: ${error.message}`)
  if (data) return data.state as string

  const { data: current, error: currentError } = await db.from('settlement_refunds')
    .select('state').eq('id', refundRequestId).maybeSingle()
  if (currentError || current?.state !== 'succeeded') {
    throw new Error(currentError?.message ?? 'Refund provider evidence changed before it could be saved')
  }
  return 'succeeded'
}

async function assertHeldBasketLineRefundAllowed(db: SupabaseClient, refundRequestId: string) {
  const { data, error } = await db.rpc('assert_held_basket_line_refund_allowed', {
    p_refund_request_id: refundRequestId,
  })
  if (error) throw new Error(`Basket refund provider gate blocked the refund: ${error.message}`)
  if (data !== true) throw new Error('Basket refund provider gate did not confirm this full-line refund is safe')
}

async function findHeldRefundTransferReversal(
  stripe: Stripe,
  transferId: string,
  refundRequestId: string,
  expectedAmountCents: number,
): Promise<Stripe.TransferReversal | null> {
  let match: Stripe.TransferReversal | null = null
  let startingAfter: string | undefined
  do {
    const page = await stripe.transfers.listReversals(transferId, {
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    for (const reversal of page.data) {
      if (reversal.metadata?.settlement_refund_id !== refundRequestId) continue
      if (match) throw new Error('More than one Stripe transfer reversal matches this refund request')
      if (reversal.transfer !== transferId || reversal.amount !== expectedAmountCents) {
        throw new Error('Stripe transfer reversal does not match the recorded full-line seller recovery')
      }
      match = reversal
    }
    startingAfter = page.has_more ? page.data[page.data.length - 1]?.id : undefined
    if (page.has_more && !startingAfter) throw new Error('Could not verify complete seller transfer-reversal history')
  } while (startingAfter)
  return match
}

async function findHeldStripeRefundForRequest(
  stripe: Stripe,
  chargeId: string,
  refundRequestId: string,
  providerAttempt = 0,
): Promise<Stripe.Refund | null> {
  let match: Stripe.Refund | null = null
  let startingAfter: string | undefined
  do {
    const page = await stripe.refunds.list({
      charge: chargeId,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    for (const refund of page.data) {
      if (refund.metadata?.settlement_refund_id !== refundRequestId
        || Number(refund.metadata?.provider_attempt ?? 0) !== providerAttempt) continue
      if (match) throw new Error('More than one Stripe refund matches this settlement request')
      match = refund
    }
    startingAfter = page.has_more ? page.data[page.data.length - 1]?.id : undefined
    if (page.has_more && !startingAfter) throw new Error('Could not verify complete Stripe refund history for this charge')
  } while (startingAfter)
  return match
}

function isConfirmedNoReversal(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && ['balance_insufficient', 'insufficient_balance', 'insufficient_funds'].includes(code)
}

async function advanceHeldRefundProviderAttempt(input: {
  db: SupabaseClient
  refundRequestId: string
  expectedAttempt: number
  expectedRefundId: string | null
  reason: string
}) {
  const { data, error } = await input.db.rpc('advance_held_refund_provider_attempt', {
    p_refund_request_id: input.refundRequestId,
    p_expected_attempt: input.expectedAttempt,
    p_expected_stripe_refund_id: input.expectedRefundId,
    p_reason: input.reason.slice(0, 1000),
  })
  if (error) throw new Error(`Could not advance the confirmed failed Stripe refund attempt: ${error.message}`)
  const nextAttempt = Number(data)
  if (!Number.isSafeInteger(nextAttempt) || nextAttempt < input.expectedAttempt) {
    throw new Error('Refund provider attempt could not be safely advanced')
  }
  return nextAttempt
}

function assertHeldStripeRefundMatchesRequest(input: {
  refund: Stripe.Refund
  chargeId: string
  refundRequestId: string
  amountCents: number
  currency: string
}) {
  const refundChargeId = typeof input.refund.charge === 'string' ? input.refund.charge : input.refund.charge?.id
  if (!input.refund.id
    || refundChargeId !== input.chargeId
    || input.refund.amount !== input.amountCents
    || String(input.refund.currency).toUpperCase() !== input.currency.toUpperCase()
    || input.refund.metadata?.settlement_refund_id !== input.refundRequestId) {
    throw new Error('Stripe refund does not match the recorded full-line request, charge, amount, and currency')
  }
}

export async function verifyManualPayoutSchedule(stripe: Stripe, accountId: string): Promise<boolean> {
  const account = await stripe.accounts.retrieve(accountId)
  return Boolean(
    account.charges_enabled
      && account.payouts_enabled
      && account.settings?.payouts?.schedule?.interval === 'manual',
  )
}

export async function recordHeldPaymentAwaitingPayoutSetup(input: {
  db: SupabaseClient
  orderId: string
  orderLineId?: string | null
  sellerId: string
  stripeAccountId: string
  chargeId: string
  grossAmountCents: number
  buyerFeeCents?: number
  platformFeeCents: number
  currency: string
}) {
  assertHeldPayoutProcessingAllowed([{ sellerId: input.sellerId, amountCents: input.grossAmountCents }])
  const amount = input.grossAmountCents - input.platformFeeCents
  if (!Number.isSafeInteger(amount) || amount <= 0 || !input.chargeId) {
    throw new Error('Captured payment amount or source charge is invalid')
  }

  const lookup = input.db.from('settlement_ledger').select('*').eq('charge_id', input.chargeId)
  const { data: rows, error: lookupError } = input.orderLineId
    ? await lookup.eq('order_line_id', input.orderLineId)
    : await lookup.eq('order_id', input.orderId).is('order_line_id', null)
  if (lookupError) throw lookupError
  const existing = (rows?.[0] ?? null) as SettlementLedgerRow | null
  if (existing?.transfer_id) return existing
  if (existing && ['released', 'refunded', 'reversed', 'chargeback'].includes(existing.state)) {
    throw new Error('Captured payment line is already in a terminal settlement state')
  }

  const row = {
    order_id: input.orderId,
    order_line_id: input.orderLineId ?? null,
    seller_id: input.sellerId,
    stripe_account_id: input.stripeAccountId,
    amount_cents: amount,
    original_amount_cents: amount,
    seller_reversed_cents: 0,
    gross_amount_cents: input.grossAmountCents,
    buyer_fee_cents: input.buyerFeeCents ?? 0,
    platform_fee_cents: input.platformFeeCents,
    currency: input.currency.toUpperCase(),
    charge_id: input.chargeId,
    state: 'payout_failed',
    actor: 'system',
    reason: 'Captured payment recorded; seller account is not configured for manual payouts, so no transfer was submitted',
    updated_at: new Date().toISOString(),
  }

  const savedResult = existing
    ? await input.db.from('settlement_ledger').update(row).eq('id', existing.id).select('*').single()
    : await input.db.from('settlement_ledger').insert(row).select('*').single()
  if (savedResult.error || !savedResult.data) {
    throw new Error(`Could not record captured payment awaiting payout setup: ${savedResult.error?.message ?? 'no row returned'}`)
  }
  await writeSettlementAudit(input.db, {
    who: 'system', what: 'captured_payment_waiting_for_payout_setup', orderId: input.orderId,
    beforeState: existing?.state ?? 'awaiting_payment', afterState: 'payout_failed',
    metadata: { ledger_id: savedResult.data.id, order_line_id: input.orderLineId ?? null, charge_id: input.chargeId, stripe_account_id: input.stripeAccountId },
  })
  return savedResult.data as SettlementLedgerRow
}

export async function createHeldTransfer(input: {
  stripe: Stripe
  db: SupabaseClient
  orderId: string
  orderLineId?: string | null
  sellerId: string
  stripeAccountId: string
  chargeId: string
  grossAmountCents: number
  buyerFeeCents?: number
  platformFeeCents: number
  currency: string
  actor?: 'buyer' | 'seller' | 'admin' | 'system'
}) {
  assertHeldPayoutProcessingAllowed([{ sellerId: input.sellerId, amountCents: input.grossAmountCents }])
  const amount = input.grossAmountCents - input.platformFeeCents
  if (!Number.isSafeInteger(amount) || amount <= 0 || !input.chargeId) throw new Error('Held transfer amount or source charge is invalid')

  const query = input.db.from('settlement_ledger').select('*').eq('charge_id', input.chargeId)
  const { data: existingRows, error: lookupError } = input.orderLineId
    ? await query.eq('order_line_id', input.orderLineId)
    : await query.eq('order_id', input.orderId).is('order_line_id', null)
  if (lookupError) throw lookupError
  const existing = (existingRows?.[0] ?? null) as SettlementLedgerRow | null
  if (existing?.transfer_id) return existing
  if (existing && ['reversed', 'refunded', 'chargeback'].includes(existing.state)) throw new Error('This payment line is already reversed or under chargeback')

  let transfer: Stripe.Transfer | null = null
  const listed = await input.stripe.transfers.list({ transfer_group: input.orderId, limit: 100 })
  transfer = listed.data.find(item =>
    item.metadata?.order_id === input.orderId
      && (item.metadata?.order_line_id ?? null) === (input.orderLineId ?? null)
      && item.source_transaction === input.chargeId
      && (typeof item.destination === 'string' ? item.destination : item.destination?.id) === input.stripeAccountId
      && item.amount === amount
      && item.currency.toLowerCase() === input.currency.toLowerCase(),
  ) ?? null

  if (!transfer) {
    transfer = await input.stripe.transfers.create({
      amount,
      currency: input.currency.toLowerCase(),
      destination: input.stripeAccountId,
      source_transaction: input.chargeId,
      transfer_group: input.orderId,
      metadata: {
        order_id: input.orderId,
        ...(input.orderLineId ? { order_line_id: input.orderLineId } : {}),
        flow: 'held_payout',
      },
    }, {
      // Product/service orders are single settlement lines without an
      // order_items row, so their stable order id is the line identity.
      idempotencyKey: buildHeldTransferIdempotencyKey(input.orderLineId ?? input.orderId, input.chargeId),
    })
  }

  const row = {
    order_id: input.orderId,
    order_line_id: input.orderLineId ?? null,
    seller_id: input.sellerId,
    stripe_account_id: input.stripeAccountId,
    amount_cents: amount,
    original_amount_cents: amount,
    seller_reversed_cents: 0,
    gross_amount_cents: input.grossAmountCents,
    buyer_fee_cents: input.buyerFeeCents ?? 0,
    platform_fee_cents: input.platformFeeCents,
    currency: input.currency.toUpperCase(),
    charge_id: input.chargeId,
    transfer_id: transfer.id,
    state: 'held',
    actor: input.actor ?? 'system',
    updated_at: new Date().toISOString(),
  }

  let saved: Record<string, unknown> | null = null
  let saveError: { message: string; code?: string } | null = null
  if (existing) {
    const result = await input.db.from('settlement_ledger').update(row).eq('id', existing.id).select('*').single()
    saved = result.data as Record<string, unknown> | null
    saveError = result.error
  } else {
    const result = await input.db.from('settlement_ledger').insert(row).select('*').single()
    saved = result.data as Record<string, unknown> | null
    saveError = result.error
    if (saveError?.code === '23505') {
      const { data: raced, error: raceError } = await input.db.from('settlement_ledger').select('*').eq('charge_id', input.chargeId)
        .eq(input.orderLineId ? 'order_line_id' : 'order_id', input.orderLineId ?? input.orderId).maybeSingle()
      if (raceError) throw raceError
      saved = raced as Record<string, unknown> | null
      saveError = null
      if (saved && !saved.transfer_id) {
        const updateResult = await input.db.from('settlement_ledger').update({ transfer_id: transfer.id, updated_at: new Date().toISOString() }).eq('id', saved.id).select('*').single()
        saved = updateResult.data as Record<string, unknown> | null
        saveError = updateResult.error
      }
    }
  }
  if (saveError || !saved) throw new Error(`Transfer ${transfer.id} was created but settlement state could not be saved: ${saveError?.message ?? 'no row returned'}`)

  await writeSettlementAudit(input.db, {
    who: input.actor ?? 'system',
    what: 'seller_balance_funded',
    orderId: input.orderId,
    beforeState: existing?.state ?? 'awaiting_payment',
    afterState: 'held',
    metadata: { ledger_id: saved.id, transfer_id: transfer.id, amount_cents: amount, charge_id: input.chargeId },
  })
  return saved as SettlementLedgerRow
}

export async function releaseHeldOrder(input: {
  stripe: Stripe
  db: SupabaseClient
  orderId: string
  actor: 'buyer' | 'admin' | 'system'
  reason: string
  orderLineId?: string
}) {
  const { data: orderState, error: orderStateError } = await input.db.from('orders')
    .select('status, type, amount, payment_amount_cents').eq('id', input.orderId).maybeSingle()
  if (orderStateError) throw orderStateError
  if (!orderState) throw new Error('Order was not found')
  if (orderState.type === 'product_basket') {
    return releaseHeldBasketLine(input, {
      status: orderState.status,
      amount: orderState.amount,
      payment_amount_cents: orderState.payment_amount_cents,
    })
  }
  if (input.actor === 'admin') {
    await assertHeldAppDisputeAllowsSettlement({
      db: input.db, orderId: input.orderId, action: 'release', orderStatus: orderState.status,
    })
  } else {
    const { data: openDisputes, error: disputeLookupError } = await input.db.from('disputes')
      .select('id')
      .eq('order_id', input.orderId)
      .is('closed_at', null)
    if (disputeLookupError) throw new Error(`Could not verify dispute state before payout release: ${disputeLookupError.message}`)
    if (openDisputes?.length) throw new Error('An unresolved dispute blocks seller payout release')
  }
  if (orderState.type !== 'product_basket' && input.orderLineId) {
    throw new Error('A basket item id cannot be used to release a non-basket order')
  }
  if (['disputed', 'chargeback_open'].includes(orderState.status) && input.actor !== 'admin') throw new Error('Disputed orders require an admin decision before release')
  if (orderState.status === 'chargeback_open') throw new Error('An open Stripe chargeback cannot be released through marketplace settlement')

  let rowsQuery = input.db
    .from('settlement_ledger')
    .select('*')
    .eq('order_id', input.orderId)
    .in('state', ['held', 'release_pending'])
  if (input.orderLineId) rowsQuery = rowsQuery.eq('order_line_id', input.orderLineId)
  const { data: rowsData, error } = await rowsQuery.order('id', { ascending: true })
  if (error) throw error
  const rows = (rowsData ?? []) as SettlementLedgerRow[]
  if (!rows.length) {
    if (['released', 'release_pending'].includes(orderState.status)) return { status: orderState.status, payoutIds: [] as string[] }
    throw new Error('No held settlement rows are available for release')
  }
  assertHeldPayoutProcessingAllowed(rows.map(row => ({
    sellerId: row.seller_id,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  })))

  if (!['delivered', 'paid_held', 'release_pending', 'disputed', 'payout_failed'].includes(orderState.status)) {
    throw new Error(`Order cannot enter payout release from status ${orderState.status}`)
  }
  const { data: releaseClaimed, error: releaseClaimError } = await input.db.rpc('claim_held_order_release', {
    p_order_id: input.orderId,
    p_expected_status: orderState.status,
    p_actor: input.actor,
    p_reason: input.reason,
  })
  if (releaseClaimError) throw new Error(`Order refund/release gate blocked payout: ${releaseClaimError.message}`)
  if (releaseClaimed !== true) throw new Error('Order state changed before payout release; refresh and retry')

  const groups = new Map<string, SettlementLedgerRow[]>()
  for (const row of rows) {
    if (row.state === 'release_pending' && row.payout_id) continue
    const groupKey = `${row.stripe_account_id}:${row.currency.toUpperCase()}`
    groups.set(groupKey, [...(groups.get(groupKey) ?? []), row])
  }
  const existingPayoutIds = rows.map(row => row.payout_id).filter((id): id is string => Boolean(id))
  const payoutIds = new Set(existingPayoutIds)

  for (const [groupKey, groupRows] of Array.from(groups.entries())) {
    const [accountId, currency] = groupKey.split(':')
    if (!await verifyManualPayoutSchedule(input.stripe, accountId)) {
      throw new Error(`Connected account ${accountId} is not ready for manual seller payout`)
    }
    const amount = groupRows.reduce((sum, row) => sum + Number(row.amount_cents), 0)
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Release amount is invalid')

    const beforeStates = Array.from(new Set(groupRows.map(row => row.state))).join(',')
    const ids = groupRows.map(row => row.id).sort()
    const attempt = Math.max(...groupRows.map(row => Number(row.payout_attempt ?? 0)))
    const batchKey = createHash('sha256').update(`${input.orderId}:${accountId}:${currency}:${ids.join(':')}:attempt-${attempt}`).digest('hex')
    for (const row of groupRows) {
      const { error: pendingError } = await input.db.from('settlement_ledger').update({
        state: 'release_pending',
        actor: input.actor,
        reason: input.reason,
        updated_at: new Date().toISOString(),
      }).eq('id', row.id).in('state', ['held', 'release_pending']).is('payout_id', null)
      if (pendingError) throw pendingError
    }

    let existingPayout: Stripe.Payout | undefined
    let startingAfter: string | undefined
    do {
      const page = await input.stripe.payouts.list({
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }, { stripeAccount: accountId })
      existingPayout = page.data.find(item => item.metadata?.settlement_batch_key === batchKey)
      if (existingPayout || !page.has_more || page.data.length === 0) break
      startingAfter = page.data[page.data.length - 1].id
    } while (true)

    // Reconcile provider refunds after the release claim and immediately
    // before reusing or creating the bank payout.
    const { preflightHeldRefundsBeforeRelease } = await import('@/lib/settlement/external-refunds')
    const recheckRefundsAndGate = async () => {
      await preflightHeldRefundsBeforeRelease(input.db, input.stripe, groupRows.map(row => row.charge_id))
      const { data: releaseAllowed, error: releaseGateError } = await input.db.rpc('assert_held_order_release_allowed', {
        p_order_id: input.orderId,
      })
      if (releaseGateError) throw new Error(`Order refund/release gate blocked payout: ${releaseGateError.message}`)
      if (releaseAllowed !== true) throw new Error('Order refund/release gate did not confirm payout eligibility')
    }

    await recheckRefundsAndGate()
    await createThenRecheckPayout({
      createAndPersist: async () => {
        const created = existingPayout ?? await input.stripe.payouts.create({
          amount,
          currency: currency.toLowerCase(),
          metadata: { flow: 'held_payout', order_id: input.orderId, settlement_batch_key: batchKey },
        }, { stripeAccount: accountId, idempotencyKey: `held-release-${batchKey}` })
        payoutIds.add(created.id)

        // Persist the provider payout id before the post-create refund check so
        // a detected race can be recovered without accidentally creating twice.
        const { error: persistError } = await input.db.from('settlement_ledger').update({
          payout_id: created.id,
          state: 'release_pending',
          actor: input.actor,
          reason: input.reason,
          updated_at: new Date().toISOString(),
        }).in('id', ids).is('payout_id', null)
        if (persistError) throw new Error(`Payout ${created.id} was created but its state could not be saved: ${persistError.message}`)
        await writeSettlementAudit(input.db, {
          who: input.actor,
          what: 'seller_bank_payout_initiated',
          orderId: input.orderId,
          beforeState: beforeStates,
          afterState: 'release_pending',
          metadata: { ledger_ids: ids, payout_id: created.id, amount_cents: amount, currency },
        })
        return created
      },
      // Stripe does not offer an atomic refund/payout lock. Recheck as soon as
      // the payout is recorded; any new unmatched refund quarantines the order
      // and makes this DB gate fail before the release is treated as complete.
      recheckRefunds: recheckRefundsAndGate,
    })
  }

  return { status: 'release_pending', payoutIds: Array.from(payoutIds) }
}

async function releaseHeldBasketLine(
  input: {
    stripe: Stripe
    db: SupabaseClient
    orderId: string
    orderLineId?: string
    actor: 'buyer' | 'admin' | 'system'
    reason: string
  },
  orderState: { status: string; amount: unknown; payment_amount_cents: unknown },
) {
  if (!input.orderLineId) throw new Error('Basket payout release requires a specific order item')
  const orderStatus = orderState.status
  if (!['paid_held', 'release_pending', 'delivered', 'disputed', 'payout_failed', 'released'].includes(orderStatus)) {
    throw new Error(`Basket order cannot release a line from status ${orderStatus}`)
  }

  const { data: item, error: itemError } = await input.db.from('order_items')
    .select('id, order_id, seller_id, delivery_status, review_deadline_at')
    .eq('id', input.orderLineId).eq('order_id', input.orderId).maybeSingle()
  if (itemError || !item) throw new Error(itemError?.message ?? 'Basket order item was not found')

  const { data: rows, error: rowsError } = await input.db.from('settlement_ledger')
    .select('*')
    .eq('order_id', input.orderId)
    .eq('order_line_id', input.orderLineId)
    .in('state', ['held', 'release_pending', 'released'])
    .order('id', { ascending: true })
  if (rowsError) throw rowsError
  const lineRows = (rows ?? []) as SettlementLedgerRow[]
  if (lineRows.length !== 1) throw new Error('Basket item must have exactly one settlement row before payout release')
  const row = lineRows[0]

  if (row.state === 'released') {
    return { status: 'released', payoutIds: row.payout_id ? [row.payout_id] : [] as string[] }
  }
  if (row.state === 'release_pending' && row.payout_id) {
    return { status: 'release_pending', payoutIds: [row.payout_id] }
  }
  if (!['held', 'release_pending'].includes(row.state) || row.payout_id) {
    throw new Error('Basket item settlement row is not eligible for payout release')
  }
  if (row.seller_id !== item.seller_id) throw new Error('Basket item seller does not match its settlement row')
  await assertHeldBasketLineAppDisputeAllowsSettlement({
    db: input.db, orderId: input.orderId, orderLineId: input.orderLineId, action: 'release',
  })
  await assertHeldBasketExtensionEligible(input.db, input.orderId, orderState)
  assertHeldPayoutProcessingAllowed([{
    sellerId: row.seller_id,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  }])

  const batchKey = row.release_batch_key ?? createHash('sha256')
    .update(`${input.orderId}:${row.stripe_account_id}:${row.currency.toUpperCase()}:${row.id}:attempt-${Number(row.payout_attempt ?? 0)}`)
    .digest('hex')
  if (!/^[0-9a-f]{64}$/.test(batchKey)) throw new Error('Basket payout release batch identity is invalid')
  const amount = Number(row.amount_cents)
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Basket line payout amount is invalid')
  if (!await verifyManualPayoutSchedule(input.stripe, row.stripe_account_id)) {
    throw new Error(`Connected account ${row.stripe_account_id} is not ready for manual seller payout`)
  }

  let existingPayout: Stripe.Payout | undefined
  let startingAfter: string | undefined
  do {
    const page = await input.stripe.payouts.list({
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }, { stripeAccount: row.stripe_account_id })
    existingPayout = page.data.find(payout => payout.metadata?.settlement_batch_key === batchKey)
    if (existingPayout || !page.has_more || page.data.length === 0) break
    startingAfter = page.data[page.data.length - 1].id
  } while (true)

  if (existingPayout && (
    existingPayout.amount !== amount
      || existingPayout.currency.toUpperCase() !== row.currency.toUpperCase()
      || existingPayout.metadata?.flow !== 'held_payout'
      || existingPayout.metadata?.order_id !== input.orderId
      || existingPayout.metadata?.order_line_id !== input.orderLineId
      || existingPayout.metadata?.settlement_batch_key !== batchKey
  )) {
    throw new Error(`Existing Stripe payout ${existingPayout.id} does not match the basket line release batch`)
  }

  const { preflightHeldRefundsBeforeRelease } = await import('@/lib/settlement/external-refunds')
  const recheckRefundsAndGate = async () => {
    await preflightHeldRefundsBeforeRelease(input.db, input.stripe, [row.charge_id])
    const { data: allowed, error: gateError } = await input.db.rpc('assert_held_order_release_allowed', {
      p_order_id: input.orderId,
    })
    if (gateError) throw new Error(`Order refund/reconciliation blocks basket payout: ${gateError.message}`)
    if (allowed !== true) throw new Error('Order refund/reconciliation did not confirm the basket payout is safe')
  }
  await recheckRefundsAndGate()

  const { data: releaseClaimed, error: claimError } = await input.db.rpc('claim_held_order_line_release', {
    p_order_id: input.orderId,
    p_order_item_id: input.orderLineId,
    p_expected_status: orderStatus,
    p_actor: input.actor,
    p_reason: input.reason,
    p_release_batch_key: batchKey,
  })
  if (claimError) throw new Error(`Basket item release claim failed: ${claimError.message}`)
  if (releaseClaimed !== true) throw new Error('Basket order changed before line payout release; refresh and retry')

  const { data: claimedRow, error: claimedRowError } = await input.db.from('settlement_ledger')
    .select('*').eq('id', row.id).maybeSingle()
  if (claimedRowError || !claimedRow) throw new Error(claimedRowError?.message ?? 'Claimed basket settlement row could not be reloaded')
  const claimed = claimedRow as SettlementLedgerRow
  if (claimed.state !== 'release_pending' || claimed.payout_id || claimed.release_batch_key !== batchKey
    || claimed.seller_id !== row.seller_id
    || Number(claimed.amount_cents) !== amount
    || claimed.currency.toUpperCase() !== row.currency.toUpperCase()
    || claimed.stripe_account_id !== row.stripe_account_id
    || claimed.charge_id !== row.charge_id) {
    throw new Error('Basket line release claim no longer matches the payout batch')
  }

  let payoutId: string | null = existingPayout?.id ?? null
  await createThenRecheckPayout({
    createAndPersist: async () => {
      const created = existingPayout ?? await input.stripe.payouts.create({
        amount,
        currency: claimed.currency.toLowerCase(),
        metadata: { flow: 'held_payout', order_id: input.orderId, order_line_id: input.orderLineId!, settlement_batch_key: batchKey },
      }, { stripeAccount: claimed.stripe_account_id, idempotencyKey: `held-release-${batchKey}` })
      payoutId = created.id
      const { data: persisted, error: persistError } = await input.db.from('settlement_ledger').update({
        payout_id: created.id,
        state: 'release_pending',
        actor: input.actor,
        reason: input.reason,
        updated_at: new Date().toISOString(),
      }).eq('id', claimed.id).eq('state', 'release_pending').eq('release_batch_key', batchKey).is('payout_id', null)
        .select('id').maybeSingle()
      if (persistError) throw new Error(`Payout ${created.id} was created but its basket line state could not be saved: ${persistError.message}`)
      if (!persisted) {
        const { data: current, error: currentError } = await input.db.from('settlement_ledger')
          .select('payout_id, release_batch_key').eq('id', claimed.id).maybeSingle()
        if (currentError || current?.payout_id !== created.id || current.release_batch_key !== batchKey) {
          throw new Error(`Payout ${created.id} exists but the basket line does not reference this release batch`)
        }
      }
      await writeSettlementAudit(input.db, {
        who: input.actor,
        what: 'basket_item_bank_payout_initiated',
        orderId: input.orderId,
        beforeState: 'held',
        afterState: 'release_pending',
        metadata: { ledger_id: claimed.id, order_item_id: input.orderLineId, payout_id: created.id, amount_cents: amount, currency: claimed.currency, release_batch_key: batchKey },
      })
      return created
    },
    recheckRefunds: recheckRefundsAndGate,
  })
  return { status: 'release_pending', payoutIds: payoutId ? [payoutId] : [] }
}

async function assertHeldBasketExtensionEligible(
  db: SupabaseClient,
  orderId: string,
  order: { amount: unknown; payment_amount_cents: unknown },
) {
  const { data: items, error } = await db.from('order_items')
    .select('id, seller_id, subtotal_cents, buyer_fee_cents')
    .eq('order_id', orderId)
  if (error || !items?.length) {
    throw new Error(error?.message ?? 'Basket line snapshots are unavailable for payout eligibility')
  }

  let basketTotalCents = 0
  for (const item of items) {
    const subtotalCents = Number(item.subtotal_cents)
    const buyerFeeCents = Number(item.buyer_fee_cents ?? 0)
    if (!Number.isSafeInteger(subtotalCents) || subtotalCents <= 0
      || !Number.isSafeInteger(buyerFeeCents) || buyerFeeCents < 0) {
      throw new Error('Basket line amount snapshots are invalid for payout eligibility')
    }
    basketTotalCents += subtotalCents + buyerFeeCents
    if (!Number.isSafeInteger(basketTotalCents)) {
      throw new Error('Basket total is outside the safe integer range')
    }
  }

  const persistedAmountCents = Number(order.amount)
  const chargedAmountCents = Number(order.payment_amount_cents ?? order.amount)
  if (!Number.isSafeInteger(persistedAmountCents) || persistedAmountCents <= 0
    || !Number.isSafeInteger(chargedAmountCents) || chargedAmountCents <= 0
    || persistedAmountCents !== chargedAmountCents || basketTotalCents !== chargedAmountCents) {
    throw new Error('Basket total does not match the persisted charge and line snapshots')
  }

  if (!isHeldPayoutExtensionProcessingContextAllowed(
    heldPayoutPolicyConfig(),
    items.map(item => item.seller_id as string | null),
    chargedAmountCents,
  )) {
    throw new Error('Basket payout is blocked by invalid persisted seller, amount, or Stripe-mode context')
  }
}

async function refundHeldBasketLine(input: {
  stripe: Stripe
  db: SupabaseClient
  row: SettlementLedgerRow
  amountCents: number
  actor: string
  reason: string
}) {
  if (!input.row.order_line_id) throw new Error('A basket refund requires a specific order item')
  const { data: item, error: itemError } = await input.db.from('order_items')
    .select('id, order_id, seller_id, subtotal_cents, buyer_fee_cents')
    .eq('id', input.row.order_line_id).eq('order_id', input.row.order_id).maybeSingle()
  if (itemError || !item) throw new Error(itemError?.message ?? 'Basket item for refund was not found')

  const grossAmountCents = Number(input.row.gross_amount_cents)
  const buyerFeeCents = Number(input.row.buyer_fee_cents ?? 0)
  if (input.row.seller_id !== item.seller_id
    || grossAmountCents !== Number(item.subtotal_cents)
    || buyerFeeCents !== Number(item.buyer_fee_cents ?? 0)) {
    throw new Error('Basket settlement amounts do not match the immutable item snapshots')
  }
  const fullLineAmountCents = calculateFullLineRefundAmountCents({
    grossAmountCents,
    buyerFeeCents,
    buyerRefundedCents: Number(input.row.buyer_refunded_cents ?? 0),
    grossRefundedCents: Number(input.row.gross_refunded_cents ?? 0),
  })
  if (input.amountCents !== fullLineAmountCents) {
    throw new Error('Basket refunds during the pilot must refund the full line total, including the buyer fee')
  }
  await assertHeldBasketLineAppDisputeAllowsSettlement({
    db: input.db, orderId: input.row.order_id, orderLineId: input.row.order_line_id, action: 'refund',
  })

  const allocation = calculateRefundAllocation({
    refundCents: fullLineAmountCents,
    grossAmountCents,
    buyerFeeCents,
    buyerRefundedCents: Number(input.row.buyer_refunded_cents ?? 0),
    originalSellerAmountCents: Number(input.row.original_amount_cents),
    sellerReversedCents: Number(input.row.seller_reversed_cents ?? 0),
  })
  if (allocation.sellerReversalCents > 0 && !input.row.transfer_id) {
    throw new Error('Settlement transfer is missing; basket refund was not submitted')
  }

  const { preflightHeldRefundsBeforeRelease } = await import('@/lib/settlement/external-refunds')
  await preflightHeldRefundsBeforeRelease(input.db, input.stripe, [input.row.charge_id])
  const { data: refundGate, error: refundGateError } = await input.db.rpc('assert_held_order_release_allowed', {
    p_order_id: input.row.order_id,
  })
  if (refundGateError) throw new Error(`External refund/reconciliation blocks this basket refund: ${refundGateError.message}`)
  if (refundGate !== true) throw new Error('External refund/reconciliation did not confirm this basket refund is safe')

  const { data: claim, error: claimError } = await input.db.rpc('claim_held_basket_line_refund', {
    p_ledger_id: input.row.id,
    p_amount_cents: fullLineAmountCents,
    p_actor: input.actor,
    p_reason: input.reason,
  })
  if (claimError || !claim || typeof claim !== 'object') {
    throw new Error(`Could not claim the basket line refund: ${claimError?.message ?? 'invalid claim response'}`)
  }
  const claimData = claim as Record<string, unknown>
  const refundRequestId = typeof claimData.refund_request_id === 'string' ? claimData.refund_request_id : ''
  const sellerReversalAmount = Number(claimData.seller_reversal_amount_cents)
  const orderStatusBefore = typeof claimData.order_status_before === 'string' ? claimData.order_status_before : ''
  const refundStatusBefore = typeof claimData.refund_status_before === 'string' ? claimData.refund_status_before : ''
  let providerAttempt = Number(claimData.provider_attempt ?? 0)
  if (!refundRequestId || !Number.isSafeInteger(sellerReversalAmount)
    || !Number.isSafeInteger(providerAttempt) || providerAttempt < 0
    || sellerReversalAmount !== allocation.sellerReversalCents
    || !['paid_held', 'release_pending'].includes(orderStatusBefore)
    || refundStatusBefore !== 'none') {
    throw new Error('Basket refund claim did not match the full-line allocation or prior order state')
  }

  let reversalId: string | null = null
  let providerMutationAttempted = false
  try {
    if (sellerReversalAmount > 0) {
      // A matching reversal discovered here is already a provider-side effect;
      // quarantine on ambiguous or mismatched history instead of unlocking it.
      providerMutationAttempted = true
      const existingReversal = await findHeldRefundTransferReversal(
        input.stripe, input.row.transfer_id!, refundRequestId, sellerReversalAmount,
      )
      let reversal = existingReversal
      if (!reversal) {
        try {
          reversal = await input.stripe.transfers.createReversal(input.row.transfer_id!, {
            amount: sellerReversalAmount,
            metadata: {
              settlement_refund_id: refundRequestId, provider_attempt: String(providerAttempt),
              order_id: input.row.order_id, order_item_id: input.row.order_line_id,
            },
          }, { idempotencyKey: `held-reversal-${refundRequestId}-attempt-${providerAttempt}` })
        } catch (error) {
          if (isConfirmedNoReversal(error)) {
            providerAttempt = await advanceHeldRefundProviderAttempt({
              db: input.db, refundRequestId, expectedAttempt: providerAttempt,
              expectedRefundId: null, reason: error instanceof Error ? error.message : 'Stripe confirmed no seller reversal was created',
            })
          }
          throw error
        }
      }
      providerMutationAttempted = true
      if (reversal.transfer !== input.row.transfer_id || reversal.amount !== sellerReversalAmount) {
        throw new Error('Stripe returned an unexpected basket seller-reversal transfer or amount')
      }
      reversalId = reversal.id
    }

    await persistHeldRefundProviderState(input.db, refundRequestId, {
      stripe_transfer_reversal_id: reversalId,
      state: 'reversal_succeeded',
    })

    // A second provider scan narrows the refund-vs-external-refund race. If a
    // dashboard refund appeared, the DB assertion observes its quarantine and
    // keeps this line and the whole basket fail-closed.
    providerMutationAttempted = true
    await preflightHeldRefundsBeforeRelease(input.db, input.stripe, [input.row.charge_id])
    await assertHeldBasketLineRefundAllowed(input.db, refundRequestId)

    const refund = await input.stripe.refunds.create({
      charge: input.row.charge_id,
      amount: fullLineAmountCents,
      metadata: {
        flow: 'held_payout', order_id: input.row.order_id,
        order_line_id: input.row.order_line_id, settlement_refund_id: refundRequestId,
        provider_attempt: String(providerAttempt),
      },
    }, { idempotencyKey: `held-refund-${refundRequestId}-attempt-${providerAttempt}` })
    assertHeldStripeRefundMatchesRequest({
      refund, chargeId: input.row.charge_id, refundRequestId,
      amountCents: fullLineAmountCents, currency: input.row.currency,
    })

    await persistHeldRefundProviderState(input.db, refundRequestId, {
      stripe_refund_id: refund.id,
      state: 'reversal_succeeded',
    })

    if (refund.status === 'pending' || refund.status === 'requires_action') {
      await writeSettlementAudit(input.db, {
        who: input.actor, what: 'basket_line_refund_provider_pending', orderId: input.row.order_id,
        beforeState: 'refund_pending', afterState: 'refund_pending',
        metadata: {
          refund_id: refund.id, refund_request_id: refundRequestId,
          order_item_id: input.row.order_line_id, provider_status: refund.status,
          amount_cents: fullLineAmountCents, ledger_id: input.row.id,
        },
      })
      return { status: 'refund_pending', refundId: refund.id, reversalId }
    }
    if (refund.status !== 'succeeded') {
      await markHeldRefundReconciliation({
        db: input.db, orderId: input.row.order_id, orderStatusBefore,
        who: input.actor, what: 'basket_line_refund_outcome_reconciliation_required',
        metadata: {
          refund_id: refund.id, refund_request_id: refundRequestId,
          order_item_id: input.row.order_line_id, provider_status: refund.status,
          reversal_id: reversalId, amount_cents: fullLineAmountCents,
        },
      })
      return { status: 'reconciliation_required', refundId: refund.id, reversalId }
    }

    const finalized = await finalizeSettlementRefund(input.db, refundRequestId, refund.id, reversalId, input.actor)
    return { status: finalized, refundId: refund.id, reversalId }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Basket refund operation failed'
    await input.db.from('settlement_refunds').update({
      ...(providerMutationAttempted ? {} : { state: 'failed' }),
      reason: `${input.reason} | ${message}`.slice(0, 1000), updated_at: new Date().toISOString(),
    }).eq('id', refundRequestId).neq('state', 'succeeded')

    if (providerMutationAttempted) {
      const { data: currentOrder } = await input.db.from('orders')
        .select('status, refund_status').eq('id', input.row.order_id).maybeSingle()
      if (currentOrder && !(currentOrder.status === 'refunded' && currentOrder.refund_status === 'refunded')) {
        await markHeldRefundReconciliation({
          db: input.db, orderId: input.row.order_id, orderStatusBefore,
          who: input.actor, what: 'basket_line_refund_outcome_reconciliation_required',
          metadata: {
            refund_request_id: refundRequestId, order_item_id: input.row.order_line_id,
            reversal_id: reversalId, amount_cents: fullLineAmountCents, error: message,
          },
        })
      }
    } else {
      await setHeldOrderRefundState({
        db: input.db, orderId: input.row.order_id, expectedStatus: 'refund_pending', status: orderStatusBefore,
        refundStatus: refundStatusBefore as 'none', who: input.actor,
        what: 'basket_line_refund_aborted_before_provider_action',
        metadata: { refund_request_id: refundRequestId, order_item_id: input.row.order_line_id, error: message },
      })
    }
    throw error
  }
}

export async function refundHeldLedgerRow(input: {
  stripe: Stripe
  db: SupabaseClient
  ledgerId: string
  amountCents: number
  actor: string
  reason: string
}) {
  const { data: ledger, error: ledgerError } = await input.db.from('settlement_ledger').select('*').eq('id', input.ledgerId).maybeSingle()
  if (ledgerError || !ledger) throw new Error(ledgerError?.message ?? 'Settlement row was not found')
  const row = ledger as SettlementLedgerRow
  assertHeldPayoutProcessingAllowed([{
    sellerId: row.seller_id,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  }])
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw new Error('Refund amount must be a positive number of cents')
  if (row.state !== 'held' || row.payout_id) throw new Error('Only held funds with no payout release in progress can be refunded through this action')
  assertFullHeldRefundAmountCents({
    grossAmountCents: Number(row.gross_amount_cents),
    buyerFeeCents: Number(row.buyer_fee_cents ?? 0),
    buyerRefundedCents: Number(row.buyer_refunded_cents ?? 0),
    grossRefundedCents: Number(row.gross_refunded_cents ?? 0),
  }, input.amountCents)

  const { data: order, error: orderError } = await input.db.from('orders')
    .select('type, status, refund_status')
    .eq('id', row.order_id)
    .maybeSingle()
  if (orderError || !order) throw new Error(orderError?.message ?? 'Order for settlement refund was not found')
  if (order.type === 'product_basket') {
    return refundHeldBasketLine({
      stripe: input.stripe, db: input.db, row, amountCents: input.amountCents,
      actor: input.actor, reason: input.reason,
    })
  }
  if (['refund_pending', 'release_pending'].includes(order.status) || order.refund_status === 'pending' || order.refund_status === 'reconciliation_required') {
    throw new Error('This order already has a refund or reconciliation in progress')
  }
  if (['refunded', 'cancelled'].includes(order.status)) throw new Error('This order cannot be refunded from its current status')
  await assertHeldAppDisputeAllowsSettlement({
    db: input.db, orderId: row.order_id, action: 'refund', orderStatus: order.status,
  })

  // A dashboard-created Stripe refund may not have reached its webhook yet.
  // Reconcile provider state before creating another refund or transfer reversal.
  const { preflightHeldRefundsBeforeRelease } = await import('@/lib/settlement/external-refunds')
  await preflightHeldRefundsBeforeRelease(input.db, input.stripe, [row.charge_id])
  const { data: refundGate, error: refundGateError } = await input.db.rpc('assert_held_order_release_allowed', {
    p_order_id: row.order_id,
  })
  if (refundGateError) throw new Error(`External refund/reconciliation blocks this app refund: ${refundGateError.message}`)
  if (refundGate !== true) throw new Error('External refund/reconciliation did not confirm this app refund is safe')

  const originalAmount = Number(row.original_amount_cents ?? row.amount_cents)
  const refundAllocation = calculateRefundAllocation({
    refundCents: input.amountCents,
    grossAmountCents: Number(row.gross_amount_cents),
    buyerFeeCents: Number(row.buyer_fee_cents ?? 0),
    buyerRefundedCents: Number(row.buyer_refunded_cents ?? 0),
    originalSellerAmountCents: originalAmount,
    sellerReversedCents: Number(row.seller_reversed_cents ?? 0),
  })
  const sellerReversalAmount = refundAllocation.sellerReversalCents
  if (sellerReversalAmount > 0 && !row.transfer_id) throw new Error('Settlement transfer is missing; refund was not submitted')

  const { data: claim, error: claimError } = await input.db.rpc('claim_held_single_item_refund', {
    p_ledger_id: row.id,
    p_amount_cents: input.amountCents,
    p_actor: input.actor,
    p_reason: input.reason,
  })
  if (claimError || !claim || typeof claim !== 'object') {
    throw new Error(`Could not atomically claim the single-item refund: ${claimError?.message ?? 'invalid claim response'}`)
  }
  const claimData = claim as Record<string, unknown>
  const refundRequestId = typeof claimData.refund_request_id === 'string' ? claimData.refund_request_id : ''
  const claimedSellerReversal = Number(claimData.seller_reversal_amount_cents)
  const orderStatusBefore = typeof claimData.order_status_before === 'string' ? claimData.order_status_before : ''
  const refundStatusBefore = typeof claimData.refund_status_before === 'string' ? claimData.refund_status_before : 'none'
  let providerAttempt = Number(claimData.provider_attempt ?? 0)
  if (!refundRequestId || !Number.isSafeInteger(claimedSellerReversal)
    || claimedSellerReversal !== sellerReversalAmount
    || !Number.isSafeInteger(providerAttempt) || providerAttempt < 0
    || orderStatusBefore !== order.status || refundStatusBefore !== (order.refund_status ?? 'none')) {
    throw new Error('Atomic single-item refund claim did not match the full-line allocation or prior order state')
  }
  let reversalId: string | null = null
  let providerMutationAttempted = false
  let orderRefundStateStarted = true
  try {
    if (sellerReversalAmount > 0) {
      // A failed history read is ambiguous; keep the claim active rather than
      // reopening the order when a reversal may already exist at Stripe.
      providerMutationAttempted = true
      const existingReversal = await findHeldRefundTransferReversal(
        input.stripe, row.transfer_id!, refundRequestId, sellerReversalAmount,
      )
      let reversal = existingReversal
      if (!reversal) {
        providerMutationAttempted = true
        try {
          reversal = await input.stripe.transfers.createReversal(row.transfer_id!, {
            amount: sellerReversalAmount,
            metadata: { settlement_refund_id: refundRequestId, provider_attempt: String(providerAttempt), order_id: row.order_id },
          }, { idempotencyKey: `held-reversal-${refundRequestId}-attempt-${providerAttempt}` })
        } catch (error) {
          if (isConfirmedNoReversal(error)) {
            providerAttempt = await advanceHeldRefundProviderAttempt({
              db: input.db, refundRequestId, expectedAttempt: providerAttempt,
              expectedRefundId: null, reason: error instanceof Error ? error.message : 'Stripe confirmed no seller reversal was created',
            })
          }
          throw error
        }
      }
      if (reversal.transfer !== row.transfer_id || reversal.amount !== sellerReversalAmount) {
        throw new Error('Stripe transfer reversal does not match the recorded seller recovery amount')
      }
      if (existingReversal) providerMutationAttempted = true
      reversalId = reversal.id
      const { error: reversalPersistError } = await input.db.from('settlement_refunds').update({
        stripe_transfer_reversal_id: reversalId,
        state: 'reversal_succeeded',
        updated_at: new Date().toISOString(),
      }).eq('id', refundRequestId)
      if (reversalPersistError) throw new Error(`Transfer reversal ${reversalId} succeeded but its state could not be saved: ${reversalPersistError.message}`)
    } else {
      const { error: reversalPersistError } = await input.db.from('settlement_refunds').update({
        state: 'reversal_succeeded', updated_at: new Date().toISOString(),
      }).eq('id', refundRequestId)
      if (reversalPersistError) throw reversalPersistError
    }

    providerMutationAttempted = true
    const { preflightHeldRefundsBeforeRelease } = await import('@/lib/settlement/external-refunds')
    await preflightHeldRefundsBeforeRelease(input.db, input.stripe, [row.charge_id])
    const { data: refundAllowed, error: refundAllowedError } = await input.db.rpc('assert_held_single_item_refund_allowed', {
      p_refund_request_id: refundRequestId,
    })
    if (refundAllowedError) throw new Error(`Single-item refund provider gate blocked the refund: ${refundAllowedError.message}`)
    if (refundAllowed !== true) throw new Error('Single-item refund provider gate did not confirm this full refund is safe')
    const refund = await input.stripe.refunds.create({
      charge: row.charge_id,
      amount: input.amountCents,
      metadata: {
        flow: 'held_payout', order_id: row.order_id,
        settlement_refund_id: refundRequestId, provider_attempt: String(providerAttempt),
      },
    }, { idempotencyKey: `held-refund-${refundRequestId}-attempt-${providerAttempt}` })
    assertHeldStripeRefundMatchesRequest({
      refund, chargeId: row.charge_id, refundRequestId,
      amountCents: input.amountCents, currency: row.currency,
    })

    await persistHeldRefundProviderState(input.db, refundRequestId, {
      stripe_refund_id: refund.id,
      state: 'reversal_succeeded',
    })

    if (refund.status === 'pending' || refund.status === 'requires_action') {
      await writeSettlementAudit(input.db, {
        who: input.actor, what: 'buyer_refund_provider_pending', orderId: row.order_id,
        beforeState: 'refund_pending', afterState: 'refund_pending', metadata: { refund_id: refund.id, provider_status: refund.status, amount_cents: input.amountCents, ledger_id: row.id },
      })
      return { status: 'refund_pending', refundId: refund.id, reversalId }
    }

    if (refund.status !== 'succeeded') {
      await markHeldRefundReconciliation({
        db: input.db, orderId: row.order_id, orderStatusBefore: order.status,
        who: input.actor, what: 'buyer_refund_outcome_reconciliation_required',
        metadata: { refund_id: refund.id, provider_status: refund.status, reversal_id: reversalId, amount_cents: input.amountCents },
      })
      return { status: 'reconciliation_required', refundId: refund.id, reversalId }
    }

    const finalized = await finalizeSettlementRefund(input.db, refundRequestId, refund.id, reversalId, input.actor)
    return { status: finalized, refundId: refund.id, reversalId }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Refund operation failed'
    await input.db.from('settlement_refunds').update({
      ...(providerMutationAttempted ? {} : { state: 'failed' }),
      reason: `${input.reason} | ${message}`.slice(0, 1000), updated_at: new Date().toISOString(),
    }).eq('id', refundRequestId).neq('state', 'succeeded')

    if (providerMutationAttempted) {
      const { data: currentOrder } = await input.db.from('orders').select('status, refund_status').eq('id', row.order_id).maybeSingle()
      if (currentOrder && !(currentOrder.status === 'refunded' && currentOrder.refund_status === 'refunded')) {
        await markHeldRefundReconciliation({
          db: input.db, orderId: row.order_id, orderStatusBefore: order.status,
          who: input.actor, what: 'buyer_refund_outcome_reconciliation_required',
          metadata: { refund_request_id: refundRequestId, reversal_id: reversalId, amount_cents: input.amountCents, error: message },
        })
      }
    } else if (orderRefundStateStarted) {
      await setHeldOrderRefundState({
        db: input.db, orderId: row.order_id, expectedStatus: 'refund_pending', status: order.status,
        refundStatus: order.refund_status ?? 'none', who: input.actor, what: 'buyer_refund_aborted_before_provider_action',
        metadata: { refund_request_id: refundRequestId, error: message },
      })
    }
    throw error
  }
}

export async function reconcileHeldRefund(input: {
  stripe: Stripe
  db: SupabaseClient
  refundRequestId: string
  actor: string
}) {
  const { data: refundRequest, error: requestError } = await input.db.from('settlement_refunds')
    .select('*').eq('id', input.refundRequestId).maybeSingle()
  if (requestError || !refundRequest) throw new Error(requestError?.message ?? 'Settlement refund request was not found')
  if (refundRequest.state === 'succeeded') {
    const { data: order, error: orderError } = await input.db.from('orders')
      .select('refund_status').eq('id', refundRequest.order_id).maybeSingle()
    if (orderError || !order) throw new Error(orderError?.message ?? 'Order for refund reconciliation was not found')
    return {
      status: order.refund_status === 'reconciliation_required' ? 'reconciliation_required' : 'succeeded',
      refundId: refundRequest.stripe_refund_id,
    }
  }
  if (!['pending', 'reversal_succeeded'].includes(refundRequest.state)) {
    throw new Error(`Refund request in ${refundRequest.state} state is not eligible for provider reconciliation`)
  }

  const { data: ledger, error: ledgerError } = await input.db.from('settlement_ledger')
    .select('*').eq('id', refundRequest.ledger_id).maybeSingle()
  if (ledgerError || !ledger) throw new Error(ledgerError?.message ?? 'Settlement ledger row for refund was not found')
  const row = ledger as SettlementLedgerRow
  assertHeldPayoutProcessingAllowed([{
    sellerId: row.seller_id,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  }])
  const { data: order, error: orderError } = await input.db.from('orders')
    .select('type, status').eq('id', row.order_id).maybeSingle()
  if (orderError || !order) throw new Error(orderError?.message ?? 'Order for refund reconciliation was not found')
  const isBasket = order.type === 'product_basket'
  assertFullHeldRefundAmountCents({
    grossAmountCents: Number(row.gross_amount_cents),
    buyerFeeCents: Number(row.buyer_fee_cents ?? 0),
    buyerRefundedCents: Number(row.buyer_refunded_cents ?? 0),
    grossRefundedCents: Number(row.gross_refunded_cents ?? 0),
  }, Number(refundRequest.amount_cents))
  if (isBasket) {
    if (!row.order_line_id) throw new Error('Basket refund reconciliation requires a specific order item')
    await assertHeldBasketLineAppDisputeAllowsSettlement({
      db: input.db, orderId: row.order_id, orderLineId: row.order_line_id, action: 'refund',
    })
  } else {
    await assertHeldAppDisputeAllowsSettlement({
      db: input.db, orderId: row.order_id, action: 'refund', orderStatus: order.status,
    })
  }
  let reversalId = refundRequest.stripe_transfer_reversal_id as string | null
  let providerAttempt = Number(refundRequest.provider_attempt ?? 0)
  if (!Number.isSafeInteger(providerAttempt) || providerAttempt < 0) {
    throw new Error('Refund provider attempt counter is invalid')
  }

  if (Number(refundRequest.seller_reversal_amount_cents) > 0) {
    if (!row.transfer_id) throw new Error('Refund requires a seller reversal but the transfer id is missing')
    const existingReversal = await findHeldRefundTransferReversal(
      input.stripe, row.transfer_id, refundRequest.id, Number(refundRequest.seller_reversal_amount_cents),
    )
    let reversal = existingReversal
    if (!reversal) {
      try {
        reversal = await input.stripe.transfers.createReversal(row.transfer_id, {
          amount: Number(refundRequest.seller_reversal_amount_cents),
          metadata: {
            settlement_refund_id: refundRequest.id,
            provider_attempt: String(providerAttempt), order_id: row.order_id,
          },
        }, { idempotencyKey: `held-reversal-${refundRequest.id}-attempt-${providerAttempt}` })
      } catch (error) {
        if (isConfirmedNoReversal(error)) {
          providerAttempt = await advanceHeldRefundProviderAttempt({
            db: input.db, refundRequestId: refundRequest.id, expectedAttempt: providerAttempt,
            expectedRefundId: null, reason: error instanceof Error ? error.message : 'Stripe confirmed no seller reversal was created',
          })
        }
        throw error
      }
    }
    if (reversal.transfer !== row.transfer_id || reversal.amount !== Number(refundRequest.seller_reversal_amount_cents)) {
      throw new Error('Stripe transfer reversal does not match the recorded seller recovery amount')
    }
    reversalId = reversal.id
  }

  await persistHeldRefundProviderState(input.db, refundRequest.id, {
    stripe_transfer_reversal_id: reversalId,
    state: 'reversal_succeeded',
  })

  let refund: Stripe.Refund | null = null
  if (refundRequest.stripe_refund_id) {
    refund = await input.stripe.refunds.retrieve(refundRequest.stripe_refund_id)
  } else {
    refund = await findHeldStripeRefundForRequest(input.stripe, row.charge_id, refundRequest.id, providerAttempt)
  }
  if (refund) {
    assertHeldStripeRefundMatchesRequest({
      refund, chargeId: row.charge_id, refundRequestId: refundRequest.id,
      amountCents: Number(refundRequest.amount_cents), currency: row.currency,
    })
    if (Number(refund.metadata?.provider_attempt ?? 0) !== providerAttempt) {
      throw new Error('Stripe refund provider attempt does not match the active settlement request')
    }
    if (refund.status === 'failed' || refund.status === 'canceled') {
      providerAttempt = await advanceHeldRefundProviderAttempt({
        db: input.db, refundRequestId: refundRequest.id, expectedAttempt: providerAttempt,
        expectedRefundId: refund.id, reason: `Stripe confirmed refund ${refund.status}`,
      })
      refund = null
    } else if (refund.status === 'pending' || refund.status === 'requires_action') {
      return { status: 'refund_pending', refundId: refund.id, reversalId }
    }
  }
  if (!refund) {
    const { preflightHeldRefundsBeforeRelease } = await import('@/lib/settlement/external-refunds')
    await preflightHeldRefundsBeforeRelease(input.db, input.stripe, [row.charge_id])
    if (isBasket) {
      await assertHeldBasketLineRefundAllowed(input.db, refundRequest.id)
    } else {
      const { data: refundAllowed, error: refundAllowedError } = await input.db.rpc('assert_held_single_item_refund_allowed', {
        p_refund_request_id: refundRequest.id,
      })
      if (refundAllowedError) throw new Error(`Single-item refund provider gate blocked reconciliation: ${refundAllowedError.message}`)
      if (refundAllowed !== true) throw new Error('Single-item refund provider gate did not confirm reconciliation is safe')
    }
    refund = await input.stripe.refunds.create({
      charge: row.charge_id,
      amount: Number(refundRequest.amount_cents),
      metadata: {
        flow: 'held_payout', order_id: row.order_id,
        ...(row.order_line_id ? { order_line_id: row.order_line_id } : {}),
        settlement_refund_id: refundRequest.id, provider_attempt: String(providerAttempt),
      },
    }, { idempotencyKey: `held-refund-${refundRequest.id}-attempt-${providerAttempt}` })
  }

  assertHeldStripeRefundMatchesRequest({
    refund, chargeId: row.charge_id, refundRequestId: refundRequest.id,
    amountCents: Number(refundRequest.amount_cents), currency: row.currency,
  })

  await persistHeldRefundProviderState(input.db, refundRequest.id, {
    stripe_refund_id: refund.id,
    state: 'reversal_succeeded',
  })

  if (refund.status === 'succeeded') {
    const finalized = await finalizeSettlementRefund(input.db, refundRequest.id, refund.id, reversalId, input.actor)
    return { status: finalized, refundId: refund.id, reversalId }
  }

  await writeSettlementAudit(input.db, {
    who: input.actor,
    what: refund.status === 'pending' || refund.status === 'requires_action'
      ? 'buyer_refund_provider_pending'
      : 'buyer_refund_outcome_reconciliation_required',
    orderId: row.order_id,
    beforeState: 'reconciliation_required',
    afterState: 'reconciliation_required',
    metadata: { refund_id: refund.id, provider_status: refund.status, reversal_id: reversalId, refund_request_id: refundRequest.id },
  })
  return {
    status: refund.status === 'pending' || refund.status === 'requires_action' ? 'refund_pending' : 'reconciliation_required',
    refundId: refund.id,
    reversalId,
  }
}

export async function finalizeSettlementRefund(
  db: SupabaseClient,
  refundRequestId: string,
  refundId: string,
  reversalId: string | null,
  actor: string,
): Promise<'succeeded' | 'reconciliation_required'> {
  const { data: request, error: requestError } = await db.from('settlement_refunds')
    .select('order_id').eq('id', refundRequestId).maybeSingle()
  if (requestError || !request) throw new Error(requestError?.message ?? 'Settlement refund request was not found')
  const { data: order, error: orderError } = await db.from('orders')
    .select('type').eq('id', request.order_id).maybeSingle()
  if (orderError || !order) throw new Error(orderError?.message ?? 'Order for refund finalization was not found')

  const { data, error } = order.type === 'product_basket'
    ? await db.rpc('finalize_held_basket_line_refund', {
      p_refund_request_id: refundRequestId,
      p_stripe_refund_id: refundId,
      p_transfer_reversal_id: reversalId,
      p_who: actor,
    })
    : await db.rpc('finalize_held_settlement_refund', {
      p_refund_request_id: refundRequestId,
      p_stripe_refund_id: refundId,
      p_transfer_reversal_id: reversalId,
      p_who: actor,
    })
  if (error) throw new Error(`Could not finalize confirmed refund: ${error.message}`)
  if (data === 'succeeded' || data === 'reconciliation_required') return data
  throw new Error('Refund finalization returned an unexpected result')
}

export async function confirmPaidPayout(db: SupabaseClient, payoutId: string, accountId: string) {
  const { data: rows, error } = await db.from('settlement_ledger')
    .select('id, order_id, order_line_id, release_batch_key, seller_id, gross_amount_cents, original_amount_cents, amount_cents, state')
    .eq('payout_id', payoutId)
    .eq('stripe_account_id', accountId)
    .in('state', ['release_pending', 'released'])
  if (error) throw error
  const orderIds = Array.from(new Set((rows ?? []).map(row => row.order_id as string)))
  if (!rows?.length) return
  assertHeldPayoutProcessingAllowed(rows.map(row => ({
    sellerId: row.seller_id,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  })))

  const { data: orders, error: ordersError } = await db.from('orders').select('id, type').in('id', orderIds)
  if (ordersError) throw ordersError
  const orderTypeById = new Map((orders ?? []).map(order => [order.id as string, order.type as string]))
  if (orderTypeById.size !== orderIds.length) throw new Error('One or more payout orders could not be resolved')
  const finalizedBasketLines = new Set<string>()
  for (const row of rows) {
    if (orderTypeById.get(row.order_id as string) !== 'product_basket') continue
    const lineId = row.order_line_id as string | null
    const batchKey = row.release_batch_key as string | null
    if (!lineId || !batchKey) throw new Error(`Basket payout ${payoutId} is missing its line or stable batch identity`)
    const key = `${row.order_id}:${lineId}`
    if (finalizedBasketLines.has(key)) continue
    const { error: finalizeError } = await db.rpc('finalize_held_basket_line_payout', {
      p_order_id: row.order_id,
      p_order_item_id: lineId,
      p_payout_id: payoutId,
      p_stripe_account_id: accountId,
      p_release_batch_key: batchKey,
    })
    if (finalizeError) throw finalizeError
    finalizedBasketLines.add(key)
  }

  for (const orderId of orderIds.filter(id => orderTypeById.get(id) !== 'product_basket')) {
    const { error: finalizeError } = await db.rpc('finalize_held_order_payout', {
      p_order_id: orderId,
      p_payout_id: payoutId,
      p_stripe_account_id: accountId,
    })
    if (finalizeError) throw finalizeError
  }
}

export async function failPaidPayout(db: SupabaseClient, payoutId: string, accountId: string, failureCode?: string | null) {
  const { data: rows, error } = await db.from('settlement_ledger')
    .select('id, order_id, seller_id, gross_amount_cents, original_amount_cents, amount_cents')
    .eq('payout_id', payoutId).eq('stripe_account_id', accountId).in('state', ['release_pending', 'payout_failed'])
  if (error) throw error
  const orderIds = Array.from(new Set((rows ?? []).map(row => row.order_id as string)))
  if (!rows?.length) return
  assertHeldPayoutProcessingAllowed(rows.map(row => ({
    sellerId: row.seller_id,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  })))
  const { error: updateError } = await db.from('settlement_ledger').update({
    state: 'payout_failed',
    reason: failureCode ?? 'Stripe reported payout.failed',
    updated_at: new Date().toISOString(),
  }).eq('payout_id', payoutId).eq('stripe_account_id', accountId).in('state', ['release_pending', 'payout_failed'])
  if (updateError) throw updateError

  const { data: orders, error: ordersError } = await db.from('orders')
    .select('id, type, status, refund_status').in('id', orderIds)
  if (ordersError) throw ordersError
  const orderById = new Map((orders ?? []).map(order => [order.id as string, order]))
  if (orderById.size !== orderIds.length) throw new Error('One or more failed-payout orders could not be resolved')
  for (const orderId of orderIds) {
    const currentOrder = orderById.get(orderId)
    if (!currentOrder) throw new Error(`Order ${orderId} for failed payout was not found`)
    const preserveRefundState = ['pending', 'reconciliation_required'].includes(currentOrder.refund_status ?? '')
    let updatedOrder = false
    if (!preserveRefundState && currentOrder.type !== 'product_basket') {
      const { data: updated, error: orderUpdateError } = await db.from('orders').update({ status: 'payout_failed', updated_at: new Date().toISOString() })
        .eq('id', orderId).in('status', ['release_pending', 'payout_failed']).select('id').maybeSingle()
      if (orderUpdateError) throw orderUpdateError
      updatedOrder = Boolean(updated)
    }
    await writeSettlementAudit(db, {
      who: 'system', what: 'seller_bank_payout_failed', orderId,
      beforeState: currentOrder.status,
      afterState: updatedOrder ? 'payout_failed' : currentOrder.status,
      metadata: {
        payout_id: payoutId,
        payout_state: 'payout_failed',
        failure_code: failureCode ?? null,
        refund_reconciliation_preserved: preserveRefundState,
      },
    })
  }
}

export async function retryFailedHeldPayout(input: {
  stripe: Stripe
  db: SupabaseClient
  orderId: string
  orderLineId?: string
  actor: 'admin'
  reason: string
}) {
  const { data: order, error: orderError } = await input.db.from('orders')
    .select('type, status, amount, payment_amount_cents').eq('id', input.orderId).maybeSingle()
  if (orderError) throw orderError
  if (!order) throw new Error('Order was not found')
  if (order.status === 'chargeback_open') throw new Error('An open Stripe chargeback blocks payout retry')
  if (order.type === 'product_basket' && !input.orderLineId) {
    throw new Error('Basket payout retry requires a specific order item')
  }
  if (order.type !== 'product_basket' && input.orderLineId) {
    throw new Error('A basket item id cannot be used to retry a non-basket payout')
  }
  if (order.type === 'product_basket') {
    await assertHeldBasketExtensionEligible(input.db, input.orderId, order)
  }

  let failedRowsQuery = input.db.from('settlement_ledger')
    .select('*')
    .eq('order_id', input.orderId)
    .eq('state', 'payout_failed')
  if (input.orderLineId) failedRowsQuery = failedRowsQuery.eq('order_line_id', input.orderLineId)
  const { data, error } = await failedRowsQuery
  if (error) throw error
  if (!data?.length) throw new Error('No failed seller payouts are available to retry')
  if (order.type === 'product_basket'
    && (data.length !== 1 || data[0].order_line_id !== input.orderLineId)) {
    throw new Error('Basket payout retry must identify exactly one failed settlement line')
  }
  if (order.type === 'product_basket') {
    await assertHeldBasketLineAppDisputeAllowsSettlement({
      db: input.db, orderId: input.orderId, orderLineId: input.orderLineId!, action: 'release',
    })
  } else {
    await assertHeldAppDisputeAllowsSettlement({
      db: input.db, orderId: input.orderId, action: 'release', orderStatus: order.status,
    })
  }
  assertHeldPayoutProcessingAllowed(data.map(row => ({
    sellerId: row.seller_id,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  })))

  // Some failed rows have no seller transfer yet. Do not create one until
  // provider refunds have been rechecked and the order-level gate is clear.
  const { preflightHeldRefundsBeforeRelease } = await import('@/lib/settlement/external-refunds')
  await preflightHeldRefundsBeforeRelease(input.db, input.stripe, data.map(row => row.charge_id))
  const { data: refundGateAllowed, error: refundGateError } = await input.db.rpc('assert_held_order_release_allowed', {
    p_order_id: input.orderId,
  })
  if (refundGateError) throw new Error(`Refund reconciliation blocks payout retry: ${refundGateError.message}`)
  if (refundGateAllowed !== true) throw new Error('Refund reconciliation did not confirm payout retry eligibility')

  const payoutGroups = new Map<string, { accountId: string; payoutId: string }>()
  for (const row of data) {
    if (!await verifyManualPayoutSchedule(input.stripe, row.stripe_account_id)) {
      throw new Error(`Connected account ${row.stripe_account_id} is not configured for manual payouts`)
    }
    if (row.payout_id) {
      payoutGroups.set(`${row.stripe_account_id}:${row.payout_id}`, {
        accountId: row.stripe_account_id as string,
        payoutId: row.payout_id as string,
      })
      continue
    }

    // A payout-setup failure is recorded before a seller transfer or bank
    // payout exists. Recreate only the missing balance transfer after the
    // account is verified as manual-payout, then continue through the normal
    // idempotent release path.
    if (!row.transfer_id) {
      const transfer = await createHeldTransfer({
        stripe: input.stripe,
        db: input.db,
        orderId: input.orderId,
        orderLineId: row.order_line_id,
        sellerId: row.seller_id,
        stripeAccountId: row.stripe_account_id,
        chargeId: row.charge_id,
        grossAmountCents: Number(row.gross_amount_cents),
        buyerFeeCents: Number(row.buyer_fee_cents ?? 0),
        platformFeeCents: Number(row.platform_fee_cents),
        currency: row.currency,
        actor: input.actor,
      })
      if (row.order_line_id) {
        const { error: itemUpdateError } = await input.db.from('order_items').update({
          stripe_transfer_id: transfer.transfer_id,
          transfer_status: 'created',
          transfer_error: null,
          updated_at: new Date().toISOString(),
        }).eq('id', row.order_line_id)
        if (itemUpdateError) throw itemUpdateError
      }
    }
  }

  for (const { accountId, payoutId } of Array.from(payoutGroups.values())) {
    const payout = await input.stripe.payouts.retrieve(payoutId, {}, { stripeAccount: accountId })
    if (payout.status !== 'failed' && payout.status !== 'canceled') {
      throw new Error(`Payout ${payoutId} is ${payout.status}; it is not safe to retry`)
    }
    if (!await verifyManualPayoutSchedule(input.stripe, accountId)) {
      throw new Error(`Connected account ${accountId} is no longer configured for manual payouts`)
    }
  }

  for (const row of data) {
    const hadPayoutAttempt = Boolean(row.payout_id)
    const transferWasMissing = !row.transfer_id
    if (transferWasMissing) continue // createHeldTransfer already saved this row as held
    let resetQuery = input.db.from('settlement_ledger').update({
      state: 'held',
      payout_id: null,
      release_batch_key: null,
      ...(hadPayoutAttempt ? { payout_attempt: Number(row.payout_attempt ?? 0) + 1 } : {}),
      actor: input.actor,
      reason: input.reason,
      updated_at: new Date().toISOString(),
    }).eq('id', row.id).eq('state', 'payout_failed')
    resetQuery = row.payout_id ? resetQuery.eq('payout_id', row.payout_id) : resetQuery.is('payout_id', null)
    const { data: reset, error: resetError } = await resetQuery
      .select('id').maybeSingle()
    if (resetError) throw resetError
    if (!reset) throw new Error(`Failed payout row ${row.id} changed during retry preparation`)
  }

  await writeSettlementAudit(input.db, {
    who: input.actor,
    what: 'seller_bank_payout_retry_authorized',
    orderId: input.orderId,
    beforeState: 'payout_failed',
    afterState: 'held',
    metadata: {
      reason: input.reason,
      ledger_ids: data.map(row => row.id),
      prior_payout_ids: Array.from(payoutGroups.values()).map(item => item.payoutId),
      restored_transfers: data.filter(row => !row.transfer_id).map(row => row.id),
    },
  })

  return releaseHeldOrder({
    stripe: input.stripe,
    db: input.db,
    orderId: input.orderId,
    orderLineId: input.orderLineId,
    actor: input.actor,
    reason: `Retry after confirmed payout failure: ${input.reason}`,
  })
}
