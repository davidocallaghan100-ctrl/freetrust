export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAppDisputeForSettlementLine, type AdminAppDispute } from '@/lib/settlement/admin-dispute-scope'
import { assertFullHeldRefundAmountCents, isHeldPayoutAppDisputeOutcomeAllowed, isStripeDisputeAdminActionableEvent } from '@/lib/settlement/policy'
import {
  isHeldPayoutExtensionProcessingContextAvailable,
  isHeldPayoutProcessingEnvironmentAvailable,
  isHeldPayoutProcessingIdentityAvailable,
  reconcileHeldRefund,
  refundHeldLedgerRow,
  releaseHeldOrder,
  retryFailedHeldPayout,
} from '@/lib/settlement/held-payout'
import { latestStripeDisputeEvent, resolveHeldStripeDispute } from '@/lib/settlement/stripe-disputes'
import { allocateUnallocatedHeldRefund } from '@/lib/settlement/external-refunds'

type StripeDisputeEvent = {
  stripe_event_id: string
  dispute_id: string
  charge_id: string
  event_type: string
  status: string
  amount_cents: number
  currency: string
  reason: string | null
  event_created_at: string
  created_at?: string
}

function getStripeClient() {
  const key = process.env.STRIPE_SECRET_KEY
  return key ? new Stripe(key, { apiVersion: '2024-04-10' }) : null
}

function unavailableReason() {
  if (!isHeldPayoutProcessingEnvironmentAvailable()) return 'Settlement processing is unavailable for the configured Stripe environment.'
  return null
}

async function assertAdminAppDisputesAllowAction(
  db: ReturnType<typeof createAdminClient>,
  orderId: string,
  action: 'release' | 'refund',
) {
  const { data: disputes, error } = await db.from('disputes')
    .select('status, resolved_in_favour_of, resolved_at')
    .eq('order_id', orderId)
    .is('closed_at', null)
  if (error || !disputes) throw new Error(`Could not verify app-dispute state before ${action}`)
  if (disputes.some(dispute => dispute.status !== 'reviewing'
    || !dispute.resolved_at
    || !isHeldPayoutAppDisputeOutcomeAllowed(action, dispute.resolved_in_favour_of))) {
    throw new Error(`An unresolved or split app dispute blocks this ${action}`)
  }
}

