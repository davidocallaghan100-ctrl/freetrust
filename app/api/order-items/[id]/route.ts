export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { insertNotification } from '@/lib/notifications/insert'
import { hasRecordedBasketPayout } from '@/lib/orders/basket'
import { computeReviewDeadline, releaseHeldOrder, writeSettlementAudit } from '@/lib/settlement/held-payout'
import Stripe from 'stripe'

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

type ItemStatus = 'pending' | 'paid' | 'processing' | 'shipped' | 'delivered' | 'completed' | 'disputed'

function validateTrackingUrl(value: unknown): string | null | undefined {
  if (value == null || value === '') return null
  if (typeof value !== 'string' || value.length > 500) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

export async function PATCH(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await request.json().catch(() => null) as {
    action?: string
    delivery_status?: ItemStatus
    tracking_carrier?: string | null
    tracking_number?: string | null
    tracking_url?: string | null
    delivery_notes?: string | null
    dispute_reason?: string
  } | null
  if (!body?.action) return NextResponse.json({ error: 'Missing action' }, { status: 400 })

  try {
    const { id } = params
    const admin = createAdminClient()
    const { data: item, error: itemError } = await admin
      .from('order_items')
      .select('*')
      .eq('id', id)
      .maybeSingle()

    if (itemError || !item) return NextResponse.json({ error: 'Order item not found' }, { status: 404 })

    const { data: order, error: orderError } = await admin
      .from('orders')
      .select('id, buyer_id, type, status, fulfilment_type, title, payment_gateway')
      .eq('id', item.order_id)
      .maybeSingle()

    if (orderError || !order || order.type !== 'product_basket') {
      return NextResponse.json({ error: 'Product basket order not found' }, { status: 404 })
    }

    if (body.action === 'confirm_received') {
      if (user.id !== item.buyer_id || user.id !== order.buyer_id) {
        return NextResponse.json({ error: 'Only the buyer can confirm receipt' }, { status: 403 })
      }
      if (item.delivery_status === 'completed' && item.completed_at) {
        return NextResponse.json({
          item: { id: item.id, delivery_status: item.delivery_status, completed_at: item.completed_at },
          already_confirmed: true,
        })
      }
      if (item.delivery_status !== 'delivered') {
        return NextResponse.json({ error: 'The seller must mark this item delivered before you can confirm receipt' }, { status: 409 })
      }
      if (!['paid', 'paid_held', 'release_pending'].includes(order.status) || !hasRecordedBasketPayout(order.payment_gateway, item)) {
        return NextResponse.json({ error: 'Seller payout is not confirmed yet; this order needs payment reconciliation' }, { status: 409 })
      }

      if (order.status === 'disputed' || order.status === 'chargeback_open') return NextResponse.json({ error: 'This order has an open dispute and cannot be accepted yet' }, { status: 409 })
      if (order.fulfilment_type && ['paid_held', 'release_pending'].includes(order.status)) {
        if (!stripe) return NextResponse.json({ error: 'Delayed payouts are not configured for this order.' }, { status: 503 })
        try {
          await releaseHeldOrder({
            stripe, db: admin, orderId: order.id, orderLineId: item.id, actor: 'buyer', reason: 'Buyer confirmed basket item receipt',
          })
        } catch (error) {
          console.error('[order-items] delayed payout release failed', error)
          return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not initiate seller payout' }, { status: 502 })
        }
      }

      const now = new Date().toISOString()
      const { data: updated, error: updateError } = await admin
        .from('order_items')
        .update({ delivery_status: 'completed', completed_at: now, updated_at: now })
        .eq('id', id)
        .eq('buyer_id', user.id)
        .eq('delivery_status', 'delivered')
        .select('id, delivery_status, completed_at')
        .maybeSingle()
      if (updateError) return NextResponse.json({ error: 'Could not confirm receipt' }, { status: 500 })
      if (!updated) {
        const { data: currentItem, error: currentItemError } = await admin.from('order_items')
          .select('id, delivery_status, completed_at')
          .eq('id', id).eq('buyer_id', user.id).maybeSingle()
        if (currentItemError) return NextResponse.json({ error: 'Could not verify the receipt status' }, { status: 500 })
        if (currentItem?.delivery_status === 'completed' && currentItem.completed_at) {
          return NextResponse.json({ item: currentItem, already_confirmed: true })
        }
        return NextResponse.json({ error: 'The item status changed; refresh and try again' }, { status: 409 })
      }

      void insertNotification({
        userId: item.seller_id,
        type: 'order',
        title: 'Product received',
        body: `The buyer confirmed receipt of "${item.title}". This confirms fulfillment; it does not change the already-submitted payout.`,
        link: `/orders/${order.id}`,
      }).catch(error => console.error('[order-items] seller receipt notification failed', error))

      return NextResponse.json({ item: updated })
    }

    if (body.action === 'extend_review') {
      if (user.id !== item.buyer_id || user.id !== order.buyer_id) return NextResponse.json({ error: 'Only the buyer can extend the review period' }, { status: 403 })
      if (!order.fulfilment_type || ['disputed', 'chargeback_open'].includes(order.status) || item.delivery_status !== 'delivered' || !item.review_deadline_at) {
        return NextResponse.json({ error: 'Review extension is available only for delivered items awaiting buyer review' }, { status: 409 })
      }
      if (item.review_extended) return NextResponse.json({ error: 'The one-time review extension has already been used' }, { status: 409 })
      const deadline = new Date(new Date(item.review_deadline_at).getTime() + 3 * 24 * 60 * 60 * 1000)
      const { data: updated, error: extensionError } = await admin.from('order_items').update({
        review_deadline_at: deadline.toISOString(), review_extended: true, updated_at: new Date().toISOString(),
      }).eq('id', id).eq('buyer_id', user.id).eq('delivery_status', 'delivered').eq('review_extended', false)
        .select('id, review_deadline_at, review_extended').maybeSingle()
      if (extensionError) return NextResponse.json({ error: 'Could not extend the review period' }, { status: 500 })
      if (!updated) return NextResponse.json({ error: 'Review state changed; refresh and retry' }, { status: 409 })
      return NextResponse.json({ item: updated })
    }

    if (body.action === 'report_problem') {
      if (user.id !== item.buyer_id || user.id !== order.buyer_id) return NextResponse.json({ error: 'Only the buyer can report a problem' }, { status: 403 })
      const heldBasket = order.type === 'product_basket' && Boolean(order.fulfilment_type)
      const orderCanBeDisputed = heldBasket
        ? ['paid_held', 'release_pending'].includes(order.status)
        : order.fulfilment_type ? order.status === 'paid_held' : order.status === 'paid'
      if (!orderCanBeDisputed || item.delivery_status !== 'delivered') {
        return NextResponse.json({ error: 'A problem can be reported after this item is marked delivered' }, { status: 409 })
      }
      if (heldBasket && (!item.review_deadline_at || new Date(item.review_deadline_at).getTime() <= Date.now())) {
        return NextResponse.json({ error: 'The review period for this basket item has ended' }, { status: 409 })
      }
      const reason = typeof body.dispute_reason === 'string' ? body.dispute_reason.trim() : ''
      if (!reason || reason.length > 2000) return NextResponse.json({ error: 'Describe the problem in 1–2000 characters' }, { status: 400 })

      // Held baskets keep disputes on the affected line; the RPC locks the
      // parent, item, and settlement row in that order without freezing
      // unrelated seller lines in the basket.
      if (heldBasket) {
        const { data: disputeId, error: disputeError } = await admin.rpc('raise_held_basket_item_dispute', {
          p_order_item_id: item.id,
          p_buyer_id: user.id,
          p_reason: reason,
        })
        if (disputeError || !disputeId) {
          return NextResponse.json({ error: disputeError?.message ?? 'Could not create the item dispute' }, { status: 409 })
        }
        return NextResponse.json({
          dispute_id: disputeId,
          order_item_id: item.id,
          status: 'item_disputed',
          order_status: order.status,
        })
      }

      const { data: existing, error: existingError } = await admin.from('disputes').select('id').eq('order_id', order.id).eq('raised_by', user.id).maybeSingle()
      if (existingError) return NextResponse.json({ error: 'Could not check for an existing dispute' }, { status: 500 })
      if (existing) return NextResponse.json({ error: 'A dispute already exists for this order' }, { status: 409 })
      const { data: dispute, error: disputeError } = await admin.from('disputes').insert({
        order_id: order.id, raised_by: user.id, against_user: item.seller_id,
        reason: reason.slice(0, 240), details: `Item ${item.id}: ${reason}`, evidence_urls: [], status: 'open',
      }).select('id').single()
      if (disputeError || !dispute) return NextResponse.json({ error: 'Could not create the dispute' }, { status: 500 })
      const { data: updatedOrder, error: orderUpdateError } = await admin.from('orders').update({
        status: 'disputed',
        dispute_reason: reason, updated_at: new Date().toISOString(),
      }).eq('id', order.id).eq('status', order.status).select('id').maybeSingle()
      if (orderUpdateError || !updatedOrder) {
        await admin.from('disputes').delete().eq('id', dispute.id)
        return NextResponse.json({ error: orderUpdateError?.message ?? 'Order state changed; refresh and retry' }, { status: orderUpdateError ? 500 : 409 })
      }
      if (order.fulfilment_type) await writeSettlementAudit(admin, {
        who: user.id, what: 'buyer_reported_basket_problem', orderId: order.id,
        beforeState: order.status, afterState: 'disputed', metadata: { dispute_id: dispute.id, item_id: item.id, reason },
      })
      return NextResponse.json({ dispute_id: dispute.id, status: 'disputed' })
    }

    if (body.action !== 'update_fulfillment') {
      return NextResponse.json({ error: 'Unsupported order item action' }, { status: 400 })
    }
    if (user.id !== item.seller_id) return NextResponse.json({ error: 'Only the item seller can update fulfillment' }, { status: 403 })
    if (!['paid', 'paid_held', 'release_pending'].includes(order.status) || !hasRecordedBasketPayout(order.payment_gateway, item)) {
      return NextResponse.json({ error: 'Seller payout is not confirmed yet; fulfillment is locked pending reconciliation' }, { status: 409 })
    }

    const requestedStatus = body.delivery_status
    if (!requestedStatus || !['processing', 'shipped', 'delivered'].includes(requestedStatus)) {
      return NextResponse.json({ error: 'Choose processing, shipped, or delivered' }, { status: 400 })
    }
    const nextStatus = requestedStatus as 'processing' | 'shipped' | 'delivered'
    const currentStatus = (item.delivery_status ?? (order.status === 'paid' ? 'paid' : 'pending')) as ItemStatus
    const allowedFrom: Record<'processing' | 'shipped' | 'delivered', ItemStatus[]> = {
      processing: ['pending', 'paid', 'processing'],
      shipped: ['pending', 'paid', 'processing', 'shipped'],
      delivered: ['pending', 'paid', 'processing', 'shipped'],
    }
    if (!allowedFrom[nextStatus].includes(currentStatus)) {
      return NextResponse.json({ error: `Cannot change fulfillment from ${currentStatus} to ${nextStatus}` }, { status: 409 })
    }

    const trackingUrl = body.tracking_url === undefined ? undefined : validateTrackingUrl(body.tracking_url)
    if (trackingUrl === undefined && body.tracking_url !== undefined) return NextResponse.json({ error: 'Tracking URL must be a valid http(s) URL' }, { status: 400 })
    if (body.tracking_carrier != null && (typeof body.tracking_carrier !== 'string' || body.tracking_carrier.trim().length > 80)) {
      return NextResponse.json({ error: 'Carrier name is too long' }, { status: 400 })
    }
    if (body.tracking_number != null && (typeof body.tracking_number !== 'string' || body.tracking_number.trim().length > 120)) {
      return NextResponse.json({ error: 'Tracking number is too long' }, { status: 400 })
    }
    if (body.delivery_notes != null && (typeof body.delivery_notes !== 'string' || body.delivery_notes.trim().length > 1000)) {
      return NextResponse.json({ error: 'Delivery notes must be 1000 characters or fewer' }, { status: 400 })
    }

    const now = new Date().toISOString()
    const updates: Record<string, string | null | boolean> = {
      delivery_status: nextStatus,
      updated_at: now,
    }
    if (body.tracking_carrier !== undefined) updates.tracking_carrier = body.tracking_carrier?.trim() || null
    if (body.tracking_number !== undefined) updates.tracking_number = body.tracking_number?.trim() || null
    if (body.tracking_url !== undefined) updates.tracking_url = trackingUrl ?? null
    if (body.delivery_notes !== undefined) updates.delivery_notes = body.delivery_notes?.trim() || null
    if (nextStatus === 'shipped' && !item.shipped_at) updates.shipped_at = now
    if (nextStatus === 'delivered' && !item.delivered_at) {
      updates.delivered_at = now
      if (order.fulfilment_type) {
        updates.review_deadline_at = computeReviewDeadline(new Date(now), 'shipped').toISOString()
        updates.review_extended = false
      }
    }

    let updateQuery = admin.from('order_items').update(updates).eq('id', id).eq('seller_id', user.id)
    if (item.delivery_status == null) updateQuery = updateQuery.is('delivery_status', null)
    else updateQuery = updateQuery.eq('delivery_status', item.delivery_status)
    const { data: updated, error: updateError } = await updateQuery
      .select('id, delivery_status, tracking_carrier, tracking_number, tracking_url, delivery_notes, shipped_at, delivered_at')
      .maybeSingle()

    if (updateError) return NextResponse.json({ error: 'Could not save fulfillment update' }, { status: 500 })
    if (!updated) return NextResponse.json({ error: 'The item status changed; refresh and try again' }, { status: 409 })

    void insertNotification({
      userId: item.buyer_id,
      type: 'order',
      title: nextStatus === 'delivered' ? 'Product delivered' : 'Product fulfillment updated',
      body: nextStatus === 'shipped'
        ? `"${item.title}" has shipped${body.tracking_carrier ? ` with ${body.tracking_carrier}` : ''}.`
        : nextStatus === 'delivered'
          ? `"${item.title}" has been marked delivered. Confirm receipt when it arrives.`
          : `The seller updated fulfillment for "${item.title}".`,
      link: `/orders/${order.id}`,
    }).catch(error => console.error('[order-items] buyer fulfillment notification failed', error))

    return NextResponse.json({ item: updated })
  } catch (error) {
    console.error('[order-items] fulfillment update failed', error)
    return NextResponse.json({ error: 'Could not update fulfillment' }, { status: 500 })
  }
}
