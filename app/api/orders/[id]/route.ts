export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/email/send'
import { insertNotification } from '@/lib/notifications/insert'
import { TRUST_REWARDS, TRUST_LEDGER_TYPES } from '@/lib/trust/rewards'
import { logActivity } from '@/lib/activity/logActivity'
import { awardDeliveryTrust } from '@/lib/trust/deliveryRewards'
import { capturePayPalAuthorization, sendPayPalPayout, voidPayPalAuthorization } from '@/lib/paypal'
import { serializeBasketItem, serializeBasketOrderForViewer } from '@/lib/orders/basket'
import { orderAmountCents, sellerEarningsCents } from '@/lib/orders/amounts'
import { serializeOrderDetail } from '@/lib/orders/serialization'
import { computeReviewDeadline, isHeldPayoutProcessingIdentityAvailable, releaseHeldOrder, writeSettlementAudit } from '@/lib/settlement/held-payout'

// Stripe client — optional at module load so the route can still
// return clean errors (not crash) on environments without a key.
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try {
    const { id } = params
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const admin = createAdminClient()
    const { data: order, error } = await admin
      .from('orders')
      .select('*')
      .eq('id', id)
      .maybeSingle()

    if (error || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    }

    const isBuyer = order.buyer_id === user.id
    let visibleOrder = order
    let visibleItems: Array<Record<string, unknown>> = []
    let sellerBasketView = false

    if (order.type === 'product_basket') {
      const { data: items, error: itemsError } = await admin
        .from('order_items')
        .select('*')
        .eq('order_id', id)
        .order('created_at', { ascending: true })
      if (itemsError) return NextResponse.json({ error: 'Could not fetch basket items' }, { status: 500 })

      const allItems = (items ?? []) as Array<Record<string, unknown>>
      visibleItems = isBuyer ? allItems : allItems.filter(item => item.seller_id === user.id)
      if (!isBuyer && visibleItems.length === 0) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      sellerBasketView = !isBuyer

      const profileIds = Array.from(new Set([
        order.buyer_id,
        ...(sellerBasketView ? [user.id] : visibleItems.map(item => item.seller_id)),
      ].filter((profileId): profileId is string => typeof profileId === 'string')))
      const listingIds = Array.from(new Set(visibleItems.map(item => item.listing_id).filter((listingId): listingId is string => typeof listingId === 'string')))
      const [{ data: profiles }, { data: listings }] = await Promise.all([
        profileIds.length ? admin.from('profiles').select('id, full_name, avatar_url').in('id', profileIds) : Promise.resolve({ data: [] }),
        listingIds.length ? admin.from('listings').select('id, product_type').in('id', listingIds) : Promise.resolve({ data: [] }),
      ])
      const profileById = new Map((profiles ?? []).map(profile => [profile.id, profile]))
      const listingById = new Map((listings ?? []).map(listing => [listing.id, listing]))
      visibleItems = visibleItems.map(item => ({
        ...serializeBasketItem(order.payment_gateway, item),
        buyer_profile: profileById.get(item.buyer_id) ?? null,
        seller_profile: profileById.get(item.seller_id) ?? null,
        listing: listingById.get(item.listing_id) ?? null,
      }))

      const itemSubtotal = visibleItems.reduce((sum, item) => sum + Number(item.subtotal_cents ?? 0), 0)
      const buyerFee = visibleItems.reduce((sum, item) => sum + Number(item.buyer_fee_cents ?? 0), 0)
      const sellerFee = visibleItems.reduce((sum, item) => sum + Number(item.seller_fee_cents ?? 0), 0)
      const sellerPayout = visibleItems.reduce((sum, item) => sum + Number(item.seller_payout_cents ?? 0), 0)
      const title = visibleItems.length === 1 ? String(visibleItems[0].title ?? 'Product') : `Your items in a shared basket (${visibleItems.length})`
      visibleOrder = sellerBasketView
        ? { ...serializeBasketOrderForViewer(order, user.id, visibleItems), title, item_title: title, item_type: 'basket', is_seller_basket_view: true }
        : { ...serializeBasketOrderForViewer(order, user.id, visibleItems), item_title: order.title ?? 'Product basket', item_type: 'basket' }

      const buyerProfile = profileById.get(order.buyer_id)
      const sellerProfile = sellerBasketView ? profileById.get(user.id) : null
      return NextResponse.json({
        order: {
          ...visibleOrder,
          delivered_at: order.delivered_at ?? null,
          review_deadline_at: order.review_deadline_at ?? null,
          review_extended: order.review_extended ?? false,
          released_at: order.released_at ?? null,
          items: visibleItems,
          amount_pence: sellerBasketView ? itemSubtotal + buyerFee : Number(order.payment_amount_cents ?? order.amount ?? 0),
          item_subtotal_pence: itemSubtotal,
          buyer_fee_pence: buyerFee,
          seller_fee_pence: sellerFee,
          platform_fee_pence: buyerFee + sellerFee,
          seller_payout_pence: sellerPayout,
          buyer_name: buyerProfile?.full_name ?? 'Unknown',
          seller_name: sellerProfile?.full_name ?? 'Multiple sellers',
          buyer_avatar: buyerProfile?.avatar_url,
          seller_avatar: sellerProfile?.avatar_url,
        },
      })
    }

    // Only allow buyer or seller to view ordinary single-seller orders.
    if (!isBuyer && order.seller_id !== user.id) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

    // Fetch buyer and seller profiles
    const [{ data: buyerProfile }, { data: sellerProfile }] = await Promise.all([
      admin.from('profiles').select('full_name, avatar_url').eq('id', order.buyer_id).single(),
      admin.from('profiles').select('full_name, avatar_url').eq('id', order.seller_id).single(),
    ])

    const amountCents = orderAmountCents(order)
    const buyerFeeCents = Number(order.buyer_fee_cents ?? 0)
    const sellerEarnings = sellerEarningsCents(order as unknown as Record<string, unknown>)
    const sellerFeeAmount = sellerEarnings?.sellerFeeCents ?? null
    const legacyPlatformFeeCents = Number((order as Record<string, unknown>).platform_fee_cents ?? 0)
    const platformFeeCents = sellerFeeAmount === null
      ? legacyPlatformFeeCents
      : sellerFeeAmount + buyerFeeCents
    const sellerPayoutAmount = sellerEarnings?.sellerPayoutCents ?? null
    const itemType = String(order.type ?? 'product')

    return NextResponse.json({
      order: {
        ...serializeOrderDetail(order),
        delivered_at: order.delivered_at ?? null,
        review_deadline_at: order.review_deadline_at ?? null,
        review_extended: order.review_extended ?? false,
        released_at: order.released_at ?? null,
        item_type: itemType,
        item_title: order.title ?? 'Marketplace order',
        amount_pence: amountCents,
        platform_fee_pence: platformFeeCents,
        seller_payout_pence: sellerPayoutAmount,
        item_subtotal_pence: sellerEarnings?.grossCents ?? Number(order.item_subtotal_cents ?? amountCents ?? 0),
        buyer_fee_pence: buyerFeeCents,
        seller_fee_pence: sellerFeeAmount,
        buyer_name:   buyerProfile?.full_name  || 'Unknown',
        seller_name:  sellerProfile?.full_name || 'Unknown',
        buyer_avatar: buyerProfile?.avatar_url,
        seller_avatar: sellerProfile?.avatar_url,
      }
    })
  } catch (err) {
    console.error('[Order GET] Unexpected error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// ─────────────────────────────────────────────────────────────────────
// PATCH /api/orders/[id]
//
// Actions:
//   mark_delivered (seller)    — flip to 'delivered', notify buyer
//   release_payment (buyer)    — TRUE ESCROW RELEASE:
//                                  1. stripe.paymentIntents.capture()
//                                  2. stripe.transfers.create() to seller
//                                  3. Update order status + transfer_id
//                                  4. Issue ₮COMPLETE_ORDER trust reward
//                                  5. Notify + email both parties
//                                  6. Handle referral reward
//   cancel_order (buyer)       — stripe.paymentIntents.cancel() (no charge)
//   raise_dispute (buyer)      — mark disputed, PaymentIntent stays held
//                                for admin review
// ─────────────────────────────────────────────────────────────────────
export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try {
    const { id } = params
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    // Use admin client for reads so we can fetch the seller's stripe
    // account id (profiles RLS may hide it from buyer queries).
    const admin = createAdminClient()

    const { data: order, error: fetchError } = await admin
      .from('orders')
      .select('*')
      .eq('id', id)
      .maybeSingle()

    if (fetchError || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    }

    const body = await req.json().catch(() => ({})) as {
      action?:         string
      delivery_notes?: string
      dispute_reason?: string
    }
    const { action, delivery_notes, dispute_reason } = body

    const heldOrder = Boolean(order.fulfilment_type)
      || ['awaiting_payment', 'paid_held', 'release_pending', 'released', 'refund_pending', 'chargeback_open', 'payout_failed', 'payment_failed'].includes(order.status)

    // Product-basket payment and seller payout are handled per item during
    // checkout, regardless of processor. Never run parent escrow actions on
    // an already-settled basket or mark its multi-seller parent disputed.
    if (
      order.type === 'product_basket' &&
      ['release_payment', 'cancel_order', 'raise_dispute'].includes(action ?? '')
    ) {
      return NextResponse.json(
        { error: 'Product-basket payments are settled per item and cannot use parent escrow actions. Contact support if you need help with an item.' },
        { status: 409 },
      )
    }

    // ── Seller: mark_delivered ─────────────────────────────────────────
    if (user.id === order.seller_id && action === 'mark_delivered') {
      // Allow delivering from 'paid' OR 'in_progress' so both the
      // legacy (pre-escrow) and new flows work.
      if (heldOrder ? order.status !== 'paid_held' : order.status !== 'paid' && order.status !== 'in_progress') {
        return NextResponse.json({ error: 'Can only mark paid/in-progress orders as delivered' }, { status: 400 })
      }

      const deliveredAt = new Date()
      const fulfilmentType = order.fulfilment_type ?? (order.type === 'service' ? 'service' : 'shipped')
      const reviewDeadline = heldOrder ? computeReviewDeadline(deliveredAt, fulfilmentType) : null
      const updatePayload: Record<string, unknown> = {
        status: 'delivered',
        delivery_notes: delivery_notes || null,
        updated_at: deliveredAt.toISOString(),
      }
      if (heldOrder) Object.assign(updatePayload, {
        delivered_at: deliveredAt.toISOString(),
        review_deadline_at: reviewDeadline?.toISOString(),
        fulfilment_type: fulfilmentType,
      })
      const { data: deliveredOrder, error: updateError } = await admin
        .from('orders')
        .update(updatePayload)
        .eq('id', id)
        .eq('status', order.status)
        .select('id')
        .maybeSingle()

      if (updateError) {
        return NextResponse.json({ error: 'Failed to update order' }, { status: 500 })
      }
      if (!deliveredOrder) {
        return NextResponse.json({ error: 'Order state changed before delivery was recorded; refresh and retry' }, { status: 409 })
      }
      if (heldOrder) {
        await writeSettlementAudit(admin, {
          who: user.id, what: 'seller_marked_order_delivered', orderId: id,
          beforeState: order.status, afterState: 'delivered',
          metadata: { fulfilment_type: fulfilmentType, delivered_at: deliveredAt.toISOString() },
        })
      }

      // Append to status_history timeline (non-blocking)
      void admin.rpc('append_order_status_history', {
        p_order_id: id,
        p_status:   'delivered',
        p_actor_id: user.id,
      })

      // ── Delivery-weighted TrustCoin reward ───────────────────────────
      // On-time = delivered before or on the expected delivery date.
      // If no deadline was set (order pre-dates delivery_days feature),
      // we give the base reward rather than the on-time bonus.
      const deliveryRecordedAt = new Date()
      const expectedAt     = order.expected_delivery_at ? new Date(order.expected_delivery_at as string) : null
      const isOnTime       = expectedAt !== null && deliveryRecordedAt <= expectedAt
      const deliveryEvent  = isOnTime ? 'delivered_on_time' : 'delivered_late'

      void awardDeliveryTrust(user.id, deliveryEvent, id)

      // Log to activity feed (non-blocking)
      void logActivity({
        orderId:    id,
        actorId:    user.id,
        actorRole:  'seller',
        eventType:  'delivery_completed',
        title:      isOnTime
          ? `⚡ +${150}₮ On-time delivery bonus earned!`
          : `📦 +${50}₮ Delivery reward earned`,
        body:       isOnTime
          ? (delivery_notes || 'Delivered within promised timeframe.')
          : (delivery_notes || 'Delivered outside promised timeframe.'),
      })

      // Fire-and-forget — don't block the 'delivered' response on notification
      void insertNotification({
        userId: order.buyer_id,
        type:   'order',
        title:  'Order delivered!',
        body:   heldOrder ? `"${order.title}" has been marked delivered. Review it by ${reviewDeadline?.toISOString() ?? 'the review deadline'}; confirming delivery initiates the seller’s bank payout.` : `"${order.title}" has been marked as delivered. Please review and release payment.`,
        link:   `/orders/${id}`,
      }).catch(e => console.error('[orders/mark_delivered] notification failed:', e))

      return NextResponse.json({ success: true, status: 'delivered' })
    }

    // ── Buyer: release_payment (TRUE ESCROW RELEASE) ───────────────────
    if (user.id === order.buyer_id && action === 'release_payment') {
      if (heldOrder) {
        if (order.status !== 'delivered') return NextResponse.json({ error: 'Accept delivery only after the seller marks the order delivered' }, { status: 409 })
        if (!stripe || !isHeldPayoutProcessingIdentityAvailable({
          sellerId: order.seller_id,
          amountCents: orderAmountCents({ type: order.type, amount: order.amount, payment_amount_cents: order.payment_amount_cents }) ?? undefined,
        })) return NextResponse.json({ error: 'Delayed payout processing is unavailable for this Stripe environment or persisted order.' }, { status: 503 })
        try {
          const result = await releaseHeldOrder({ stripe, db: admin, orderId: id, actor: 'buyer', reason: 'Buyer accepted delivery' })
          return NextResponse.json({ success: true, status: result.status, payout_ids: result.payoutIds })
        } catch (error) {
          console.error(`[orders/${id}] held payout release failed:`, error)
          return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not initiate the seller payout' }, { status: 502 })
        }
      }
      // Must be in 'delivered' (seller submitted the work) OR 'paid'
      // (buyer wants to release early — some product flows do this).
      if (order.status !== 'delivered' && order.status !== 'paid') {
        return NextResponse.json({ error: 'Can only release payment for paid or delivered orders' }, { status: 400 })
      }
      if (order.status === 'completed') {
        return NextResponse.json({ error: 'Order is already completed' }, { status: 400 })
      }

      // ── PayPal escrow release ─────────────────────────────────────────
      // PayPal authorizations are captured only after the buyer confirms
      // delivery. The capture is followed by a PayPal Payouts transfer to
      // the seller's explicitly configured PayPal email.
      if (order.payment_gateway === 'paypal') {
        const authorizationId = (order.paypal_authorization_id as string | null) ?? null
        if (!authorizationId) {
          return NextResponse.json({ error: 'Order has no associated PayPal authorization' }, { status: 400 })
        }

        const { data: sellerProfile } = await admin
          .from('profiles')
          .select('paypal_email, full_name')
          .eq('id', order.seller_id)
          .maybeSingle()
        const sellerPayPalEmail = typeof sellerProfile?.paypal_email === 'string'
          ? sellerProfile.paypal_email.trim().toLowerCase()
          : ''
        if (!sellerPayPalEmail) {
          return NextResponse.json(
            { error: 'Seller has not configured a PayPal payout email', code: 'seller_no_paypal_email' },
            { status: 409 },
          )
        }

        let captureId = (order.paypal_capture_id as string | null) ?? null
        let capturedAmount = Number(order.payment_amount_cents ?? order.amount ?? 0)
        if (!captureId) {
          try {
            const captured = await capturePayPalAuthorization(authorizationId)
            if (captured.status && captured.status !== 'COMPLETED') {
              return NextResponse.json(
                { error: `PayPal capture returned status=${captured.status}`, code: 'capture_not_completed' },
                { status: 502 },
              )
            }
            captureId = captured.id
            if (captured.amount?.value) capturedAmount = Math.round(Number(captured.amount.value) * 100)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            console.error(`[orders/${id}] PayPal authorization capture failed:`, msg)
            return NextResponse.json({ error: `Could not capture PayPal payment: ${msg}`, code: 'capture_failed' }, { status: 502 })
          }
        }

        const expectedAmount = Number(order.payment_amount_cents ?? order.amount ?? 0)
        if (!Number.isFinite(capturedAmount) || capturedAmount !== expectedAmount) {
          console.error(`[orders/${id}] PayPal capture amount mismatch`, { capturedAmount, expectedAmount })
          return NextResponse.json(
            { error: 'PayPal capture amount did not match the FreeTrust order', code: 'capture_amount_mismatch' },
            { status: 502 },
          )
        }

        // Persist the capture before sending money to the seller. If the
        // request is interrupted after capture, a retry can resume without
        // attempting a second capture.
        const { error: captureStateError } = await admin
          .from('orders')
          .update({
            paypal_capture_id: captureId,
            paypal_payout_status: 'PROCESSING',
            updated_at: new Date().toISOString(),
          })
          .eq('id', id)
          .in('status', ['paid', 'delivered'])
        if (captureStateError) {
          console.error(`[orders/${id}] PayPal capture state persistence failed:`, captureStateError)
          return NextResponse.json(
            { error: 'PayPal payment was captured but its FreeTrust state could not be saved', code: 'capture_state_persistence_failed' },
            { status: 500 },
          )
        }

        const sellerEarnings = sellerEarningsCents(order as unknown as Record<string, unknown>)
        const payoutBasisCents = sellerEarnings?.grossCents ?? 0
        const feeCents = sellerEarnings?.sellerFeeCents ?? -1
        const payoutCents = sellerEarnings?.sellerPayoutCents ?? 0
        if (!sellerEarnings || !Number.isSafeInteger(payoutBasisCents) || payoutBasisCents <= 0
          || feeCents < 0 || payoutCents <= 0 || feeCents + payoutCents !== payoutBasisCents) {
          return NextResponse.json({ error: 'The saved seller-fee snapshot is invalid; payout is paused for reconciliation.' }, { status: 409 })
        }
        let payoutBatchId = (order.paypal_payout_batch_id as string | null) ?? null
        let payoutStatus = (order.paypal_payout_status as string | null) ?? null

        if (!payoutBatchId) {
          try {
            const payout = await sendPayPalPayout({
              orderId: id,
              recipientEmail: sellerPayPalEmail,
              amountCents: payoutCents,
              note: `FreeTrust payout for ${order.title}`,
            })
            payoutBatchId = payout.batch_header?.payout_batch_id ?? null
            payoutStatus = payout.batch_header?.batch_status ?? null
            if (!payoutBatchId) throw new Error('PayPal did not return a payout batch id')
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            console.error(`[orders/${id}] PayPal payout failed after capture:`, msg)
            await admin
              .from('orders')
              .update({ paypal_capture_id: captureId, paypal_payout_status: 'FAILED', updated_at: new Date().toISOString() })
              .eq('id', id)
            return NextResponse.json(
              {
                error: `PayPal payment captured but seller payout failed: ${msg}. Funds are safe in PayPal and require reconciliation.`,
                code: 'payout_failed_after_capture',
                paypal_capture_id: captureId,
              },
              { status: 502 },
            )
          }
        }

        const { error: payoutStateError } = await admin
          .from('orders')
          .update({
            paypal_capture_id: captureId,
            paypal_payout_batch_id: payoutBatchId,
            paypal_payout_status: payoutStatus ?? 'SUBMITTED',
            updated_at: new Date().toISOString(),
          })
          .eq('id', id)
        if (payoutStateError) {
          console.error(`[orders/${id}] PayPal payout state persistence failed:`, payoutStateError)
          return NextResponse.json(
            { error: 'PayPal seller payout was submitted but its FreeTrust state could not be saved', code: 'payout_state_persistence_failed' },
            { status: 500 },
          )
        }

        const nowIso = new Date().toISOString()
        const { error: confirmDiscountError } = await admin.rpc('confirm_service_discount', { p_order_id: id })
        if (confirmDiscountError) {
          console.error(`[orders/${id}] PayPal TrustCoin discount confirmation failed:`, confirmDiscountError)
          return NextResponse.json(
            { error: 'PayPal payment and seller payout succeeded, but the TrustCoin discount is still pending confirmation', code: 'trust_discount_confirmation_failed' },
            { status: 502 },
          )
        }

        const { error: updateError } = await admin
          .from('orders')
          .update({
            status: 'completed',
            escrow_released_at: nowIso,
            paypal_capture_id: captureId,
            paypal_payout_batch_id: payoutBatchId,
            paypal_payout_status: payoutStatus,
            updated_at: nowIso,
          })
          .eq('id', id)
        if (updateError) console.error(`[orders/${id}] PayPal completion update failed:`, updateError)

        void admin.rpc('append_order_status_history', {
          p_order_id: id,
          p_status: 'completed',
          p_actor_id: user.id,
        })

        try {
          await admin.rpc('issue_trust', {
            p_user_id: order.seller_id,
            p_amount: TRUST_REWARDS.COMPLETE_ORDER,
            p_type: TRUST_LEDGER_TYPES.COMPLETE_ORDER,
            p_ref: id,
            p_desc: `₮${TRUST_REWARDS.COMPLETE_ORDER} reward for completing sale: ${order.title}`,
          })
        } catch (err) {
          console.error('[orders/release_payment] PayPal seller trust award failed:', err)
        }
        void awardDeliveryTrust(user.id, 'buyer_confirmed', id)
        void logActivity({
          orderId: id,
          actorId: user.id,
          actorRole: 'buyer',
          eventType: 'buyer_confirmed',
          title: '✅ +25₮ Confirmed receipt',
          body: 'PayPal payment released from escrow to seller.',
        })
        void insertNotification({
          userId: order.seller_id,
          type: 'order',
          title: `Payment released: ₮${payoutCents / 100}`,
          body: `"${order.title}" — ${(payoutCents / 100).toFixed(2)} EUR sent to your PayPal account.`,
          link: `/orders/${id}`,
        }).catch(err => console.error('[orders/release_payment] PayPal seller notification failed:', err))

        return NextResponse.json({
          success: true,
          status: 'completed',
          paypal_capture_id: captureId,
          paypal_payout_batch_id: payoutBatchId,
          captured_amount: capturedAmount,
          platform_fee: feeCents,
          seller_payout: payoutCents,
        })
      }

      if (!stripe) {
        return NextResponse.json({ error: 'Payments not configured on the server' }, { status: 503 })
      }

      // Resolve the PaymentIntent id — canonical column first, legacy
      // column as fallback so orders created before 20260416000003
      // still work.
      const piId: string | null =
        (order.stripe_payment_intent_id as string | null)
        || (order.stripe_payment_intent as string | null)
        || null

      if (!piId) {
        return NextResponse.json(
          { error: 'Order has no associated PaymentIntent — cannot capture funds' },
          { status: 400 },
        )
      }

      // Seller's Stripe Connect account — required destination for
      // the transfer. Fail loudly if missing so the buyer isn't
      // charged without a way to pay the seller.
      const { data: sellerProfile } = await admin
        .from('profiles')
        .select('stripe_account_id, stripe_onboarded, stripe_onboarding_complete, full_name')
        .eq('id', order.seller_id)
        .maybeSingle()

      const sellerStripeAccountId = (sellerProfile?.stripe_account_id as string | null) ?? null
      if (!sellerStripeAccountId) {
        return NextResponse.json(
          {
            error: 'Seller has no connected Stripe account — contact support',
            code:  'seller_no_stripe',
          },
          { status: 502 },
        )
      }

      // ── 1. Capture the PaymentIntent ─────────────────────────────────
      // Charges the buyer's card for the full amount. application_fee_amount
      // was set on creation so Stripe automatically retains the platform
      // fee on the FreeTrust balance.
      let captured: Stripe.PaymentIntent
      try {
        captured = await stripe.paymentIntents.capture(piId)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[orders/${id}] paymentIntents.capture(${piId}) failed:`, msg)
        return NextResponse.json(
          { error: `Could not capture payment: ${msg}`, code: 'capture_failed' },
          { status: 502 },
        )
      }

      if (captured.status !== 'succeeded') {
        console.error(`[orders/${id}] capture returned non-succeeded status:`, captured.status)
        return NextResponse.json(
          { error: `Payment capture returned status=${captured.status}`, code: 'capture_not_succeeded' },
          { status: 502 },
        )
      }

      // Checkout used manual capture, so keep the TrustCoin discount reserved
      // until the card is actually captured. This makes buyer cancellation
      // before escrow release return the TrustCoin correctly. Once capture
      // succeeds, the discount is consumed even if a later seller transfer
      // needs manual reconciliation.
      const { error: confirmDiscountError } = await admin.rpc('confirm_service_discount', {
        p_order_id: id,
      })
      if (confirmDiscountError) {
        console.error(`[orders/${id}] TrustCoin discount confirmation failed:`, confirmDiscountError)
        const { error: fallbackError } = await admin
          .from('orders')
          .update({ trust_discount_status: 'spent', updated_at: new Date().toISOString() })
          .eq('id', id)
          .eq('trust_discount_status', 'reserved')
        if (fallbackError) console.error(`[orders/${id}] TrustCoin discount state fallback failed:`, fallbackError)
      }

      // ── 2. Create the Transfer to the seller ─────────────────────────
      // The fee was already retained by application_fee_amount on
      // capture. We still need to send the net-of-fee payout from the
      // platform balance to the seller's connected account.
      const totalCents = Number(captured.amount ?? order.payment_amount_cents ?? order.amount ?? 0)
      const itemType = String(order.type ?? '').toLowerCase()
      const expectedCaptureAmountCents = orderAmountCents(order)
      const sellerEarnings = sellerEarningsCents(order as unknown as Record<string, unknown>)
      const payoutBasisCents = sellerEarnings?.grossCents ?? 0
      const feeCents = sellerEarnings?.sellerFeeCents ?? -1
      const payoutCents = sellerEarnings?.sellerPayoutCents ?? 0
      if (!sellerEarnings || expectedCaptureAmountCents === null
        || !Number.isSafeInteger(expectedCaptureAmountCents) || totalCents !== expectedCaptureAmountCents
        || !Number.isSafeInteger(payoutBasisCents) || payoutBasisCents <= 0
        || feeCents < 0 || payoutCents <= 0 || feeCents + payoutCents !== payoutBasisCents) {
        return NextResponse.json({ error: 'Captured amount or saved seller-fee snapshot is invalid; payout is paused for reconciliation.' }, { status: 409 })
      }

      let transfer: Stripe.Transfer | null = null
      try {
        transfer = await stripe.transfers.create({
          amount:         payoutCents,
          currency:       (captured.currency || 'eur'),
          destination:    sellerStripeAccountId,
          transfer_group: order.id,
          metadata: {
            orderId:     order.id,
            buyerId:     order.buyer_id,
            sellerId:    order.seller_id,
            itemType,
            feeCents:    String(feeCents),
            payoutCents: String(payoutCents),
          },
        })
      } catch (err) {
        // Capture succeeded but transfer failed — log loudly. The
        // funds are on the platform account and can be transferred
        // manually via the Stripe Dashboard. We DON'T mark the order
        // completed in this case so the buyer sees the state clearly.
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[orders/${id}] stripe.transfers.create failed after capture:`, msg)
        return NextResponse.json(
          {
            error: `Payment captured but seller transfer failed: ${msg}. ` +
                   'The funds are safe on the platform account — contact support to manually transfer.',
            code:           'transfer_failed_after_capture',
            paymentIntent:  piId,
            captureStatus:  captured.status,
          },
          { status: 502 },
        )
      }

      // ── 3. Update the order row ──────────────────────────────────────
      const nowIso = new Date().toISOString()
      const { error: updateError } = await admin
        .from('orders')
        .update({
          status:             'completed',
          escrow_released_at: nowIso,
          stripe_transfer_id: transfer.id,
          updated_at:         nowIso,
        })
        .eq('id', id)

      if (updateError) {
        console.error(`[orders/${id}] order update after transfer failed:`, updateError)
        // Money has moved — don't fail the response, just log so we
        // can reconcile manually.
      }

      // Append to status_history timeline (non-blocking)
      void admin.rpc('append_order_status_history', {
        p_order_id: id,
        p_status:   'completed',
        p_actor_id: user.id,
      })

      // ── 4. Trust reward to seller (₮COMPLETE_ORDER = 100) ────────────
      try {
        const { error: trustErr } = await admin.rpc('issue_trust', {
          p_user_id: order.seller_id,
          p_amount:  TRUST_REWARDS.COMPLETE_ORDER,
          p_type:    TRUST_LEDGER_TYPES.COMPLETE_ORDER,
          p_ref:     id,
          p_desc:    `₮${TRUST_REWARDS.COMPLETE_ORDER} reward for completing sale: ${order.title}`,
        })
        if (trustErr) console.error('[orders/release_payment] trust award failed:', trustErr)
      } catch (err) {
        console.error('[orders/release_payment] trust award threw:', err)
      }

      // ── 4b. Buyer-confirmed delivery reward (+25₮ to buyer) ───────────
      // Encourages buyers to confirm receipt promptly rather than leaving
      // escrow hanging — faster confirmation = seller paid sooner.
      void awardDeliveryTrust(user.id, 'buyer_confirmed', id)

      // Log buyer confirmation to activity feed
      void logActivity({
        orderId:   id,
        actorId:   user.id,
        actorRole: 'buyer',
        eventType: 'buyer_confirmed',
        title:     '✅ +25₮ Confirmed receipt',
        body:      'Payment released from escrow to seller.',
      })

      // ── 5. Notifications + emails for both parties ──────────────────
      void (async () => {
        try {
          const [sellerNotif, buyerNotif] = await Promise.all([
            insertNotification({
              userId: order.seller_id,
              type:   'order',
              title:  `Payment released: ₮${payoutCents / 100}`,
              body:   `"${order.title}" — ${(payoutCents / 100).toFixed(2)} ${captured.currency?.toUpperCase() ?? 'EUR'} sent to your Stripe account. You earned ₮${TRUST_REWARDS.COMPLETE_ORDER} trust.`,
              link:   `/orders/${id}`,
            }),
            insertNotification({
              userId: order.buyer_id,
              type:   'order',
              title:  'Order completed',
              body:   `You released payment for "${order.title}". Thanks for using FreeTrust.`,
              link:   `/orders/${id}`,
            }),
          ])
          void sellerNotif
          void buyerNotif
          await Promise.all([
            sendEmail({
              type:    'order_completed',
              userId:  order.seller_id,
              payload: { orderTitle: order.title as string, orderId: id },
            }).catch(e => console.error('[orders] seller email failed:', e)),
            sendEmail({
              type:    'order_completed',
              userId:  order.buyer_id,
              payload: { orderTitle: order.title as string, orderId: id },
            }).catch(e => console.error('[orders] buyer email failed:', e)),
          ])
        } catch (err) {
          console.error('[orders/release_payment] notify fan-out threw:', err)
        }
      })()

      // ── 6. Referral reward (existing logic, preserved) ──────────────
      try {
        const { data: pendingReferral } = await admin
          .from('referrals')
          .select('id, referrer_id, reward_amount, reward_credited')
          .eq('referred_id', order.buyer_id)
          .eq('status', 'pending')
          .maybeSingle()

        if (pendingReferral && !pendingReferral.reward_credited) {
          const { data: updated, error: updateErr } = await admin
            .from('referrals')
            .update({
              status:          'completed',
              reward_credited: true,
              completed_at:    nowIso,
            })
            .eq('id', pendingReferral.id)
            .eq('reward_credited', false)
            .select('id')

          if (!updateErr && updated && updated.length > 0) {
            await admin.rpc('issue_trust', {
              p_user_id: pendingReferral.referrer_id,
              p_amount:  pendingReferral.reward_amount ?? 50,
              p_type:    'referral_earned',
              p_ref:     id,
              p_desc:    `₮${pendingReferral.reward_amount ?? 50} earned — your referred member completed their first transaction!`,
            })
            await insertNotification({
              userId: pendingReferral.referrer_id,
              type:   'referral',
              title:  `🎉 Referral reward: ₮${pendingReferral.reward_amount ?? 50}!`,
              body:   'Your referred member just completed their first transaction. Thanks for growing FreeTrust!',
              link:   '/settings?tab=referral',
            })
            sendEmail({
              type:    'referral_reward',
              userId:  pendingReferral.referrer_id,
              payload: { amount: pendingReferral.reward_amount ?? 50 },
            }).catch(() => {})
          }
        }
      } catch (err) {
        console.error('[orders/release_payment] referral reward error:', err)
      }

      return NextResponse.json({
        success:           true,
        status:            'completed',
        stripe_transfer_id: transfer.id,
        captured_amount:   totalCents,
        platform_fee:      feeCents,
        seller_payout:     payoutCents,
      })
    }

    if (user.id === order.buyer_id && action === 'extend_review') {
      if (!heldOrder || order.status !== 'delivered' || !order.review_deadline_at) {
        return NextResponse.json({ error: 'Review extension is available only while a delayed-payout order is delivered and under review' }, { status: 409 })
      }
      if (order.review_extended) return NextResponse.json({ error: 'The one-time review extension has already been used' }, { status: 409 })
      const extendedDeadline = new Date(new Date(order.review_deadline_at).getTime() + 3 * 24 * 60 * 60 * 1000)
      const { data: updated, error: extendError } = await admin.from('orders').update({
        review_deadline_at: extendedDeadline.toISOString(), review_extended: true, updated_at: new Date().toISOString(),
      }).eq('id', id).eq('buyer_id', user.id).eq('status', 'delivered').eq('review_extended', false)
        .select('id, review_deadline_at, review_extended').maybeSingle()
      if (extendError) return NextResponse.json({ error: 'Could not extend the review deadline' }, { status: 500 })
      if (!updated) return NextResponse.json({ error: 'Review state changed; refresh and retry' }, { status: 409 })
      await admin.rpc('append_order_status_history', { p_order_id: id, p_status: 'delivered', p_actor_id: user.id })
      return NextResponse.json({ success: true, ...updated })
    }

    // ── Buyer: cancel_order (cancel the uncaptured PaymentIntent) ─────
    if (user.id === order.buyer_id && action === 'cancel_order') {
      // Only allowed while funds are still on hold — once captured,
      // the buyer must use the refund flow instead (not implemented
      // here; raise_dispute is the escalation path).
      if (order.status !== 'paid') {
        return NextResponse.json(
          { error: `Cannot cancel from status=${order.status}. Only 'paid' (held) orders can be cancelled.` },
          { status: 400 },
        )
      }

      if (order.payment_gateway === 'paypal') {
        const authorizationId = (order.paypal_authorization_id as string | null) ?? null
        if (authorizationId) {
          try {
            await voidPayPalAuthorization(authorizationId)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (!msg.toLowerCase().includes('already') && !msg.toLowerCase().includes('void')) {
              console.error(`[orders/${id}] PayPal authorization void failed:`, msg)
              return NextResponse.json({ error: `Could not cancel PayPal payment: ${msg}`, code: 'cancel_failed' }, { status: 502 })
            }
          }
        }

        const { error: reverseError } = await admin.rpc('reverse_service_discount', {
          p_order_id: id,
          p_reason: 'Buyer cancelled PayPal payment before escrow capture',
        })
        if (reverseError) {
          console.error(`[orders/${id}] PayPal TrustCoin discount reversal failed:`, reverseError)
          return NextResponse.json({ error: 'Payment cancelled, but the TrustCoin discount could not be returned yet. Please retry.' }, { status: 502 })
        }

        const { error: paypalCancelError } = await admin
          .from('orders')
          .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq('id', id)
        if (paypalCancelError) return NextResponse.json({ error: 'Payment cancelled but order update failed' }, { status: 500 })

        return NextResponse.json({ success: true, status: 'cancelled', gateway: 'paypal' })
      }

      if (!stripe) {
        return NextResponse.json({ error: 'Payments not configured on the server' }, { status: 503 })
      }

      const piId: string | null =
        (order.stripe_payment_intent_id as string | null)
        || (order.stripe_payment_intent as string | null)
        || null

      if (piId) {
        try {
          await stripe.paymentIntents.cancel(piId)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.error(`[orders/${id}] paymentIntents.cancel(${piId}) failed:`, msg)
          // An already-cancelled intent is safe to finish locally. A
          // successfully captured intent is not: never reverse a TrustCoin
          // reservation after the card has actually been charged.
          if (msg.toLowerCase().includes('already')) {
            try {
              const currentIntent = await stripe.paymentIntents.retrieve(piId)
              if (currentIntent.status === 'succeeded' || currentIntent.status === 'processing') {
                return NextResponse.json(
                  { error: 'This payment has already been captured and cannot be cancelled.', code: 'payment_already_captured' },
                  { status: 409 },
                )
              }
            } catch (retrieveErr) {
              console.error(`[orders/${id}] payment intent status check failed after cancel error:`, retrieveErr)
              return NextResponse.json({ error: `Could not confirm payment state: ${msg}`, code: 'cancel_state_unknown' }, { status: 502 })
            }
          } else {
            return NextResponse.json(
              { error: `Could not cancel payment: ${msg}`, code: 'cancel_failed' },
              { status: 502 },
            )
          }
        }
      }

      // If this order reserved TrustCoin for a service discount, return it
      // before marking the order cancelled. The RPC is idempotent, so a
      // Stripe webhook racing this request cannot double-credit the buyer.
      const { error: reverseError } = await admin.rpc('reverse_service_discount', {
        p_order_id: id,
        p_reason: 'Buyer cancelled service checkout before escrow capture',
      })
      if (reverseError) {
        console.error(`[orders/${id}] TrustCoin discount reversal failed:`, reverseError)
        return NextResponse.json({ error: 'Payment cancelled, but the TrustCoin discount could not be returned yet. Please retry.' }, { status: 502 })
      }

      const nowIso = new Date().toISOString()
      const { error: updateError } = await admin
        .from('orders')
        .update({
          status:       'cancelled',
          cancelled_at: nowIso,
          updated_at:   nowIso,
        })
        .eq('id', id)

      if (updateError) {
        return NextResponse.json({ error: 'Failed to update order' }, { status: 500 })
      }

      // Append to status_history timeline (non-blocking)
      void admin.rpc('append_order_status_history', {
        p_order_id: id,
        p_status:   'cancelled',
        p_actor_id: user.id,
      })

      // Log to activity feed (non-blocking)
      void logActivity({
        orderId:   id,
        actorId:   user.id,
        actorRole: 'buyer',
        eventType: 'status_changed',
        title:     'Order cancelled',
        body:      'Payment was not taken.',
      })

      // Notify both parties. The service discount reservation, if any, was
      // reversed above. The separate ₮5 purchase reward is only issued after
      // checkout.session.completed, so a pre-capture cancellation does not
      // need to reverse that reward.
      // Fire-and-forget — don't block the 'cancelled' response on notifications
      void Promise.all([
        insertNotification({
          userId: order.seller_id,
          type:   'order',
          title:  'Order cancelled',
          body:   `The order for "${order.title}" was cancelled by the buyer before work began. No payment was taken.`,
          link:   `/orders/${id}`,
        }),
        insertNotification({
          userId: order.buyer_id,
          type:   'order',
          title:  'Order cancelled',
          body:   `You cancelled your order for "${order.title}". No charge was applied to your card.`,
          link:   `/orders/${id}`,
        }),
      ]).catch(e => console.error('[orders/cancel_order] notifications failed:', e))

      return NextResponse.json({ success: true, status: 'cancelled' })
    }

    // ── Buyer: raise_dispute ───────────────────────────────────────────
    if (user.id === order.buyer_id && action === 'raise_dispute') {
      if (!(heldOrder && ['paid_held', 'delivered'].includes(order.status)) && order.status !== 'delivered' && order.status !== 'in_progress' && order.status !== 'paid') {
        return NextResponse.json({ error: 'Can only dispute active orders' }, { status: 400 })
      }
      if (typeof dispute_reason !== 'string' || !dispute_reason.trim()) {
        return NextResponse.json({ error: 'Dispute reason is required' }, { status: 400 })
      }
      const reason = dispute_reason.trim()
      if (reason.length > 2000) return NextResponse.json({ error: 'Dispute reason must be 2000 characters or fewer' }, { status: 400 })

      // Keep the order-level escrow state and the member-facing disputes
      // inbox in sync. The dedicated Earn disputes page reads this table.
      const { data: existingDispute, error: existingDisputeError } = await admin
        .from('disputes')
        .select('id')
        .eq('order_id', id)
        .eq('raised_by', user.id)
        .maybeSingle()
      if (existingDisputeError) return NextResponse.json({ error: 'Could not check for an existing dispute' }, { status: 500 })
      if (existingDispute) return NextResponse.json({ error: 'A dispute already exists for this order' }, { status: 409 })

      const { data: dispute, error: disputeInsertError } = await admin
        .from('disputes')
        .insert({
          order_id: id,
          raised_by: user.id,
          against_user: order.seller_id,
          reason: reason.slice(0, 240),
          details: reason,
          evidence_urls: [],
          status: 'open',
        })
        .select('id')
        .single()
      if (disputeInsertError || !dispute) {
        console.error(`[orders/${id}] dispute record insert failed:`, disputeInsertError)
        return NextResponse.json({ error: 'Could not create the dispute record' }, { status: 500 })
      }

      const { data: updatedOrder, error: updateError } = await admin
        .from('orders')
        .update({
          status:         'disputed',
          dispute_reason: reason,
          updated_at:     new Date().toISOString(),
        })
        .eq('id', id)
        .eq('status', order.status)
        .select('id')
        .maybeSingle()

      if (updateError || !updatedOrder) {
        await admin.from('disputes').delete().eq('id', dispute.id)
        return NextResponse.json({ error: updateError?.message ?? 'Order state changed; refresh and retry' }, { status: updateError ? 500 : 409 })
      }
      if (heldOrder) {
        await writeSettlementAudit(admin, {
          who: user.id, what: 'buyer_raised_order_dispute', orderId: id,
          beforeState: order.status, afterState: 'disputed', metadata: { dispute_id: dispute.id, reason },
        })
      }

      // Append to status_history timeline (non-blocking)
      void admin.rpc('append_order_status_history', {
        p_order_id: id,
        p_status:   'disputed',
        p_actor_id: user.id,
      })

      // Log to activity feed (non-blocking)
      void logActivity({
        orderId:   id,
        actorId:   user.id,
        actorRole: 'buyer',
        eventType: 'dispute_raised',
        title:     'Dispute raised',
        body:      reason,
      })

      // The PaymentIntent is left in its current state (requires_capture)
      // so the platform admin can decide whether to capture + refund
      // via Stripe Dashboard or cancel. Order sits in 'disputed' until
      // reviewed.
      // Fire-and-forget — don't block the 'disputed' response on notification
      void insertNotification({
        userId: order.seller_id,
        type:   'order',
        title:  'Dispute raised',
        body:   `A dispute has been raised for order "${order.title}". Our team will review.`,
        link:   `/orders/${id}`,
      }).catch(e => console.error('[orders/raise_dispute] notification failed:', e))

      return NextResponse.json({ success: true, status: 'disputed' })
    }

    return NextResponse.json({ error: 'Invalid action or insufficient permissions' }, { status: 400 })
  } catch (err) {
    console.error('[Order PATCH] Unexpected error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
