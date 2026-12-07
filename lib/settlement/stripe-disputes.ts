import Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { sendStripeDisputeAdminAlert } from '@/lib/resend'
import {
  calculateDisputeReversalCents,
  buildDisputeRestoreIdempotencyKey,
  compareStripeDisputeEvents,
  isStripeDisputeAdminActionableEvent,
  stripeDisputeAdminAction,
  type OrderedStripeDisputeEvent,
} from '@/lib/settlement/policy'
import {
  assertHeldPayoutProcessingAllowed,
  isHeldPayoutEventAllowed,
  verifyManualPayoutSchedule,
  writeSettlementAudit,
} from '@/lib/settlement/held-payout'

const DISPUTE_EVENTS = new Set([
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
])

type DisputeSnapshot = {
  dispute_id: string
  charge_id: string
  ledger_id: string
  order_id: string
  snapshot: {
    ledger: Record<string, unknown>
    order: Record<string, unknown>
  }
}

export function latestStripeDisputeEvent(events: OrderedStripeDisputeEvent[]): OrderedStripeDisputeEvent | null {
  return [...events].sort(compareStripeDisputeEvents)[0] ?? null
}

function disputeChargeId(dispute: Stripe.Dispute): string | null {
  return typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id ?? null
}

function safeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

function balanceTransactionSnapshot(dispute: Stripe.Dispute): Record<string, unknown>[] {
  const transactions = (dispute as Stripe.Dispute & { balance_transactions?: unknown[] }).balance_transactions
  if (!Array.isArray(transactions)) return []
  return transactions.map(value => {
    const transaction = value && typeof value === 'object' ? value as unknown as Record<string, unknown> : {}
    return {
      id: typeof transaction.id === 'string' ? transaction.id : null,
      type: typeof transaction.type === 'string' ? transaction.type : null,
      reporting_category: typeof transaction.reporting_category === 'string' ? transaction.reporting_category : null,
      amount: safeInteger(transaction.amount),
      fee: safeInteger(transaction.fee),
      net: safeInteger(transaction.net),
      currency: typeof transaction.currency === 'string' ? transaction.currency.toUpperCase() : null,
      created: safeInteger(transaction.created),
    }
  })
}

export async function hasHeldSettlementForCharge(db: SupabaseClient, chargeId: string): Promise<boolean> {
  return (await getHeldSettlementPilotIdentitiesForCharge(db, chargeId)).length > 0
}

export async function getHeldSettlementPilotIdentitiesForCharge(db: SupabaseClient, chargeId: string) {
  const { data, error } = await db.from('settlement_ledger')
    .select('seller_id, gross_amount_cents, original_amount_cents, amount_cents')
    .eq('charge_id', chargeId)
  if (error) throw new Error(`Could not check held settlement for Stripe charge: ${error.message}`)
  return (data ?? []).map(row => ({
    sellerId: row.seller_id as string | null,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  }))
}

