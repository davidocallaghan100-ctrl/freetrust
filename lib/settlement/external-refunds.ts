import Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { sendUnallocatedHeldRefundAdminAlert } from '@/lib/resend'
import {
  buildExternalRefundReversalIdempotencyKey,
  calculateExternalRefundRecovery,
  normalizeExternalRefundAllocations,
} from '@/lib/settlement/policy'
import {
  assertHeldPayoutProcessingAllowed,
  finalizeSettlementRefund,
  isHeldPayoutEventAllowed,
} from '@/lib/settlement/held-payout'

type ExternalRefundAllocation = {
  ledger_id: string
  amount_cents: number
  expected_seller_reversal_cents: number
  seller_reversed_before_cents: number
}

type RefundLedgerRow = {
  id: string
  order_id: string
  seller_id: string
  gross_amount_cents: number | null
  amount_cents: number
  charge_id: string
  seller_reversed_cents: number
  original_amount_cents: number
  transfer_id: string | null
  currency: string
  state: string
}

type RefundObservation =
  | { source: 'stripe_webhook'; rawEventId: string }
  | { source: 'release_preflight'; rawEventId: null }

function stripeObjectId(value: string | { id: string } | null | undefined): string | null {
  if (typeof value === 'string') return value
  return value && typeof value.id === 'string' ? value.id : null
}

function stripeErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const value = (error as { code?: unknown }).code
  return typeof value === 'string' ? value : null
}

function isConfirmedInsufficientBalance(error: unknown): boolean {
  return ['balance_insufficient', 'insufficient_balance', 'insufficient_funds'].includes(stripeErrorCode(error) ?? '')
}

function normalizedProviderSnapshot(refund: Stripe.Refund) {
  return {
    id: refund.id,
    charge: stripeObjectId(refund.charge),
    amount: refund.amount,
    currency: refund.currency?.toUpperCase() ?? null,
    status: refund.status,
    created: refund.created,
    reason: refund.reason ?? null,
    flow: refund.metadata?.flow ?? null,
    settlement_refund_id: refund.metadata?.settlement_refund_id ?? null,
  }
}