export async function GET() {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response

  const reason = unavailableReason()
  if (reason) return NextResponse.json({ enabled: false, reason, rows: [], accounts: [] }, { headers: { 'Cache-Control': 'no-store' } })
  const stripe = getStripeClient()
  if (!stripe) return NextResponse.json({ enabled: false, reason: 'Stripe is not configured.', rows: [], accounts: [] }, { headers: { 'Cache-Control': 'no-store' } })

  const db = createAdminClient()
  const { data: ledgerRows, error: ledgerError } = await db.from('settlement_ledger')
    .select('id, order_id, order_line_id, seller_id, stripe_account_id, amount_cents, original_amount_cents, seller_reversed_cents, gross_amount_cents, gross_refunded_cents, buyer_fee_cents, buyer_refunded_cents, platform_fee_cents, currency, charge_id, transfer_id, transfer_reversal_id, refund_id, payout_id, payout_attempt, state, actor, reason, created_at, updated_at')
    .order('created_at', { ascending: false })
    .limit(150)
  if (ledgerError) return NextResponse.json({ error: 'Could not load settlement ledger.' }, { status: 500 })

  const heldLedgerRows = ledgerRows ?? []
  const chargeIds = Array.from(new Set(heldLedgerRows.map(row => row.charge_id as string)))
  const { data: disputeEvents, error: stripeDisputeError } = chargeIds.length
    ? await db.from('settlement_dispute_events')
      .select('stripe_event_id, dispute_id, charge_id, event_type, status, amount_cents, currency, reason, event_created_at, created_at')
      .in('charge_id', chargeIds)
      .order('event_created_at', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(500)
    : { data: [], error: null }
  if (stripeDisputeError) return NextResponse.json({ error: 'Could not load Stripe dispute history.' }, { status: 500 })

  const eventsByDispute = new Map<string, StripeDisputeEvent[]>()
  for (const event of disputeEvents ?? []) {
    const values = eventsByDispute.get(event.dispute_id) ?? []
    values.push(event as StripeDisputeEvent)
    eventsByDispute.set(event.dispute_id, values)
  }
  const latestEventByDispute = new Map<string, StripeDisputeEvent>()
  for (const [disputeId, events] of Array.from(eventsByDispute.entries())) {
    const latest = latestStripeDisputeEvent(events)
    if (latest) latestEventByDispute.set(disputeId, latest as StripeDisputeEvent)
  }
  const latestCloseIds = Array.from(latestEventByDispute.values())
    .filter(event => isStripeDisputeAdminActionableEvent(event.event_type, event.status))
    .map(event => event.stripe_event_id)
  const { data: resolutionRows, error: resolutionError } = latestCloseIds.length
    ? await db.from('settlement_dispute_resolutions')
      .select('closing_event_id, action, state, actor, reason, transfer_ids, updated_at, completed_at, last_error')
      .in('closing_event_id', latestCloseIds)
    : { data: [], error: null }
  if (resolutionError) return NextResponse.json({ error: 'Could not load Stripe dispute actions.' }, { status: 500 })
  const resolutionByCloseEventId = new Map((resolutionRows ?? []).map(row => [row.closing_event_id, row]))
  const stripeDisputesByCharge = new Map<string, Array<StripeDisputeEvent & { resolution: unknown }>>()
  for (const event of Array.from(latestEventByDispute.values())) {
    const resolution = isStripeDisputeAdminActionableEvent(event.event_type, event.status)
      ? resolutionByCloseEventId.get(event.stripe_event_id) ?? null
      : null
    const values = stripeDisputesByCharge.get(event.charge_id) ?? []
    values.push({ ...event, resolution })
    stripeDisputesByCharge.set(event.charge_id, values)
  }

  const { data: refundRows, error: refundError } = await db.from('settlement_refunds')
    .select('id, ledger_id, order_id, amount_cents, seller_reversal_amount_cents, stripe_transfer_reversal_id, stripe_refund_id, state, created_by, reason, created_at, updated_at')
    .in('state', ['pending', 'reversal_succeeded', 'failed'])
    .order('created_at', { ascending: false })
    .limit(100)
  if (refundError) return NextResponse.json({ error: 'Could not load refund reconciliation records.' }, { status: 500 })
  const allowedLedgerIds = new Set(heldLedgerRows.map(row => row.id as string))
  const visibleRefundRows = (refundRows ?? []).filter(row => allowedLedgerIds.has(row.ledger_id as string))

  const externalRefundResult = chargeIds.length
    ? await db.from('settlement_unallocated_refunds')
      .select('refund_id, charge_id, order_id, amount_cents, currency, created_at, observed_at, observation_source, raw_event_id, order_status_before, refund_status_before, metadata')
      .in('charge_id', chargeIds)
      .order('observed_at', { ascending: false })
      .limit(100)
    : { data: [], error: null }
  const externalRefundRows = externalRefundResult.data
  const externalRefundError = externalRefundResult.error
  if (externalRefundError) return NextResponse.json({ error: 'Could not load external Stripe refund evidence. The reconciliation migration may not be available in this environment.' }, { status: 503 })
  const externalRefundIds = (externalRefundRows ?? []).map(row => row.refund_id as string)
  const externalChargeIds = Array.from(new Set((externalRefundRows ?? []).map(row => row.charge_id as string)))
  const [externalResolutionResult, externalLedgerResult] = await Promise.all([
    externalRefundIds.length
      ? db.from('settlement_unallocated_refund_resolutions')
        .select('refund_id, order_id, action, state, actor, reason, allocation_plan, result, attempt_count, last_error, created_at, updated_at, completed_at, alert_sent_at')
        .in('refund_id', externalRefundIds)
      : Promise.resolve({ data: [], error: null }),
    externalChargeIds.length
      ? db.from('settlement_ledger')
        .select('id, order_id, charge_id, order_line_id, seller_id, amount_cents, original_amount_cents, seller_reversed_cents, gross_amount_cents, buyer_fee_cents, buyer_refunded_cents, currency, transfer_id, state')
        .in('charge_id', externalChargeIds)
      : Promise.resolve({ data: [], error: null }),
  ])
  if (externalResolutionResult.error || externalLedgerResult.error) {
    return NextResponse.json({ error: 'Could not load external refund reconciliation details.' }, { status: 500 })
  }

  const orderIds = Array.from(new Set([
    ...heldLedgerRows.map(row => row.order_id as string),
    ...visibleRefundRows.map(row => row.order_id as string),
    ...(externalRefundRows ?? []).map(row => row.order_id as string),
  ]))
  const sellerIds = Array.from(new Set(heldLedgerRows.map(row => row.seller_id as string)))
  const orderLineIds = Array.from(new Set(heldLedgerRows.map(row => row.order_line_id as string | null).filter((id): id is string => Boolean(id))))
  const accountIds = Array.from(new Set(heldLedgerRows.map(row => row.stripe_account_id as string)))
  const [ordersResult, profilesResult, disputesResult, orderItemsResult] = await Promise.all([
    orderIds.length
      ? db.from('orders').select('id, title, type, status, buyer_id, seller_id, created_at, delivered_at, review_deadline_at, released_at, refund_status').in('id', orderIds)
      : Promise.resolve({ data: [], error: null }),
    sellerIds.length
      ? db.from('profiles').select('id, full_name, username, stripe_account_id').in('id', sellerIds)
      : Promise.resolve({ data: [], error: null }),
    orderIds.length
      ? db.from('disputes').select('id, order_id, order_item_id, status, resolved_in_favour_of, resolved_at, closed_at, created_at').in('order_id', orderIds).order('created_at', { ascending: false })
      : Promise.resolve({ data: [], error: null }),
    orderLineIds.length
      ? db.from('order_items').select('id, order_id, delivery_status, review_deadline_at').in('id', orderLineIds)
      : Promise.resolve({ data: [], error: null }),
  ])
  if (ordersResult.error || profilesResult.error || disputesResult.error || !disputesResult.data || orderItemsResult.error) return NextResponse.json({ error: 'Could not load settlement participants.' }, { status: 500 })

  const orderById = new Map((ordersResult.data ?? []).map(order => [order.id, order]))
  const sellerById = new Map((profilesResult.data ?? []).map(profile => [profile.id, profile]))
  const appDisputes = disputesResult.data as AdminAppDispute[]
  const orderItemById = new Map((orderItemsResult.data ?? []).map(item => [item.id, item]))
  const accounts = await Promise.all(accountIds.slice(0, 50).map(async accountId => {
    try {
      const [account, balance] = await Promise.all([
        stripe.accounts.retrieve(accountId),
        stripe.balance.retrieve({}, { stripeAccount: accountId }),
      ])
      return {
        accountId,
        chargesEnabled: Boolean(account.charges_enabled),
        payoutsEnabled: Boolean(account.payouts_enabled),
        payoutInterval: account.settings?.payouts?.schedule?.interval ?? 'unknown',
        available: balance.available.map(item => ({ currency: item.currency.toUpperCase(), amountCents: item.amount })),
        pending: balance.pending.map(item => ({ currency: item.currency.toUpperCase(), amountCents: item.amount })),
        error: null,
      }
    } catch (error) {
      return {
        accountId,
        chargesEnabled: false,
        payoutsEnabled: false,
        payoutInterval: 'unknown',
        available: [],
        pending: [],
        error: error instanceof Error ? error.message : 'Could not read connected account',
      }
    }
  }))
  const rows = heldLedgerRows.map(row => {
    const order = orderById.get(row.order_id)
    const relevantActiveDisputes = appDisputes.filter(dispute =>
      dispute.order_id === row.order_id
      && dispute.closed_at === null
      && (dispute.order_item_id === null || dispute.order_item_id === row.order_line_id),
    )
    return {
      ...row,
      hasActiveAppDispute: relevantActiveDisputes.length > 0,
      appDisputeBlocksRelease: relevantActiveDisputes.some(dispute => dispute.status !== 'reviewing'
        || !dispute.resolved_at
        || !isHeldPayoutAppDisputeOutcomeAllowed('release', dispute.resolved_in_favour_of)),
      appDisputeBlocksRefund: relevantActiveDisputes.some(dispute => dispute.status !== 'reviewing'
        || !dispute.resolved_at
        || !isHeldPayoutAppDisputeOutcomeAllowed('refund', dispute.resolved_in_favour_of)),
      order: order ? {
        ...order,
        dispute: selectAppDisputeForSettlementLine({
          order_id: row.order_id as string,
          order_line_id: row.order_line_id as string | null,
        }, appDisputes),
      } : null,
      order_item: row.order_line_id ? orderItemById.get(row.order_line_id as string) ?? null : null,
      seller: sellerById.get(row.seller_id) ?? null,
      stripeDisputes: stripeDisputesByCharge.get(row.charge_id) ?? [],
    }
  })

  const refunds = visibleRefundRows.map(row => ({ ...row, order: orderById.get(row.order_id) ?? null }))
  const resolutionByRefundId = new Map((externalResolutionResult.data ?? []).map(row => [row.refund_id, row]))
  const externalRefunds = (externalRefundRows ?? []).map(refund => ({
    ...refund,
    resolution: resolutionByRefundId.get(refund.refund_id) ?? null,
    order: orderById.get(refund.order_id) ?? null,
    ledgerLines: (externalLedgerResult.data ?? [])
      .filter(line => line.order_id === refund.order_id && line.charge_id === refund.charge_id)
      .map(line => ({
        ...line,
        remaining_buyer_cents: Math.max(0, Number(line.gross_amount_cents) + Number(line.buyer_fee_cents ?? 0) - Number(line.buyer_refunded_cents ?? 0)),
      })),
  }))
  return NextResponse.json({ enabled: true, asOf: new Date().toISOString(), rows, refunds, externalRefunds, accounts }, {
    headers: { 'Cache-Control': 'no-store' },
  })
}

export async function POST(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response
  if (!isHeldPayoutProcessingEnvironmentAvailable()) {
    return NextResponse.json({ error: 'Settlement actions are unavailable for the configured Stripe environment.' }, { status: 503 })
  }

  const stripe = getStripeClient()
  if (!stripe) return NextResponse.json({ error: 'Stripe is not configured.' }, { status: 503 })
  const body = await request.json().catch(() => null) as {
    action?: unknown
    orderId?: unknown
    orderLineId?: unknown
    ledgerId?: unknown
    refundRequestId?: unknown
    externalRefundId?: unknown
    externalRefundAction?: unknown
    allocations?: unknown
    disputeId?: unknown
    closingEventId?: unknown
    amountCents?: unknown
    reason?: unknown
  } | null
  const action = body?.action
  const orderId = typeof body?.orderId === 'string' ? body.orderId.trim() : ''
  const orderLineId = typeof body?.orderLineId === 'string' ? body.orderLineId.trim() : ''
  const ledgerId = typeof body?.ledgerId === 'string' ? body.ledgerId.trim() : ''
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
  if (!['release', 'refund', 'retry_payout', 'reconcile_refund', 'restore_seller', 'confirm_chargeback', 'allocate_external_refund'].includes(String(action))) {
    return NextResponse.json({ error: 'Choose a supported settlement or dispute reconciliation action.' }, { status: 400 })
  }
  if (!orderId || !reason || reason.length > 1000) {
    return NextResponse.json({ error: 'A valid orderId and a reason of 1–1000 characters are required.' }, { status: 400 })
  }

  const db = createAdminClient()
  const { data: order, error: orderLookupError } = await db.from('orders')
    .select('id, type, seller_id, amount, payment_amount_cents')
    .eq('id', orderId)
    .maybeSingle()
  if (orderLookupError || !order) {
    return NextResponse.json({ error: orderLookupError?.message ?? 'Order was not found.' }, { status: 404 })
  }
  const { data: settlementRows, error: settlementRowsError } = await db.from('settlement_ledger')
    .select('seller_id, gross_amount_cents, original_amount_cents, amount_cents')
    .eq('order_id', orderId)
  if (settlementRowsError || !settlementRows?.length
    || settlementRows.some(row => !isHeldPayoutProcessingIdentityAvailable({
      sellerId: row.seller_id as string | null,
      amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
    }))) {
    return NextResponse.json({ error: 'Settlement action requires valid persisted held-payout rows in the configured Stripe environment.' }, { status: 403 })
  }
  if (order.type === 'product_basket') {
    if (orderLineId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderLineId)) {
      return NextResponse.json({ error: 'A valid basket item id is required.' }, { status: 400 })
    }
    const { data: basketLines, error: basketLinesError } = await db.from('order_items')
      .select('seller_id, subtotal_cents, buyer_fee_cents')
      .eq('order_id', orderId)
    if (basketLinesError || !basketLines?.length) {
      return NextResponse.json({ error: 'Could not verify the basket seller and amount snapshots.' }, { status: 503 })
    }
    const basketAmountsValid = basketLines.every(line => {
      const subtotal = Number(line.subtotal_cents)
      const buyerFee = Number(line.buyer_fee_cents ?? 0)
      return Number.isSafeInteger(subtotal) && subtotal > 0
        && Number.isSafeInteger(buyerFee) && buyerFee >= 0
    })
    const basketTotal = basketAmountsValid
      ? basketLines.reduce((sum, line) => sum + Number(line.subtotal_cents) + Number(line.buyer_fee_cents ?? 0), 0)
      : Number.NaN
    const chargedTotal = Number(order.payment_amount_cents ?? order.amount)
    if (!Number.isSafeInteger(basketTotal) || basketTotal <= 0 || basketTotal !== chargedTotal || Number(order.amount) !== chargedTotal) {
      return NextResponse.json({ error: 'The basket total does not match its persisted line snapshots.' }, { status: 403 })
    }
    if (!isHeldPayoutExtensionProcessingContextAvailable(
      basketLines.map(line => line.seller_id as string | null),
      chargedTotal,
    )) {
      return NextResponse.json({ error: 'The persisted basket seller or amount context is invalid.' }, { status: 403 })
    }
  } else if (settlementRows.some(row => row.seller_id !== order.seller_id)) {
    return NextResponse.json({ error: 'The persisted settlement seller does not match the order.' }, { status: 403 })
  }
  try {
    if (action === 'allocate_external_refund') {
      const externalRefundId = typeof body?.externalRefundId === 'string' ? body.externalRefundId.trim() : ''
      const externalRefundAction = body?.externalRefundAction
      const allocations = Array.isArray(body?.allocations) ? body.allocations as Array<{ ledger_id: string; amount_cents: number }> : []
      if (!externalRefundId || !['recover_seller', 'absorb_platform_loss'].includes(String(externalRefundAction))) {
        return NextResponse.json({ error: 'An external refund id and supported allocation action are required.' }, { status: 400 })
      }
      const result = await allocateUnallocatedHeldRefund({
        db, stripe, refundId: externalRefundId, orderId, action: externalRefundAction as 'recover_seller' | 'absorb_platform_loss',
        actor: auth.user.id, reason, allocations,
      })
      return NextResponse.json({ ok: true, result })
    }

    if (action === 'restore_seller' || action === 'confirm_chargeback') {
      const disputeId = typeof body?.disputeId === 'string' ? body.disputeId.trim() : ''
      const closingEventId = typeof body?.closingEventId === 'string' ? body.closingEventId.trim() : ''
      if (!disputeId || !closingEventId) {
        return NextResponse.json({ error: 'A Stripe dispute id and final close-event id are required.' }, { status: 400 })
      }
      const result = await resolveHeldStripeDispute({
        db, stripe, disputeId, closingEventId, orderId,
        action, actor: auth.user.id, reason,
      })
      return NextResponse.json({ ok: true, result })
    }

    if (action === 'release') {
      if (order.type === 'product_basket') {
        if (!orderLineId) return NextResponse.json({ error: 'A specific basket item id is required for release.' }, { status: 400 })
        const { data: item, error: itemError } = await db.from('order_items')
          .select('id, delivery_status, review_deadline_at')
          .eq('id', orderLineId).eq('order_id', orderId).maybeSingle()
        if (itemError || !item) throw new Error(itemError?.message ?? 'Basket item was not found')
        const { data: appDisputes, error: appDisputeError } = await db.from('disputes')
          .select('order_item_id, status, resolved_in_favour_of, resolved_at, closed_at')
          .eq('order_id', orderId).is('closed_at', null)
        if (appDisputeError || !appDisputes) throw new Error('Could not verify basket item dispute status')
        const relevantDispute = appDisputes.find(dispute => dispute.order_item_id === null || dispute.order_item_id === orderLineId)
        const sellerDecision = relevantDispute?.status === 'reviewing'
          && Boolean(relevantDispute.resolved_at)
          && relevantDispute.resolved_in_favour_of === 'seller'
        const reviewElapsed = Boolean(item.review_deadline_at) && new Date(item.review_deadline_at as string).getTime() <= Date.now()
        const disputedItemWithoutSellerDecision = item.delivery_status === 'disputed' && !sellerDecision
        if (!['delivered', 'completed', 'disputed'].includes(item.delivery_status ?? '')
            || disputedItemWithoutSellerDecision
            || (!reviewElapsed && !sellerDecision)) {
          throw new Error('A basket item can be released only after its review deadline or a seller-favourable dispute decision.')
        }
        const result = await releaseHeldOrder({
          stripe, db, orderId, orderLineId, actor: 'admin', reason,
        })
        return NextResponse.json({ ok: true, result })
      }
      await assertAdminAppDisputesAllowAction(db, orderId, 'release')
      const { data: singleOrder, error } = await db.from('orders')
        .select('id, status, review_deadline_at')
        .eq('id', orderId).maybeSingle()
      if (error || !singleOrder) throw new Error(error?.message ?? 'Order was not found')
      if (['disputed', 'chargeback_open'].includes(singleOrder.status)) {
        const { data: dispute, error: disputeError } = await db.from('disputes')
          .select('status, resolved_in_favour_of, resolved_at, closed_at')
          .eq('order_id', orderId)
          .is('closed_at', null)
          .not('resolved_at', 'is', null)
          .order('resolved_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (disputeError || dispute?.status !== 'reviewing' || !isHeldPayoutAppDisputeOutcomeAllowed('release', dispute?.resolved_in_favour_of)) {
          throw new Error('A disputed order can be released only after a recorded seller-favourable admin decision; split outcomes remain held.')
        }
      } else if (singleOrder.status !== 'delivered' || !singleOrder.review_deadline_at || new Date(singleOrder.review_deadline_at).getTime() > Date.now()) {
        throw new Error('A manual release requires an elapsed review deadline or a seller-favourable dispute decision.')
      }
      const result = await releaseHeldOrder({ stripe, db, orderId, actor: 'admin', reason })
      return NextResponse.json({ ok: true, result })
    }

    if (action === 'refund') {
      if (!ledgerId || !Number.isSafeInteger(body?.amountCents) || Number(body?.amountCents) <= 0) {
        return NextResponse.json({ error: 'A settlement ledger id and positive integer amountCents are required.' }, { status: 400 })
      }
      if (order.type === 'product_basket' && !orderLineId) {
        return NextResponse.json({ error: 'A specific basket item id is required for a full-line refund.' }, { status: 400 })
      }
       const { data: ledger, error: ledgerError } = await db.from('settlement_ledger')
         .select('order_id, order_line_id, gross_amount_cents, buyer_fee_cents, gross_refunded_cents, buyer_refunded_cents').eq('id', ledgerId).maybeSingle()
      if (ledgerError || !ledger) throw new Error(ledgerError?.message ?? 'Settlement row was not found')
      if (ledger.order_id !== orderId) throw new Error('Settlement row does not belong to the selected order')
      if (order.type === 'product_basket' && ledger.order_line_id !== orderLineId) {
        throw new Error('Settlement row does not belong to the selected basket item')
      }
      assertFullHeldRefundAmountCents({
        grossAmountCents: Number(ledger.gross_amount_cents),
        buyerFeeCents: Number(ledger.buyer_fee_cents ?? 0),
        buyerRefundedCents: Number(ledger.buyer_refunded_cents ?? 0),
        grossRefundedCents: Number(ledger.gross_refunded_cents ?? 0),
      }, Number(body?.amountCents))
      if (order.type !== 'product_basket') await assertAdminAppDisputesAllowAction(db, orderId, 'refund')
      const { data: currentOrder, error: currentOrderError } = await db.from('orders').select('status').eq('id', orderId).maybeSingle()
      if (currentOrderError || !currentOrder) throw new Error(currentOrderError?.message ?? 'Order was not found')
      if (['disputed', 'chargeback_open'].includes(currentOrder.status)) {
        const { data: dispute, error: disputeError } = await db.from('disputes')
          .select('status, resolved_in_favour_of, resolved_at, closed_at')
          .eq('order_id', orderId)
          .is('closed_at', null)
          .not('resolved_at', 'is', null)
          .order('resolved_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (disputeError || dispute?.status !== 'reviewing' || !isHeldPayoutAppDisputeOutcomeAllowed('refund', dispute?.resolved_in_favour_of)) {
          throw new Error('A disputed-order refund requires a recorded buyer-favourable admin decision; split outcomes remain held.')
        }
      }
      const result = await refundHeldLedgerRow({
        stripe, db, ledgerId, amountCents: Number(body?.amountCents), actor: auth.user.id, reason,
      })
      return NextResponse.json({ ok: true, result })
    }

    if (action === 'reconcile_refund') {
      const refundRequestId = typeof body?.refundRequestId === 'string' ? body.refundRequestId.trim() : ''
      if (!refundRequestId) return NextResponse.json({ error: 'A refund request id is required.' }, { status: 400 })
      const result = await reconcileHeldRefund({ stripe, db, refundRequestId, actor: auth.user.id })
      return NextResponse.json({ ok: true, result })
    }

    if (order.type === 'product_basket' && !orderLineId) {
      return NextResponse.json({ error: 'A specific basket item id is required to retry its payout.' }, { status: 400 })
    }
    const result = await retryFailedHeldPayout({
      stripe, db, orderId, orderLineId: order.type === 'product_basket' ? orderLineId : undefined,
      actor: 'admin', reason,
    })
    return NextResponse.json({ ok: true, result })
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Settlement action failed.' }, { status: 409 })
  }
}