export async function handleHeldStripeDisputeEvent(
  db: SupabaseClient,
  stripe: Stripe,
  event: Stripe.Event,
): Promise<boolean> {
  if (!DISPUTE_EVENTS.has(event.type)) return false

  const dispute = event.data.object as Stripe.Dispute
  const chargeId = disputeChargeId(dispute)
  if (!chargeId) throw new Error(`Stripe dispute ${dispute.id} is missing its charge id`)

  const { data: ledgerRows, error: ledgerError } = await db.from('settlement_ledger')
    .select('*')
    .eq('charge_id', chargeId)
  if (ledgerError) throw ledgerError
  if (!ledgerRows?.length) return false
  if (!isHeldPayoutEventAllowed(event.livemode, ledgerRows.map(row => ({
    sellerId: row.seller_id as string | null,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  })))) {
    throw new Error('Held-payout dispute event is not authorized for this Stripe mode or seller')
  }

  const orderIds = Array.from(new Set(ledgerRows.map(row => row.order_id as string)))
  const { data: orders, error: orderError } = await db.from('orders')
    .select('id, title, status, refund_status, review_deadline_at, delivered_at, released_at, fulfilment_type, trust_discount_status')
    .in('id', orderIds)
  if (orderError) throw orderError
  const orderById = new Map((orders ?? []).map(order => [order.id, order]))
  for (const row of ledgerRows) {
    if (!orderById.has(row.order_id as string)) {
      throw new Error(`Order ${row.order_id} for dispute ${dispute.id} was not found`)
    }
  }

  const currency = (dispute.currency ?? 'eur').toUpperCase()
  const { error: eventError } = await db.from('settlement_dispute_events').upsert({
    stripe_event_id: event.id,
    dispute_id: dispute.id,
    charge_id: chargeId,
    event_type: event.type,
    status: dispute.status,
    amount_cents: Number.isSafeInteger(dispute.amount) && dispute.amount >= 0 ? dispute.amount : 0,
    currency,
    reason: dispute.reason ?? null,
    event_created_at: new Date(event.created * 1000).toISOString(),
    balance_transactions: balanceTransactionSnapshot(dispute),
  }, { onConflict: 'stripe_event_id', ignoreDuplicates: true })
  if (eventError) throw new Error(`Could not append Stripe dispute event: ${eventError.message}`)

  const { data: disputeEvents, error: disputeEventsError } = await db.from('settlement_dispute_events')
    .select('stripe_event_id, dispute_id, charge_id, event_type, status, event_created_at, created_at')
    .eq('dispute_id', dispute.id)
    .order('event_created_at', { ascending: false })
    .limit(500)
  if (disputeEventsError) throw disputeEventsError
  const latestEvent = latestStripeDisputeEvent((disputeEvents ?? []) as OrderedStripeDisputeEvent[])
  const isLatestEvent = latestEvent?.stripe_event_id === event.id

  const { data: completedResolutions, error: resolutionError } = await db.from('settlement_dispute_resolutions')
    .select('closing_event_id')
    .eq('dispute_id', dispute.id)
    .eq('state', 'completed')
  if (resolutionError) throw resolutionError
  const alreadyResolvedEvent = (completedResolutions ?? []).some(
    resolution => resolution.closing_event_id === event.id,
  )

  if (isLatestEvent && !alreadyResolvedEvent) {
    const allowTransferReversal = !['won', 'warning_closed', 'prevented'].includes(dispute.status)
    await lockChargeForDispute(db, stripe, dispute, chargeId, ledgerRows, event.id, allowTransferReversal)
  }

  if (isLatestEvent && (event.type === 'charge.dispute.created' || event.type === 'charge.dispute.closed')) {
    const order = orderById.get(orderIds[0])
    try {
      await sendStripeDisputeAdminAlert({
        disputeId: dispute.id,
        orderId: orderIds[0],
        orderTitle: order?.title ?? `Order ${orderIds[0]}`,
        status: dispute.status,
        amountCents: dispute.amount,
        currency,
        reason: dispute.reason,
      })
    } catch (error) {
      console.error('[Held payout] Stripe dispute email alert failed:', error)
    }
  }
  return true
}

async function lockChargeForDispute(
  db: SupabaseClient,
  stripe: Stripe,
  dispute: Stripe.Dispute,
  chargeId: string,
  ledgerRows: Record<string, unknown>[],
  stripeEventId: string,
  allowTransferReversal: boolean,
) {
  const { data: locked, error: lockError } = await db.rpc('lock_held_charge_for_dispute', {
    p_stripe_event_id: stripeEventId,
    p_dispute_id: dispute.id,
    p_charge_id: chargeId,
    p_allow_transfer_reversal: allowTransferReversal,
  })
  if (lockError) throw new Error(`Could not atomically lock held charge for Stripe dispute: ${lockError.message}`)
  if (locked !== true) return

  const { data: snapshots, error: snapshotError } = await db.from('settlement_dispute_snapshots')
    .select('ledger_id, snapshot')
    .eq('dispute_id', dispute.id)
    .eq('charge_id', chargeId)
  if (snapshotError) throw new Error(`Could not read atomic pre-chargeback snapshots: ${snapshotError.message}`)
  const snapshotByLedgerId = new Map((snapshots ?? []).map(snapshot => [snapshot.ledger_id as string, snapshot.snapshot as DisputeSnapshot['snapshot']]))
  if (ledgerRows.some(row => !snapshotByLedgerId.has(String(row.id)))) {
    throw new Error('Atomic dispute lock did not preserve every settlement row snapshot')
  }

  for (const row of ledgerRows) {
    const savedLedger = snapshotByLedgerId.get(String(row.id))?.ledger
    if (!savedLedger || !allowTransferReversal
      || !['held', 'release_pending'].includes(String(savedLedger.state))
      || savedLedger.payout_id
      || typeof savedLedger.transfer_id !== 'string'
      || Number(savedLedger.amount_cents) <= 0) continue
    await ensureAndRecordDisputeTransferReversal({
      db,
      stripe,
      ledgerId: String(row.id),
      savedLedger,
      disputeId: dispute.id,
      stripeEventId,
    })
  }
}