async function listAllTransferReversals(stripe: Stripe, transferId: string) {
  type TransferReversal = Awaited<ReturnType<Stripe['transfers']['listReversals']>>['data'][number]
  const reversals: TransferReversal[] = []
  let startingAfter: string | undefined
  do {
    const page = await stripe.transfers.listReversals(transferId, {
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    reversals.push(...page.data)
    startingAfter = page.has_more ? page.data[page.data.length - 1]?.id : undefined
    if (page.has_more && !startingAfter) throw new Error(`Could not paginate transfer reversals for ${transferId}`)
  } while (startingAfter)
  return reversals
}

async function sendQuarantineAlert(db: SupabaseClient, refund: Stripe.Refund, orderId: string, orderTitle: string, currency: string) {
  const { data: claim, error: claimError } = await db.rpc('claim_unallocated_held_refund_alert', {
    p_refund_id: refund.id,
  })
  if (claimError) throw new Error(`Could not claim external refund alert: ${claimError.message}`)
  if (claim !== 'claimed') return

  try {
    await sendUnallocatedHeldRefundAdminAlert({
      refundId: refund.id,
      chargeId: stripeObjectId(refund.charge) ?? 'unknown',
      orderId,
      orderTitle,
      amountCents: refund.amount,
      currency,
      createdAt: new Date(refund.created * 1000).toISOString(),
    })
    const { data: marked, error: markError } = await db.rpc('mark_unallocated_held_refund_alert_sent', {
      p_refund_id: refund.id,
    })
    if (markError || marked !== true) {
      throw new Error(markError?.message ?? 'Alert send status was not recorded')
    }
  } catch (error) {
    const { error: releaseError } = await db.rpc('release_unallocated_held_refund_alert_claim', {
      p_refund_id: refund.id,
    })
    if (releaseError) console.error('[Held payout] Could not release external-refund alert claim:', releaseError.message)
    throw error
  }
}

async function recordAndAlertUnallocatedRefund(
  db: SupabaseClient,
  refund: Stripe.Refund,
  chargeId: string,
  orderId: string,
  orderTitle: string,
  currency: string,
  observation: RefundObservation,
) {
  const { data: recorded, error } = await db.rpc('complete_pending_held_external_refund', {
    p_refund_id: refund.id,
    p_charge_id: chargeId,
    p_order_id: orderId,
    p_amount_cents: refund.amount,
    p_currency: currency,
    p_provider_created_at: new Date(refund.created * 1000).toISOString(),
    p_raw_event_id: observation.rawEventId,
    p_metadata: normalizedProviderSnapshot(refund),
    p_observation_source: observation.source,
  })
  if (error || !recorded) {
    throw new Error(`Could not quarantine external Stripe refund ${refund.id}: ${error?.message ?? 'no evidence returned'}`)
  }
  await sendQuarantineAlert(db, refund, orderId, orderTitle, currency)
}

export async function confirmHeldRefundsFromChargeEvent(
  db: SupabaseClient,
  stripe: Stripe,
  event: Stripe.Event,
  charge: Stripe.Charge,
) {
  if (event.type !== 'charge.refunded') {
    throw new Error('External held-refund reconciliation requires a charge.refunded event')
  }
  const eventCharge = event.data.object as Stripe.Charge | undefined
  if (!eventCharge || eventCharge.object !== 'charge' || !eventCharge.id
    || eventCharge.id !== charge.id || eventCharge.livemode !== event.livemode) {
    throw new Error('Stripe refund event charge does not match its signed event payload')
  }
  return reconcileHeldRefundsForCharge(db, stripe, charge, { source: 'stripe_webhook', rawEventId: event.id })
}

export async function confirmHeldRefundsFromRefundEvent(
  db: SupabaseClient,
  stripe: Stripe,
  event: Stripe.Event,
) {
  if (event.type !== 'refund.updated') {
    throw new Error('External held-refund status reconciliation requires a refund.updated event')
  }
  const eventRefund = event.data.object as Stripe.Refund | undefined
  if (!eventRefund || eventRefund.object !== 'refund' || !eventRefund.id) {
    throw new Error('Stripe refund.updated payload does not match its signed event')
  }
  const refund = await stripe.refunds.retrieve(eventRefund.id)
  if (refund.id !== eventRefund.id) {
    throw new Error('Current Stripe Refund does not match the signed refund.updated event')
  }
  const chargeId = stripeObjectId(refund.charge)
  if (!chargeId) throw new Error(`Stripe refund ${refund.id} is missing its charge identity`)
  const charge = await stripe.charges.retrieve(chargeId)
  if (charge.id !== chargeId || charge.livemode !== event.livemode) {
    throw new Error('Current Stripe charge does not match the refund.updated event mode')
  }
  return reconcileHeldRefundsForCharge(db, stripe, charge, { source: 'stripe_webhook', rawEventId: event.id })
}

export async function preflightHeldRefundsBeforeRelease(
  db: SupabaseClient,
  stripe: Stripe,
  chargeIds: string[],
) {
  for (const chargeId of Array.from(new Set(chargeIds.filter(Boolean)))) {
    const charge = await stripe.charges.retrieve(chargeId)
    if (charge.id !== chargeId) {
      throw new Error(`Stripe charge ${chargeId} did not match the requested charge`)
    }
    await reconcileHeldRefundsForCharge(db, stripe, charge, { source: 'release_preflight', rawEventId: null })
    const { data: rows, error: rowsError } = await db.from('settlement_ledger')
      .select('order_id').eq('charge_id', chargeId)
    if (rowsError) throw rowsError
    const orderIds = Array.from(new Set((rows ?? []).map(row => row.order_id as string)))
    if (!orderIds.length) continue
    const { data: pending, error: pendingError } = await db.from('settlement_external_refund_status')
      .select('refund_id').in('order_id', orderIds).in('provider_status', ['pending', 'requires_action']).limit(1)
    if (pendingError) throw pendingError
    if (pending?.length) {
      throw new Error(`Pending external Stripe refund ${pending[0].refund_id} blocks held-payout settlement`)
    }
  }
}

async function reconcileHeldRefundsForCharge(
  db: SupabaseClient,
  stripe: Stripe,
  charge: Stripe.Charge,
  observation: RefundObservation,
) {
  const { data: ledgerRows, error: ledgerError } = await db.from('settlement_ledger')
    .select('id, order_id, seller_id, gross_amount_cents, amount_cents, charge_id, seller_reversed_cents, original_amount_cents, transfer_id, currency, state')
    .eq('charge_id', charge.id)
  if (ledgerError) throw ledgerError
  if (!ledgerRows?.length) return
  const typedLedgerRows = ledgerRows as RefundLedgerRow[]
  const identities = typedLedgerRows.map(row => ({
    sellerId: row.seller_id,
    amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
  }))
  if (!isHeldPayoutEventAllowed(charge.livemode, identities)) {
    throw new Error('External held-refund reconciliation requires the configured Stripe mode and valid persisted held-payout seller identities')
  }
  const orderIds = Array.from(new Set(typedLedgerRows.map(row => row.order_id)))
  if (orderIds.length !== 1) {
    throw new Error(`Charge ${charge.id} maps to multiple marketplace orders; refund reconciliation needs manual investigation`)
  }
  const orderId = orderIds[0]
  const { data: order, error: orderError } = await db.from('orders')
    .select('id, title')
    .eq('id', orderId)
    .maybeSingle()
  if (orderError || !order) throw new Error(orderError?.message ?? 'Marketplace order for external refund was not found')

  const refunds: Stripe.Refund[] = []
  let startingAfter: string | undefined
  do {
    const page = await stripe.refunds.list({
      charge: charge.id,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    refunds.push(...page.data)
    startingAfter = page.has_more ? page.data[page.data.length - 1]?.id : undefined
    if (page.has_more && !startingAfter) throw new Error(`Could not paginate refunds for charge ${charge.id}`)
  } while (startingAfter)

  for (const refund of refunds) {
    if (!refund.id) continue
    if (!Number.isSafeInteger(refund.amount) || refund.amount <= 0) {
      throw new Error(`Stripe refund ${refund.id} has an invalid amount`)
    }
    if (!Number.isSafeInteger(refund.created) || refund.created <= 0) {
      throw new Error(`Stripe refund ${refund.id} has invalid creation evidence`)
    }
    const currency = String(refund.currency ?? '').toUpperCase()
    const chargeCurrency = String(charge.currency ?? '').toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency) || !/^[A-Z]{3}$/.test(chargeCurrency)) {
      throw new Error(`Stripe refund ${refund.id} or its charge has an invalid currency`)
    }
    if (currency !== chargeCurrency) throw new Error(`Stripe refund ${refund.id} currency does not match its charge`)
    if (stripeObjectId(refund.charge) !== charge.id) {
      throw new Error(`Stripe refund ${refund.id} does not belong to charge ${charge.id}`)
    }

    const { data: providerMatch, error: providerLookupError } = await db.from('settlement_refunds')
      .select('*').eq('stripe_refund_id', refund.id).maybeSingle()
    if (providerLookupError) throw providerLookupError
    let localRequest = providerMatch
    if (!localRequest && refund.metadata?.settlement_refund_id) {
      const { data, error } = await db.from('settlement_refunds')
        .select('*').eq('id', refund.metadata.settlement_refund_id).maybeSingle()
      if (error) throw error
      localRequest = data
    }

    if (localRequest) {
      const localLedger = typedLedgerRows.find(row => row.id === localRequest.ledger_id)
      if (!localLedger
        || localLedger.charge_id !== charge.id
        || localRequest.order_id !== orderId
        || Number(localRequest.amount_cents) !== refund.amount
        || localLedger.currency.toUpperCase() !== currency
        || chargeCurrency !== currency) {
        throw new Error(`Stripe refund ${refund.id} does not match its local settlement refund request`)
      }
      if (localRequest.state === 'succeeded') {
        if (refund.status !== 'succeeded') {
          throw new Error(`Finalized local refund ${refund.id} has a non-succeeded Stripe status`)
        }
        continue
      }
      if (!['pending', 'reversal_succeeded'].includes(localRequest.state)) {
        throw new Error(`Stripe refund ${refund.id} matches a local request in unexpected state ${localRequest.state}`)
      }
      if (refund.metadata?.settlement_refund_id
        && refund.metadata.settlement_refund_id !== localRequest.id) {
        throw new Error(`Stripe refund ${refund.id} metadata points to a different local request`)
      }
      if (Number(refund.metadata?.provider_attempt ?? 0) !== Number(localRequest.provider_attempt ?? 0)) {
        throw new Error(`Stripe refund ${refund.id} does not match the active local provider attempt`)
      }
      if (refund.status === 'pending' || refund.status === 'requires_action'
        || refund.status === 'failed' || refund.status === 'canceled') {
        if (localRequest.state !== 'reversal_succeeded') {
          throw new Error(`Stripe refund ${refund.id} exists before local seller recovery was confirmed`)
        }
        const { error: localRefundUpdateError } = await db.from('settlement_refunds').update({
          stripe_refund_id: refund.id, updated_at: new Date().toISOString(),
        }).eq('id', localRequest.id).eq('state', 'reversal_succeeded')
        if (localRefundUpdateError) throw localRefundUpdateError
        continue
      }
      if (refund.status !== 'succeeded') {
        throw new Error(`Stripe refund ${refund.id} has an unsupported provider status`)
      }
      const finalized = await finalizeSettlementRefund(
        db, localRequest.id, refund.id, localRequest.stripe_transfer_reversal_id ?? null, 'system',
      )
      if (finalized !== 'succeeded' && finalized !== 'reconciliation_required') {
        throw new Error('Refund finalization returned an unexpected result')
      }
      continue
    }

    const { data: existingEvidence, error: evidenceLookupError } = await db.from('settlement_unallocated_refunds')
      .select('order_id, charge_id, amount_cents, currency')
      .eq('refund_id', refund.id)
      .maybeSingle()
    if (evidenceLookupError) throw evidenceLookupError
    if (existingEvidence && (existingEvidence.order_id !== orderId || existingEvidence.charge_id !== charge.id
      || Number(existingEvidence.amount_cents) !== refund.amount || existingEvidence.currency !== currency)) {
      throw new Error(`Previously observed external refund ${refund.id} no longer matches its provider evidence`)
    }
    if (existingEvidence && refund.status !== 'succeeded') {
      throw new Error(`Previously quarantined external refund ${refund.id} no longer reports succeeded at Stripe`)
    }

    if (refund.status === 'pending' || refund.status === 'requires_action') {
      const { data: observed, error: observeError } = await db.rpc('observe_pending_held_external_refund', {
        p_refund_id: refund.id,
        p_charge_id: charge.id,
        p_order_id: orderId,
        p_amount_cents: refund.amount,
        p_currency: currency,
        p_provider_created_at: new Date(refund.created * 1000).toISOString(),
        p_provider_status: refund.status,
        p_event_id: observation.rawEventId,
        p_metadata: normalizedProviderSnapshot(refund),
      })
      if (observeError || observed !== true) {
        throw new Error(`Could not lock pending external Stripe refund ${refund.id}: ${observeError?.message ?? 'no lock confirmation'}`)
      }
      continue
    }

    if (refund.status === 'failed' || refund.status === 'canceled') {
      const { error: closeError } = await db.rpc('close_pending_held_external_refund', {
        p_refund_id: refund.id,
        p_provider_status: refund.status,
        p_event_id: observation.rawEventId,
        p_metadata: normalizedProviderSnapshot(refund),
      })
      if (closeError) throw new Error(`Could not close the canceled external refund ${refund.id}: ${closeError.message}`)
      continue
    }

    if (refund.status !== 'succeeded') {
      throw new Error(`Stripe refund ${refund.id} has an unsupported provider status`)
    }

    await recordAndAlertUnallocatedRefund(db, refund, charge.id, orderId, order.title ?? `Order ${orderId}`, currency, observation)
  }
}

export async function allocateUnallocatedHeldRefund(input: {
  db: SupabaseClient
  stripe: Stripe
  refundId: string
  orderId: string
  action: 'recover_seller' | 'absorb_platform_loss'
  actor: string
  reason: string
  allocations: Array<{ ledger_id: string; amount_cents: number }>
}) {
  const actor = typeof input.actor === 'string' ? input.actor.trim() : ''
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (!input.refundId || !input.orderId || !actor || !reason || reason.length > 1000) {
    throw new Error('An external refund, order, administrator, and 1–1000 character reason are required')
  }
  const submittedAllocations = normalizeExternalRefundAllocations(input.allocations)

  const { data: evidence, error: evidenceError } = await input.db.from('settlement_unallocated_refunds')
    .select('order_id, charge_id, amount_cents, currency')
    .eq('refund_id', input.refundId)
    .maybeSingle()
  if (evidenceError || !evidence) throw new Error(evidenceError?.message ?? 'External refund evidence was not found')
  if (evidence.order_id !== input.orderId) throw new Error('External refund evidence belongs to a different order')
  const allocations = normalizeExternalRefundAllocations(submittedAllocations, Number(evidence.amount_cents))
  const requestedLedgerIds = allocations.map(line => line.ledger_id)
  const { data: preflightRows, error: preflightError } = await input.db.from('settlement_ledger')
    .select('id, order_id, seller_id, gross_amount_cents, original_amount_cents, amount_cents, charge_id, transfer_id, currency, state')
    .in('id', requestedLedgerIds)
  if (preflightError) throw preflightError
  const preflightById = new Map((preflightRows ?? []).map(row => [row.id, row]))
  if (preflightById.size !== allocations.length) throw new Error('One or more selected settlement lines were not found')
  assertHeldPayoutProcessingAllowed(allocations.map(line => {
    const row = preflightById.get(line.ledger_id)
    return {
      sellerId: row?.seller_id,
      amountCents: Number(row?.gross_amount_cents ?? row?.original_amount_cents ?? row?.amount_cents),
    }
  }))
  const identities = allocations.map(line => {
    const row = preflightById.get(line.ledger_id)
    return {
      sellerId: row?.seller_id,
      amountCents: Number(row?.gross_amount_cents ?? row?.original_amount_cents ?? row?.amount_cents),
    }
  })
  const verifiedCharge = await input.stripe.charges.retrieve(evidence.charge_id)
  if (verifiedCharge.id !== evidence.charge_id || !isHeldPayoutEventAllowed(verifiedCharge.livemode, identities)) {
    throw new Error('External refund charge does not match the configured held-payout Stripe mode or seller pilot')
  }
  const verifiedRefund = await input.stripe.refunds.retrieve(input.refundId)
  if (verifiedRefund.id !== input.refundId
    || verifiedRefund.status !== 'succeeded'
    || stripeObjectId(verifiedRefund.charge) !== evidence.charge_id
    || Number(verifiedRefund.amount) !== Number(evidence.amount_cents)
    || String(verifiedRefund.currency).toUpperCase() !== String(evidence.currency).toUpperCase()) {
    throw new Error('External refund provider evidence does not match the saved allocation')
  }
  for (const line of allocations) {
    const row = preflightById.get(line.ledger_id)
    if (!row || row.order_id !== input.orderId || row.charge_id !== evidence.charge_id) {
      throw new Error(`Settlement line ${line.ledger_id} does not match the quarantined order and Stripe charge`)
    }
    if (String(row.currency).toUpperCase() !== String(evidence.currency).toUpperCase()) {
      throw new Error(`Settlement line ${line.ledger_id} has a different currency from the Stripe refund`)
    }
    if (input.action === 'recover_seller' && !row.transfer_id) {
      throw new Error(`Settlement line ${line.ledger_id} has no seller balance transfer to recover; choose platform loss or request manual review`)
    }
  }

  const { data: claimed, error: claimError } = await input.db.rpc('claim_unallocated_held_refund_allocation', {
    p_refund_id: input.refundId,
    p_order_id: input.orderId,
    p_action: input.action,
    p_actor: actor,
    p_reason: reason,
    p_allocations: allocations,
  })
  if (claimError) throw new Error(`Could not claim external refund allocation: ${claimError.message}`)
  if (claimed === 'completed') return { status: 'already_completed' }
  if (claimed === 'in_progress') return { status: 'in_progress' }
  if (claimed !== 'claimed') throw new Error('External refund allocation returned an unknown claim state')

  try {
    const { data: resolution, error: resolutionError } = await input.db.from('settlement_unallocated_refund_resolutions')
      .select('allocation_plan, action, actor, reason')
      .eq('refund_id', input.refundId)
      .maybeSingle()
    if (resolutionError || !resolution) throw new Error(resolutionError?.message ?? 'Saved external-refund allocation plan was not found')
    if (resolution.action !== input.action || resolution.actor !== actor || resolution.reason !== reason) {
      throw new Error('Saved external-refund allocation intent changed after claim')
    }
    const plan = resolution.allocation_plan as ExternalRefundAllocation[]
    if (!Array.isArray(plan) || !plan.length) throw new Error('Saved external-refund allocation plan is empty')
    const ledgerIds = plan.map(line => line.ledger_id)
    const { data: rows, error: rowsError } = await input.db.from('settlement_ledger')
      .select('id, order_id, seller_id, gross_amount_cents, amount_cents, charge_id, seller_reversed_cents, original_amount_cents, transfer_id, currency, state')
      .in('id', ledgerIds)
    if (rowsError) throw rowsError
    const rowById = new Map(((rows ?? []) as RefundLedgerRow[]).map(row => [row.id, row]))
    if (rowById.size !== plan.length) throw new Error('One or more claimed settlement lines disappeared')
    assertHeldPayoutProcessingAllowed(plan.map(line => {
      const row = rowById.get(line.ledger_id)
      return {
        sellerId: row?.seller_id,
        amountCents: Number(row?.gross_amount_cents ?? row?.original_amount_cents ?? row?.amount_cents),
      }
    }))

    const results = []
    for (const line of plan) {
      const row = rowById.get(line.ledger_id)
      if (!row || row.order_id !== input.orderId || row.charge_id !== evidence.charge_id) {
        throw new Error(`Settlement line ${line.ledger_id} does not match the quarantined order and Stripe charge`)
      }
      if (row.currency.toUpperCase() !== String(evidence.currency).toUpperCase()) {
        throw new Error(`Settlement line ${line.ledger_id} has a different currency from the Stripe refund`)
      }
      let actual = 0
      let reversalId: string | null = null
      if (input.action === 'recover_seller' && line.expected_seller_reversal_cents > 0 && !row.transfer_id) {
        throw new Error(`Settlement line ${line.ledger_id} no longer has a seller balance transfer to recover`)
      }
      if (input.action === 'recover_seller' && line.expected_seller_reversal_cents > 0 && row.transfer_id) {
        const transfer = await input.stripe.transfers.retrieve(row.transfer_id)
        const reversals = await listAllTransferReversals(input.stripe, row.transfer_id)
        const priorExternalReversal = reversals.find(reversal =>
          reversal.metadata?.external_refund_id === input.refundId
            && reversal.metadata?.settlement_ledger_id === line.ledger_id,
        )
        const priorTotalExcludingThisRefund = reversals.reduce((sum, reversal) =>
          sum + (reversal.id === priorExternalReversal?.id ? 0 : Number(reversal.amount)), 0)
        const allReversalsTotal = reversals.reduce((sum, reversal) => sum + Number(reversal.amount), 0)
        if (!Number.isSafeInteger(transfer.amount) || !Number.isSafeInteger(transfer.amount_reversed)
          || transfer.amount !== Number(row.original_amount_cents)
          || transfer.amount_reversed !== allReversalsTotal
          || priorTotalExcludingThisRefund !== Number(row.seller_reversed_cents)) {
          throw new Error(`Stripe transfer reversal history for settlement line ${line.ledger_id} does not match the local ledger`)
        }
        if (priorExternalReversal) {
          actual = Number(priorExternalReversal.amount)
          reversalId = priorExternalReversal.id
          if (actual > line.expected_seller_reversal_cents) {
            throw new Error(`Existing Stripe reversal for ${line.ledger_id} exceeds the saved allocation`)
          }
        } else {
          const availableTransferCents = Math.max(0, transfer.amount - transfer.amount_reversed)
          const requested = Math.min(line.expected_seller_reversal_cents, availableTransferCents)
          if (requested > 0) {
            try {
              const reversal = await input.stripe.transfers.createReversal(row.transfer_id, {
                amount: requested,
                metadata: {
                  flow: 'held_payout',
                  external_refund_id: input.refundId,
                  settlement_ledger_id: line.ledger_id,
                  order_id: input.orderId,
                },
              }, { idempotencyKey: buildExternalRefundReversalIdempotencyKey(input.refundId, line.ledger_id) })
              actual = Number(reversal.amount)
              reversalId = reversal.id
              if (actual !== requested) throw new Error(`Stripe returned an unexpected reversal amount for ${line.ledger_id}`)
            } catch (error) {
              const refreshed = await listAllTransferReversals(input.stripe, row.transfer_id)
              const afterError = refreshed.find(reversal =>
                reversal.metadata?.external_refund_id === input.refundId
                  && reversal.metadata?.settlement_ledger_id === line.ledger_id,
              )
              if (afterError) {
                actual = Number(afterError.amount)
                reversalId = afterError.id
                if (actual !== requested) throw new Error(`Recovered Stripe reversal amount does not match the request for ${line.ledger_id}`)
              } else if (!isConfirmedInsufficientBalance(error)) {
                throw error
              }
            }
          }
        }
      }
      const recovery = calculateExternalRefundRecovery({
        action: input.action,
        refundCents: line.amount_cents,
        expectedSellerReversalCents: line.expected_seller_reversal_cents,
        actualSellerReversalCents: actual,
      })
      results.push({
        ledger_id: line.ledger_id,
        amount_cents: line.amount_cents,
        expected_seller_reversal_cents: line.expected_seller_reversal_cents,
        actual_seller_reversal_cents: actual,
        seller_reversal_shortfall_cents: recovery.sellerReversalShortfallCents,
        platform_loss_cents: recovery.platformLossCents,
        reversal_id: reversalId,
      })
    }

    const { data: completed, error: completeError } = await input.db.rpc('complete_unallocated_held_refund_allocation', {
      p_refund_id: input.refundId,
      p_actor: actor,
      p_results: results,
    })
    if (completeError) throw new Error(`Could not finalize external refund allocation: ${completeError.message}`)
    return { status: 'completed', result: completed }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'External refund allocation failed'
    const { error: failError } = await input.db.rpc('fail_unallocated_held_refund_allocation', {
      p_refund_id: input.refundId,
      p_error: message,
    })
    if (failError) console.error('[Held payout] Could not mark external refund allocation failed:', failError.message)
    throw error
  }
}
