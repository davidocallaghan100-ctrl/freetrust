export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { isUuid, shapeDisputeResolution } from '@/lib/admin/transaction-query'
import { createAdminClient } from '@/lib/supabase/admin'

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }
const ITEM_LIMIT = 200
const EVIDENCE_LIMIT = 500

type UnknownRow = Record<string, unknown>
type OptionalResult<T> = { available: boolean; rows: T[]; note: string }

function toNullableNumber(value: unknown): number | null {
  if (value == null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function toNullableText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function relationResult<T>(data: T[] | null, error: { message: string } | null, note: string): OptionalResult<T> {
  return error
    ? { available: false, rows: [], note }
    : { available: true, rows: data ?? [], note }
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) {
    auth.response.headers.set('Cache-Control', NO_STORE['Cache-Control'])
    return auth.response
  }

  const { id } = await params
  if (!isUuid(id)) return NextResponse.json({ error: 'Invalid transaction ID' }, { status: 400, headers: NO_STORE })

  try {
    const admin = createAdminClient()
    const { data: order, error: orderError } = await admin.from('orders')
      .select('id,buyer_id,seller_id,listing_id,title,amount,currency,type,status,created_at,updated_at')
      .eq('id', id)
      .maybeSingle()

    if (orderError) {
      console.error('[admin/transactions/[id]] order query failed:', orderError.message)
      return NextResponse.json({ error: 'Transaction details could not be loaded' }, { status: 503, headers: NO_STORE })
    }
    if (!order) return NextResponse.json({ error: 'Transaction not found' }, { status: 404, headers: NO_STORE })

    const [paymentResult, providerResult, discountResult, disputeReasonResult, itemsResult, disputesResult, disputeScopeResult, ledgerResult] = await Promise.all([
      admin.from('orders').select('id,payment_gateway,payment_amount_cents').eq('id', id).maybeSingle(),
      admin.from('orders').select('id,stripe_payment_intent_id,stripe_transfer_id,paypal_capture_id,paypal_payout_batch_id,paypal_payout_status').eq('id', id).maybeSingle(),
      admin.from('orders').select('id,trust_discount_cents,trust_discount_status').eq('id', id).maybeSingle(),
      admin.from('orders').select('id,dispute_reason').eq('id', id).maybeSingle(),
      order.type === 'product_basket'
        ? admin.from('order_items')
          .select('id,order_id,buyer_id,seller_id,listing_id,title,quantity,unit_amount_cents,subtotal_cents,buyer_fee_cents,platform_fee_cents,seller_payout_cents,stripe_transfer_id,transfer_status,paypal_payout_batch_id,paypal_payout_status,delivery_status')
          .eq('order_id', id)
          .order('created_at', { ascending: true })
          .limit(ITEM_LIMIT + 1)
        : Promise.resolve({ data: [], error: null }),
      admin.from('disputes')
        .select('id,order_id,raised_by,against_user,reason,details,status,created_at,closed_at,due_by')
        .eq('order_id', id)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(ITEM_LIMIT + 1),
      admin.from('disputes')
        .select('id,order_item_id,resolved_in_favour_of,resolved_at,created_at')
        .eq('order_id', id)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(ITEM_LIMIT + 1),
      admin.from('settlement_ledger')
        .select('id,order_id,order_line_id,seller_id,amount_cents,original_amount_cents,seller_reversed_cents,gross_amount_cents,gross_refunded_cents,buyer_fee_cents,buyer_refunded_cents,platform_fee_cents,currency,charge_id,transfer_id,transfer_reversal_id,refund_id,payout_id,state,reason,created_at,updated_at')
        .eq('order_id', id)
        .order('created_at', { ascending: false })
        .limit(ITEM_LIMIT + 1),
    ])

    const warnings: string[] = []
    if (paymentResult.error) {
      console.error('[admin/transactions/[id]] explicit payment amount unavailable:', paymentResult.error.message)
      warnings.push('Explicit payment-cents or gateway fields are unavailable; legacy order amounts are not converted.')
    }
    if (providerResult.error) {
      console.error('[admin/transactions/[id]] provider reference fields unavailable:', providerResult.error.message)
      warnings.push('Processor reference fields are unavailable in this schema; no provider payment state is inferred.')
    }
    if (discountResult.error) {
      console.error('[admin/transactions/[id]] TrustCoin discount fields unavailable:', discountResult.error.message)
      warnings.push('TrustCoin discount fields are unavailable in this schema.')
    }
    if (disputeReasonResult.error) {
      console.error('[admin/transactions/[id]] order dispute reason unavailable:', disputeReasonResult.error.message)
    }
    if (itemsResult.error) {
      console.error('[admin/transactions/[id]] basket item query failed:', itemsResult.error.message)
      warnings.push('Basket line details are unavailable; no line totals are inferred from the parent order.')
    }
    if (disputesResult.error) {
      console.error('[admin/transactions/[id]] app dispute query failed:', disputesResult.error.message)
      warnings.push('Application dispute records are unavailable.')
    }
    if (disputeScopeResult.error) {
      console.error('[admin/transactions/[id]] per-line dispute fields unavailable:', disputeScopeResult.error.message)
      warnings.push('Per-line dispute scope and decision evidence are unavailable in this schema.')
    }
    if (ledgerResult.error) {
      console.error('[admin/transactions/[id]] settlement ledger unavailable:', ledgerResult.error.message)
      warnings.push('Settlement ledger evidence is unavailable in this environment; no payout or refund state is inferred.')
    }

    const items = (itemsResult.data ?? []).slice(0, ITEM_LIMIT) as unknown as UnknownRow[]
    const itemTruncated = (itemsResult.data?.length ?? 0) > ITEM_LIMIT
    if (itemTruncated) warnings.push(`Basket line display is limited to ${ITEM_LIMIT} rows; additional lines are omitted.`)

    const baseDisputes = (disputesResult.data ?? []).slice(0, ITEM_LIMIT) as unknown as UnknownRow[]
    const disputesTruncated = (disputesResult.data?.length ?? 0) > ITEM_LIMIT
    if (disputesTruncated) warnings.push(`Application dispute display is limited to the latest ${ITEM_LIMIT} records; additional records are omitted.`)
    const scopeById = new Map((disputeScopeResult.data ?? []).map(row => [row.id, row]))
    const disputes = baseDisputes.map(dispute => {
      const scope = scopeById.get(dispute.id)
      return {
        id: String(dispute.id),
        orderItemId: disputeScopeResult.error ? null : toNullableText(scope?.order_item_id),
        reason: toNullableText(dispute.reason),
        details: toNullableText(dispute.details),
        status: toNullableText(dispute.status),
        createdAt: toNullableText(dispute.created_at),
        closedAt: toNullableText(dispute.closed_at),
        dueBy: toNullableText(dispute.due_by),
        raisedById: toNullableText(dispute.raised_by),
        againstUserId: toNullableText(dispute.against_user),
        resolvedInFavourOf: disputeScopeResult.error ? null : toNullableText(scope?.resolved_in_favour_of),
        resolvedAt: disputeScopeResult.error ? null : toNullableText(scope?.resolved_at),
      }
    })

    const ledgerRows = (ledgerResult.data ?? []).slice(0, ITEM_LIMIT) as unknown as UnknownRow[]
    const ledgerTruncated = (ledgerResult.data?.length ?? 0) > ITEM_LIMIT
    if (ledgerTruncated) warnings.push(`Settlement ledger display is limited to the latest ${ITEM_LIMIT} rows.`)

    const ledgerIds = ledgerRows.map(row => String(row.id)).filter(Boolean)
    const chargeIds = Array.from(new Set(ledgerRows.map(row => toNullableText(row.charge_id)).filter((value): value is string => Boolean(value))))
    const [refundsResult, stripeEventsResult] = await Promise.all([
      !ledgerResult.error && ledgerIds.length
        ? admin.from('settlement_refunds')
          .select('id,ledger_id,order_id,amount_cents,seller_reversal_amount_cents,stripe_transfer_reversal_id,stripe_refund_id,state,reason,created_at,updated_at')
          .in('ledger_id', ledgerIds)
          .order('created_at', { ascending: false })
          .limit(EVIDENCE_LIMIT + 1)
        : Promise.resolve({ data: [], error: ledgerResult.error ?? null }),
      !ledgerResult.error && chargeIds.length
        ? admin.from('settlement_dispute_events')
          .select('stripe_event_id,dispute_id,charge_id,event_type,status,amount_cents,currency,reason,event_created_at,created_at')
          .in('charge_id', chargeIds)
          .order('event_created_at', { ascending: false })
          .limit(EVIDENCE_LIMIT + 1)
        : Promise.resolve({ data: [], error: ledgerResult.error ?? null }),
    ])

    if (refundsResult.error) {
      console.error('[admin/transactions/[id]] settlement refunds unavailable:', refundsResult.error.message)
      warnings.push('Settlement refund request history is unavailable; refund outcomes are not inferred from order status.')
    }
    if (stripeEventsResult.error) {
      console.error('[admin/transactions/[id]] provider dispute history unavailable:', stripeEventsResult.error.message)
      warnings.push('Stored Stripe dispute-event history is unavailable; application dispute records are shown separately.')
    }

    const stripeEvents = (stripeEventsResult.data ?? []).slice(0, EVIDENCE_LIMIT)
    const closeEventIds = Array.from(new Set(stripeEvents
      .filter(event => event.event_type === 'charge.dispute.closed' || event.status === 'prevented')
      .map(event => event.stripe_event_id)))
    const resolutionResult = !stripeEventsResult.error && closeEventIds.length
      ? await admin.from('settlement_dispute_resolutions')
        .select('closing_event_id,action,state,reason,updated_at,completed_at,last_error')
        .in('closing_event_id', closeEventIds)
        .limit(EVIDENCE_LIMIT)
      : { data: [], error: stripeEventsResult.error ?? null }

    if (resolutionResult.error) {
      console.error('[admin/transactions/[id]] provider dispute resolutions unavailable:', resolutionResult.error.message)
      warnings.push('Stored Stripe dispute-resolution records are unavailable.')
    }

    const participantIds = Array.from(new Set([
      order.buyer_id,
      order.seller_id,
      ...items.flatMap(item => [item.buyer_id, item.seller_id]),
      ...disputes.flatMap(dispute => [dispute.raisedById, dispute.againstUserId]),
      ...ledgerRows.map(row => toNullableText(row.seller_id)),
    ].filter((value): value is string => Boolean(value))))
    const [profilesResult, listingResult] = await Promise.all([
      participantIds.length
        ? admin.from('profiles').select('id,full_name,first_name,last_name,username,country,account_type,created_at,is_verified,verification_status').in('id', participantIds)
        : Promise.resolve({ data: [], error: null }),
      order.listing_id
        ? admin.from('listings').select('id,title,product_type,status,category').eq('id', order.listing_id).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ])

    if (profilesResult.error) {
      console.error('[admin/transactions/[id]] member enrichment failed:', profilesResult.error.message)
      warnings.push('Member profile names are unavailable; participant IDs remain visible.')
    }
    if (listingResult.error) {
      console.error('[admin/transactions/[id]] listing lookup failed:', listingResult.error.message)
      warnings.push('Linked listing details are unavailable.')
    }

    const profileById = new Map((profilesResult.data ?? []).map(profile => [profile.id, profile]))
    const displayName = (userId: unknown) => {
      if (typeof userId !== 'string') return 'Member unavailable'
      const profile = profileById.get(userId)
      if (!profile) return 'Member unavailable'
      return [profile.first_name, profile.last_name].filter(Boolean).join(' ') || profile.full_name || profile.username || 'Member unavailable'
    }
    const buyer = order.buyer_id ? profileById.get(order.buyer_id) ?? null : null
    const seller = order.seller_id ? profileById.get(order.seller_id) ?? null : null
    const refundRows = (refundsResult.data ?? []).slice(0, EVIDENCE_LIMIT)
    const refundTruncated = (refundsResult.data?.length ?? 0) > EVIDENCE_LIMIT
    const stripeEventRows = stripeEvents.slice(0, EVIDENCE_LIMIT)
    const stripeEventTruncated = stripeEventsResult.data ? stripeEventsResult.data.length > EVIDENCE_LIMIT : false
    if (refundTruncated) warnings.push(`Settlement refund display is limited to ${EVIDENCE_LIMIT} rows.`)
    if (stripeEventTruncated) warnings.push(`Stripe dispute-event display is limited to ${EVIDENCE_LIMIT} rows.`)

    const resolutionByEventId = new Map((resolutionResult.data ?? []).map(row => [row.closing_event_id, row]))
    const itemRows = items.map(item => ({
      id: String(item.id),
      title: toNullableText(item.title) ?? 'Untitled item',
      quantity: toNullableNumber(item.quantity),
      unitAmountCents: toNullableNumber(item.unit_amount_cents),
      subtotalCents: toNullableNumber(item.subtotal_cents),
      buyerFeeCents: toNullableNumber(item.buyer_fee_cents),
      platformFeeSnapshotCents: toNullableNumber(item.platform_fee_cents),
      sellerPayoutSnapshotCents: toNullableNumber(item.seller_payout_cents),
      deliveryStatus: toNullableText(item.delivery_status),
      sellerId: toNullableText(item.seller_id),
      sellerName: displayName(item.seller_id),
      listingId: toNullableText(item.listing_id),
      stripeTransferRecorded: Boolean(item.stripe_transfer_id),
      transferStatus: toNullableText(item.transfer_status),
      paypalPayoutBatchRecorded: Boolean(item.paypal_payout_batch_id),
      paypalPayoutStatus: toNullableText(item.paypal_payout_status),
    }))

    const transaction = {
      id: order.id,
      buyerId: order.buyer_id,
      sellerId: order.seller_id,
      listingId: order.listing_id,
      title: order.title,
      amount: order.amount,
      currency: order.currency,
      type: order.type,
      status: order.status,
      createdAt: order.created_at,
      updatedAt: order.updated_at,
      buyer: buyer ? {
        id: buyer.id,
        name: displayName(buyer.id),
        country: buyer.country,
        accountType: buyer.account_type,
        verified: buyer.is_verified === true || buyer.verification_status === 'verified',
        registeredAt: buyer.created_at,
      } : null,
      seller: seller ? {
        id: seller.id,
        name: displayName(seller.id),
        country: seller.country,
        accountType: seller.account_type,
        verified: seller.is_verified === true || seller.verification_status === 'verified',
        registeredAt: seller.created_at,
      } : null,
      listing: listingResult.data ?? null,
      paymentEvidence: {
        available: !paymentResult.error,
        gateway: paymentResult.error ? null : toNullableText(paymentResult.data?.payment_gateway),
        paymentAmountCents: paymentResult.error ? null : toNullableNumber(paymentResult.data?.payment_amount_cents),
        stripePaymentIntentRecorded: providerResult.error ? null : Boolean(providerResult.data?.stripe_payment_intent_id),
        stripeTransferRecorded: providerResult.error ? null : Boolean(providerResult.data?.stripe_transfer_id),
        paypalCaptureRecorded: providerResult.error ? null : Boolean(providerResult.data?.paypal_capture_id),
        paypalPayoutBatchRecorded: providerResult.error ? null : Boolean(providerResult.data?.paypal_payout_batch_id),
        paypalPayoutStatus: providerResult.error ? null : toNullableText(providerResult.data?.paypal_payout_status),
        providerReferencesAvailable: !providerResult.error,
      },
      trustDiscount: {
        available: !discountResult.error,
        cents: discountResult.error ? null : toNullableNumber(discountResult.data?.trust_discount_cents),
        status: discountResult.error ? null : toNullableText(discountResult.data?.trust_discount_status),
      },
      orderDisputeReason: disputeReasonResult.error ? null : toNullableText(disputeReasonResult.data?.dispute_reason),
    }

    return NextResponse.json({
      transaction,
      items: {
        available: order.type !== 'product_basket' || !itemsResult.error,
        rows: itemRows,
        note: order.type === 'product_basket'
          ? 'Basket line values are historical snapshots, not recognised revenue or final payout totals.'
          : 'This order is not a multi-seller basket; no item rows are implied.',
      },
      disputes: {
        available: !disputesResult.error,
        lineScopeAvailable: !disputeScopeResult.error,
        rows: disputes.map(dispute => ({
          ...dispute,
          raisedBy: displayName(dispute.raisedById),
          against: displayName(dispute.againstUserId),
        })),
      },
      settlement: {
        ledger: relationResult(ledgerRows, ledgerResult.error, ledgerResult.error
          ? 'Settlement ledger schema or access is unavailable; no payout state is inferred.'
          : 'No matching ledger rows is not proof that a provider transfer or refund did not occur.'),
        refunds: relationResult(refundRows, refundsResult.error, refundsResult.error
          ? 'Settlement refund request history is unavailable; order status is not used as refund proof.'
          : 'Refund rows are persisted app reconciliation records, not a calculation of net revenue.'),
        stripeDisputes: relationResult(stripeEventRows.map(event => ({
          stripeEventId: event.stripe_event_id,
          disputeId: event.dispute_id,
          chargeId: event.charge_id,
          eventType: event.event_type,
          status: event.status,
          amountCents: Number(event.amount_cents),
          currency: event.currency,
          reason: event.reason,
          eventCreatedAt: event.event_created_at,
          resolution: shapeDisputeResolution(resolutionByEventId.get(event.stripe_event_id)),
        })), stripeEventsResult.error, stripeEventsResult.error
          ? 'Stored Stripe dispute-event history is unavailable; no provider dispute outcome is inferred.'
          : 'Stored webhook event history only; no live Stripe request is made from this view.'),
      },
      coverage: {
        amount: 'Use paymentAmountCents only when present. Legacy orders.amount units vary by order type and are not converted.',
        settlement: 'Ledger rows are shown as persisted evidence. This view does not calculate GMV, recognised revenue, seller liability, processor fees, or profit.',
        refunds: 'Order status is not provider refund confirmation. Unallocated external refunds remain in Settlement Control and are not included in totals here.',
        disputes: 'Application disputes and stored Stripe webhook dispute events are separate evidence sources.',
        actions: 'Read-only detail; no payment, refund, payout, dispute, or order mutations are available here.',
      },
      warnings,
    }, { headers: NO_STORE })
  } catch (error) {
    console.error('[admin/transactions/[id]] unexpected failure:', error)
    return NextResponse.json({ error: 'Transaction details could not be loaded' }, { status: 500, headers: NO_STORE })
  }
}