async function ensureAndRecordDisputeTransferReversal(input: {
  db: SupabaseClient
  stripe: Stripe
  ledgerId: string
  savedLedger: Record<string, unknown>
  disputeId: string
  stripeEventId: string
}): Promise<string | null> {
  const { data: claim, error: claimError } = await input.db.rpc('claim_held_chargeback_reversal_attempt', {
    p_ledger_id: input.ledgerId,
    p_dispute_id: input.disputeId,
    p_stripe_event_id: input.stripeEventId,
  })
  if (claimError || !claim || typeof claim !== 'object') {
    throw new Error(`Could not claim a durable Stripe dispute reversal attempt: ${claimError?.message ?? 'invalid claim response'}`)
  }
  const claimData = claim as Record<string, unknown>
  if (claimData.status === 'succeeded') {
    return typeof claimData.reversal_id === 'string' ? claimData.reversal_id : null
  }
  if (claimData.status === 'in_progress') {
    throw new Error(`Stripe dispute reversal for settlement row ${input.ledgerId} is already in progress; retry later`)
  }
  const attemptNo = Number(claimData.attempt_no)
  const idempotencyKey = typeof claimData.idempotency_key === 'string' ? claimData.idempotency_key : ''
  const transferId = typeof claimData.transfer_id === 'string' ? claimData.transfer_id : ''
  if (claimData.status === 'manual_review') {
    throw new Error(`Stripe dispute reversal for settlement row ${input.ledgerId} is unresolved beyond the safe idempotency window; manual review is required`)
  }
  if (claimData.status !== 'claimed' || !Number.isSafeInteger(attemptNo) || attemptNo < 1
    || !idempotencyKey || transferId !== input.savedLedger.transfer_id) {
    throw new Error('Stripe dispute reversal attempt claim did not match the saved settlement transfer')
  }

  let providerReversalConfirmed = false
  try {
    const reversal = await ensureDisputeTransferReversal(
      input.stripe, transferId, input.savedLedger, input.disputeId, idempotencyKey,
    )
    if (!reversal) throw new Error('Stripe transfer has no remaining amount to reverse for the saved held settlement')
    providerReversalConfirmed = true
    const { error: recordError } = await input.db.rpc('record_held_chargeback_reversal_attempt', {
      p_ledger_id: input.ledgerId,
      p_dispute_id: input.disputeId,
      p_attempt_no: attemptNo,
      p_state: 'succeeded',
      p_reversal_id: reversal.id,
      p_error: null,
    })
    if (recordError) throw new Error(`Reversal ${reversal.id} succeeded but its durable result could not be saved: ${recordError.message}`)
    return reversal.id
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown Stripe dispute transfer-reversal failure'
    const outcomeState = providerReversalConfirmed
      || error instanceof StripeDisputeReversalEvidenceError
      || isAmbiguousStripeReversalError(error)
      ? 'uncertain'
      : 'failed'
    const { error: recordError } = await input.db.rpc('record_held_chargeback_reversal_attempt', {
      p_ledger_id: input.ledgerId,
      p_dispute_id: input.disputeId,
      p_attempt_no: attemptNo,
      p_state: outcomeState,
      p_reversal_id: null,
      p_error: message,
    })
    if (recordError) {
      throw new Error(`${message}; durable retry failure could not be recorded: ${recordError.message}`)
    }
    throw error
  }
}

function isAmbiguousStripeReversalError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true
  const candidate = error as {
    type?: unknown
    statusCode?: unknown
    code?: unknown
  }
  if (['StripeConnectionError', 'StripeAPIError', 'StripeIdempotencyError'].includes(String(candidate.type))) {
    return true
  }
  if (typeof candidate.statusCode === 'number'
    && (candidate.statusCode === 408 || candidate.statusCode === 409 || candidate.statusCode === 429 || candidate.statusCode >= 500)) {
    return true
  }
  return ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']
    .includes(String(candidate.code))
}

class StripeDisputeReversalEvidenceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StripeDisputeReversalEvidenceError'
  }
}

type StripeDisputeResolutionInput = {
  db: SupabaseClient
  stripe: Stripe
  disputeId: string
  closingEventId: string
  orderId: string
  action: 'restore_seller' | 'confirm_chargeback'
  actor: string
  reason: string
}

export async function resolveHeldStripeDispute(input: StripeDisputeResolutionInput) {
  if (!input.reason.trim() || input.reason.trim().length > 1000) throw new Error('A reason of 1–1000 characters is required')

  const { data: closeEvent, error: closeEventError } = await input.db.from('settlement_dispute_events')
    .select('stripe_event_id, dispute_id, charge_id, event_type, status, amount_cents, currency, event_created_at')
    .eq('stripe_event_id', input.closingEventId)
    .eq('dispute_id', input.disputeId)
    .maybeSingle()
  if (closeEventError || !closeEvent || !isStripeDisputeAdminActionableEvent(closeEvent.event_type, closeEvent.status)) {
    throw new Error(closeEventError?.message ?? 'A documented final Stripe dispute outcome event was not found')
  }
  if (stripeDisputeAdminAction(closeEvent.status) !== input.action) {
    throw new Error('The requested admin action does not match Stripe’s final dispute outcome')
  }

  const { data: latestEvents, error: latestError } = await input.db.from('settlement_dispute_events')
    .select('stripe_event_id, dispute_id, event_type, status, event_created_at, created_at')
    .eq('dispute_id', input.disputeId)
    .order('event_created_at', { ascending: false })
    .limit(500)
  if (latestError) throw latestError
  if (latestStripeDisputeEvent((latestEvents ?? []) as OrderedStripeDisputeEvent[])?.stripe_event_id !== input.closingEventId) {
    throw new Error('A newer Stripe dispute update exists; refresh before reconciling')
  }

  await ensureNoOtherUnresolvedDispute(input.db, closeEvent.charge_id, input.disputeId)

  const { data: snapshots, error: snapshotError } = await input.db.from('settlement_dispute_snapshots')
    .select('ledger_id, order_id, snapshot')
    .eq('dispute_id', input.disputeId)
  if (snapshotError) throw snapshotError
  if (!snapshots?.length || snapshots.some(snapshot => snapshot.order_id !== input.orderId)) {
    throw new Error('The original settlement snapshot for this order is missing or inconsistent')
  }

  const ledgerIdsForGate = snapshots.map(snapshot => snapshot.ledger_id as string)
  const { data: pilotRows, error: pilotRowsError } = await input.db.from('settlement_ledger')
    .select('seller_id, gross_amount_cents, original_amount_cents, amount_cents')
    .in('id', ledgerIdsForGate)
  if (pilotRowsError) throw pilotRowsError
  if (!pilotRows?.length || pilotRows.length !== ledgerIdsForGate.length) {
    throw new Error('Current settlement rows for this dispute are missing or inconsistent')
  }
  const identities = pilotRows.map(row => ({
    sellerId: row.seller_id as string | null,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  }))
  assertHeldPayoutProcessingAllowed(identities)
  const providerDispute = await input.stripe.disputes.retrieve(input.disputeId)
  if (!isHeldPayoutEventAllowed(providerDispute.livemode, identities)) {
    throw new Error('Stripe dispute mode or seller does not match the active held-payout pilot')
  }

  const { data: claim, error: claimError } = await input.db.rpc('claim_held_dispute_resolution', {
    p_closing_event_id: input.closingEventId,
    p_dispute_id: input.disputeId,
    p_charge_id: closeEvent.charge_id,
    p_action: input.action,
    p_actor: input.actor,
    p_reason: input.reason.trim(),
  })
  if (claimError) throw new Error(`Could not claim Stripe dispute action: ${claimError.message}`)
  if (claim === 'completed') return { status: 'already_completed', action: input.action, transferIds: [] as string[] }
  if (claim === 'in_progress') throw new Error('This Stripe dispute action is already being processed; retry after it finishes')
  if (claim !== 'claimed') throw new Error('Stripe dispute action returned an unexpected claim state')

  try {
    const ledgerIds = snapshots.map(snapshot => snapshot.ledger_id as string)
    const { data: currentRows, error: ledgerError } = await input.db.from('settlement_ledger')
      .select('*').in('id', ledgerIds)
    if (ledgerError) throw ledgerError
    const currentById = new Map((currentRows ?? []).map(row => [row.id, row]))
    const transferIds: string[] = []

    if (input.action === 'confirm_chargeback') {
      for (const snapshot of snapshots as DisputeSnapshot[]) {
        const savedLedger = snapshot.snapshot.ledger
        const current = currentById.get(snapshot.ledger_id)
        if (!current) throw new Error(`Settlement row ${snapshot.ledger_id} was not found`)
        if (current.state !== 'chargeback') throw new Error(`Settlement row ${current.id} is no longer chargeback-locked`)
        if (['held', 'release_pending'].includes(String(savedLedger.state))
          && !savedLedger.payout_id
          && typeof savedLedger.transfer_id === 'string'
          && Number(savedLedger.amount_cents) > 0) {
          const reversalId = await ensureAndRecordDisputeTransferReversal({
            db: input.db,
            stripe: input.stripe,
            ledgerId: snapshot.ledger_id,
            savedLedger,
            disputeId: input.disputeId,
            stripeEventId: input.closingEventId,
          })
          if (reversalId) transferIds.push(reversalId)
        }
        const { error: orderLockError } = await input.db.from('orders')
          .update({ status: 'chargeback_open', updated_at: new Date().toISOString() })
          .eq('id', input.orderId)
          .neq('status', 'chargeback_open')
        if (orderLockError) throw orderLockError
      }
    } else {
      for (const snapshot of snapshots as DisputeSnapshot[]) {
        const savedLedger = snapshot.snapshot.ledger
        const savedOrder = snapshot.snapshot.order
        const current = currentById.get(snapshot.ledger_id)
        if (!current) throw new Error(`Settlement row ${snapshot.ledger_id} was not found`)
        const savedState = String(savedLedger.state ?? '')
        if (!['held', 'release_pending', 'released', 'payout_failed', 'refunded', 'reversed'].includes(savedState)) {
          throw new Error(`Cannot restore seller from pre-dispute settlement state ${savedState || 'unknown'}`)
        }
        if (Number(current.gross_refunded_cents ?? 0) !== Number(savedLedger.gross_refunded_cents ?? 0)
          || Number(current.buyer_refunded_cents ?? 0) !== Number(savedLedger.buyer_refunded_cents ?? 0)
          || Number(current.seller_reversed_cents ?? 0) !== Number(savedLedger.seller_reversed_cents ?? 0)) {
          throw new Error('Refund allocation changed while the dispute was open; keep funds locked for manual review')
        }

        let restoredTransferId = typeof savedLedger.transfer_id === 'string' ? savedLedger.transfer_id : null
        if (current.state === 'chargeback'
          && ['held', 'release_pending'].includes(savedState)
          && !savedLedger.payout_id
          && typeof savedLedger.transfer_id === 'string') {
          const disputeReversal = await findDisputeTransferReversal(input.stripe, savedLedger.transfer_id, input.disputeId)
          if (disputeReversal) {
            if (!await verifyManualPayoutSchedule(input.stripe, String(savedLedger.stripe_account_id))) {
              throw new Error('Seller account is not configured for manual payouts; no replacement transfer was created')
            }
            if (!Number.isSafeInteger(disputeReversal.amount) || disputeReversal.amount <= 0
              || disputeReversal.amount > Number(savedLedger.amount_cents)) {
              throw new Error('Stripe dispute reversal amount does not match the saved settlement amount')
            }
            const { data: priorTransfers } = await input.stripe.transfers.list({
              transfer_group: String(savedLedger.order_id), limit: 100,
            })
            let replacement = priorTransfers.find(transfer =>
              transfer.metadata?.stripe_dispute_restore_id === input.disputeId
                && transfer.metadata?.settlement_ledger_id === snapshot.ledger_id,
            )
            if (!replacement) {
              replacement = await input.stripe.transfers.create({
                amount: disputeReversal.amount,
                currency: String(savedLedger.currency).toLowerCase(),
                destination: String(savedLedger.stripe_account_id),
                source_transaction: String(savedLedger.charge_id),
                transfer_group: String(savedLedger.order_id),
                metadata: {
                  flow: 'held_payout',
                  order_id: String(savedLedger.order_id),
                  ...(savedLedger.order_line_id ? { order_line_id: String(savedLedger.order_line_id) } : {}),
                  settlement_ledger_id: snapshot.ledger_id,
                  stripe_dispute_restore_id: input.disputeId,
                },
              }, { idempotencyKey: buildDisputeRestoreIdempotencyKey(snapshot.ledger_id, input.disputeId) })
            }
            restoredTransferId = replacement.id
            transferIds.push(replacement.id)
          }
        }

        if (current.state === 'chargeback') {
          const { data: updatedLedger, error: restoreError } = await input.db.from('settlement_ledger').update({
            state: savedState,
            amount_cents: Number(savedLedger.amount_cents),
            transfer_id: restoredTransferId,
            payout_id: savedLedger.payout_id ?? null,
            actor: 'admin',
            reason: `Stripe dispute ${input.disputeId} won; admin restoration: ${input.reason.trim()}`,
            updated_at: new Date().toISOString(),
          }).eq('id', snapshot.ledger_id).eq('state', 'chargeback').select('id').maybeSingle()
          if (restoreError) throw restoreError
          if (!updatedLedger) throw new Error(`Settlement row ${snapshot.ledger_id} changed during restoration`)
        } else if (current.state !== savedState) {
          throw new Error(`Settlement row ${snapshot.ledger_id} changed to ${current.state}; keep funds locked for manual review`)
        } else if (current.transfer_id) {
          transferIds.push(current.transfer_id)
        }

        const previousOrderStatus = String(savedOrder.status ?? '')
        if (!previousOrderStatus || previousOrderStatus === 'chargeback_open') {
          throw new Error('The saved order state is not safe to restore; keep funds locked for manual review')
        }
        const { data: restoredOrder, error: orderRestoreError } = await input.db.from('orders')
          .update({ status: previousOrderStatus, updated_at: new Date().toISOString() })
          .eq('id', input.orderId)
          .eq('status', 'chargeback_open')
          .select('id')
          .maybeSingle()
        if (orderRestoreError) throw orderRestoreError
        if (!restoredOrder) {
          const { data: currentOrder, error: currentOrderError } = await input.db.from('orders')
            .select('status').eq('id', input.orderId).maybeSingle()
          if (currentOrderError) throw currentOrderError
          if (currentOrder?.status !== previousOrderStatus) throw new Error('Order state changed during dispute restoration')
        }
      }
    }

    const { error: completeError } = await input.db.rpc('complete_held_dispute_resolution', {
      p_closing_event_id: input.closingEventId,
      p_order_id: input.orderId,
      p_transfer_ids: Array.from(new Set(transferIds)),
    })
    if (completeError) throw new Error(`Could not complete the audited Stripe dispute action: ${completeError.message}`)
    return {
      status: 'completed',
      action: input.action,
      transferIds: Array.from(new Set(transferIds)),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Stripe dispute reconciliation failed'
    const { error: failError } = await input.db.rpc('fail_held_dispute_resolution', {
      p_closing_event_id: input.closingEventId,
      p_error: message,
    })
    if (failError) console.error('[Held payout] Could not mark dispute action failed:', failError.message)
    throw error
  }
}

async function findDisputeTransferReversal(stripe: Stripe, transferId: string, disputeId: string) {
  let startingAfter: string | undefined
  do {
    const page = await stripe.transfers.listReversals(transferId, {
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    const matching = page.data.find(reversal => reversal.metadata?.stripe_dispute_id === disputeId)
    if (matching) return matching
    startingAfter = page.has_more ? page.data[page.data.length - 1]?.id : undefined
    if (page.has_more && !startingAfter) throw new Error(`Could not paginate Stripe reversals for transfer ${transferId}`)
  } while (startingAfter)
  return null
}

async function ensureDisputeTransferReversal(
  stripe: Stripe,
  transferId: string,
  ledger: Record<string, unknown>,
  disputeId: string,
  idempotencyKey: string,
) {
  const expectedRemainingAmount = Number(ledger.amount_cents)
  if (!Number.isSafeInteger(expectedRemainingAmount) || expectedRemainingAmount <= 0) {
    throw new StripeDisputeReversalEvidenceError(
      `Stripe dispute reversal for transfer ${transferId} has an invalid saved settlement balance`,
    )
  }

  const existing = await findDisputeTransferReversal(stripe, transferId, disputeId)
  if (existing) {
    if (!Number.isSafeInteger(existing.amount) || existing.amount !== expectedRemainingAmount) {
      throw new StripeDisputeReversalEvidenceError(
        `Stripe dispute reversal ${existing.id} does not match the saved remaining settlement amount`,
      )
    }
    return existing
  }

  const transfer = await stripe.transfers.retrieve(transferId)
  const expectedOriginalAmount = Number(ledger.original_amount_cents ?? ledger.amount_cents)
  if (!Number.isSafeInteger(expectedOriginalAmount) || transfer.amount !== expectedOriginalAmount) {
    throw new Error(`Stripe transfer ${transferId} does not match its saved settlement amount`)
  }
  const reversalAmount = calculateDisputeReversalCents(transfer.amount, transfer.amount_reversed)
  if (reversalAmount !== expectedRemainingAmount) {
    throw new Error(`Stripe transfer ${transferId} has an unrecorded reversal; keep the settlement locked for review`)
  }
  if (reversalAmount === 0) return null

  return stripe.transfers.createReversal(transferId, {
    amount: reversalAmount,
    metadata: {
      stripe_dispute_id: disputeId,
      order_id: String(ledger.order_id),
      flow: 'held_payout',
    },
  }, { idempotencyKey })
}

async function ensureNoOtherUnresolvedDispute(db: SupabaseClient, chargeId: string, currentDisputeId: string) {
  const { data: events, error } = await db.from('settlement_dispute_events')
    .select('stripe_event_id, dispute_id, event_type, status, event_created_at, created_at')
    .eq('charge_id', chargeId)
    .order('event_created_at', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(500)
  if (error) throw error
  const eventsByDispute = new Map<string, NonNullable<typeof events>[number][]>()
  for (const event of events ?? []) {
    const values = eventsByDispute.get(event.dispute_id) ?? []
    values.push(event)
    eventsByDispute.set(event.dispute_id, values)
  }
  const otherLatest = Array.from(eventsByDispute.values())
    .map(values => latestStripeDisputeEvent(values as OrderedStripeDisputeEvent[]))
    .filter((event): event is OrderedStripeDisputeEvent => event !== null && event.dispute_id !== currentDisputeId)
  for (const event of otherLatest) {
    if (!isStripeDisputeAdminActionableEvent(event.event_type, event.status)) {
      throw new Error(`Another Stripe dispute ${event.dispute_id} is still open on this charge`)
    }
    const { data: resolution, error: resolutionError } = await db.from('settlement_dispute_resolutions')
      .select('state').eq('closing_event_id', event.stripe_event_id).maybeSingle()
    if (resolutionError) throw resolutionError
    if (resolution?.state !== 'completed') {
      throw new Error(`Another Stripe dispute ${event.dispute_id} still needs admin reconciliation`)
    }
  }
}
