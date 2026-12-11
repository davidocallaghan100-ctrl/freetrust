export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createPayPalOrder, getPayPalApprovalUrl, isPayPalAvailable } from '@/lib/paypal'
import { cancelHeldOrderBeforePayment, getHeldPayoutEligibility, verifyManualPayoutSchedule, writeSettlementAudit } from '@/lib/settlement/held-payout'
import { resolveServicePackageSelection } from '@/lib/service-packages'
import { calculateMarketplaceFeeBreakdown, MARKETPLACE_FEE_COPY, MARKETPLACE_FEE_POLICY } from '@/lib/fees/config'

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

function getListingSellerId(listing: Record<string, unknown>): string | null {
  const sellerId = listing.user_id ?? listing.seller_id
  return typeof sellerId === 'string' && sellerId.trim() ? sellerId : null
}

function isListingUnavailable(listing: Record<string, unknown>): boolean {
  if (listing.deleted_at) return true
  if (listing.is_active === false || listing.active === false) return true
  if (typeof listing.status === 'string' && ['archived', 'deleted', 'inactive', 'draft', 'paused'].includes(listing.status.toLowerCase())) {
    return true
  }
  return false
}

function priceToPence(price: unknown): number | null {
  const value = typeof price === 'number' ? price : typeof price === 'string' ? Number(price) : NaN
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.round(value * 100)
}

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json().catch(() => null) as {
      service_id?: unknown
      package_key?: unknown
      package_tier?: unknown
      trust_discount_tokens?: unknown
      gateway?: unknown
    } | null
    const service_id = body?.service_id
    const requestedPackageKey = typeof body?.package_key === 'string' && body.package_key.trim()
      ? body.package_key.trim()
      : typeof body?.package_tier === 'string' && body.package_tier.trim()
        ? body.package_tier.trim()
        : undefined
    const gateway = body?.gateway === 'paypal' ? 'paypal' : 'stripe'
    const requestedTrustTokens = body?.trust_discount_tokens == null
      ? 0
      : Number(body.trust_discount_tokens)

    if (typeof service_id !== 'string' || !service_id.trim()) {
      return NextResponse.json({ error: 'Missing service_id' }, { status: 400 })
    }

    // Fetch service listing from Supabase
    const { data: service, error: serviceError } = await supabase
      .from('listings')
      .select('*')
      .eq('id', service_id)
      .eq('product_type', 'service')
      .single()

    if (serviceError || !service) {
      console.warn('[Checkout Service] listing not found:', service_id, serviceError)
      return NextResponse.json({ error: 'Service listing not found' }, { status: 404 })
    }

    const serviceRecord = service as Record<string, unknown>
    if (isListingUnavailable(serviceRecord)) {
      return NextResponse.json({ error: 'Service listing is not available for checkout' }, { status: 409 })
    }

    const sellerId = getListingSellerId(serviceRecord)
    if (!sellerId) {
      return NextResponse.json({ error: 'Service seller is not available for checkout' }, { status: 409 })
    }

    if (sellerId === user.id) {
      return NextResponse.json({ error: 'You cannot buy your own service' }, { status: 400 })
    }

    const packageSelection = resolveServicePackageSelection(serviceRecord.packages, requestedPackageKey)
    if (!packageSelection.valid) {
      return NextResponse.json({ error: 'That package is not available for this service. Please refresh and choose an available package.' }, { status: 409 })
    }
    const selectedPackage = packageSelection.selected
    const package_tier = selectedPackage?.name ?? 'Basic'
    const amountPence = priceToPence(selectedPackage?.price ?? serviceRecord.price_eur ?? serviceRecord.price)
    if (!amountPence) {
      return NextResponse.json({ error: 'Service price is not available for checkout' }, { status: 409 })
    }

    if (!Number.isInteger(requestedTrustTokens) || requestedTrustTokens < 0 || (requestedTrustTokens > 0 && requestedTrustTokens % 100 !== 0)) {
      return NextResponse.json({ error: 'TrustCoin discounts must be whole €1 increments (₮100 = €1)' }, { status: 400 })
    }

    // Never allow the TrustCoin discount to remove the entire Stripe charge.
    // The server recomputes this cap; the client is only a convenience display.
    const maxTrustTokens = Math.floor(Math.max(0, amountPence - 50) / 100) * 100
    if (requestedTrustTokens > maxTrustTokens) {
      return NextResponse.json({ error: 'That TrustCoin discount is larger than the service amount allows.' }, { status: 400 })
    }

    const admin = createAdminClient()
    const discountPence = requestedTrustTokens
    const itemSubtotalCents = amountPence - discountPence
    const feeBreakdown = calculateMarketplaceFeeBreakdown(itemSubtotalCents)
    if (!feeBreakdown) return NextResponse.json({ error: 'The discounted service amount is outside the supported range.' }, { status: 409 })
    const buyerTotalCents = feeBreakdown.buyerTotalCents
    const feePence = feeBreakdown.sellerFeeCents
    const payoutPence = feeBreakdown.sellerPayoutCents

    const heldEligibility = getHeldPayoutEligibility(sellerId, buyerTotalCents)
    if (heldEligibility.blockLegacyFallback) {
      return NextResponse.json({ error: 'This seller’s held-payout pilot order exceeds the configured maximum or has an invalid amount.' }, { status: 409 })
    }
    if (gateway === 'paypal' && heldEligibility.enabled && heldEligibility.mode === 'live') {
      return NextResponse.json({ error: 'This seller is in the live held-payout pilot; use Stripe checkout for this order.' }, { status: 409 })
    }
    const heldFlow = gateway === 'stripe' && heldEligibility.enabled

    if (heldFlow) {
      const { data: sellerProfile, error: sellerProfileError } = await admin
        .from('profiles')
        .select('stripe_account_id')
        .eq('id', sellerId)
        .maybeSingle()
      if (sellerProfileError || !sellerProfile?.stripe_account_id || !stripe) {
        return NextResponse.json({ error: 'Seller is not ready to receive payouts for this order.' }, { status: 409 })
      }
      try {
        if (!await verifyManualPayoutSchedule(stripe, sellerProfile.stripe_account_id)) {
          return NextResponse.json({ error: 'This seller’s payout schedule is not ready for delayed payout. Checkout is temporarily unavailable.' }, { status: 409 })
        }
      } catch (error) {
        console.error('[Checkout Service] seller payout schedule check failed:', error)
        return NextResponse.json({ error: 'Could not verify the seller payout setup. Please try again later.' }, { status: 503 })
      }
    }

    if (gateway === 'paypal') {
      const { data: sellerProfile } = await admin
        .from('profiles')
        .select('paypal_email')
        .eq('id', sellerId)
        .maybeSingle()
      if (typeof sellerProfile?.paypal_email !== 'string' || !sellerProfile.paypal_email.trim()) {
        return NextResponse.json({ error: 'This seller has not configured a PayPal payout email yet.', code: 'seller_no_paypal_email' }, { status: 409 })
      }
    }

    // Insert order record
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .insert({
        buyer_id: user.id,
        seller_id: sellerId,
        listing_id: service.id,
        title: selectedPackage ? `${service.title} — ${selectedPackage.name}` : service.title,
        type: 'service',
        amount: amountPence,
        gross_amount: amountPence,
        currency: 'EUR',
        payment_amount_cents: buyerTotalCents,
        item_subtotal_cents: itemSubtotalCents,
        buyer_fee_cents: feeBreakdown.buyerFeeCents,
        seller_fee_cents: feeBreakdown.sellerFeeCents,
        seller_payout_cents: feeBreakdown.sellerPayoutCents,
        buyer_fee_rate_bps: feeBreakdown.buyerFeeRateBps,
        seller_fee_rate_bps: feeBreakdown.sellerFeeRateBps,
        fee_policy_version: feeBreakdown.feePolicyVersion,
        payment_gateway: gateway,
        status: heldFlow ? 'awaiting_payment' : 'pending_escrow',
        ...(heldFlow ? { fulfilment_type: 'service', review_extended: false } : {}),
      })
      .select()
      .single()

    if (orderError || !order) {
      return NextResponse.json({ error: 'Failed to create order' }, { status: 500 })
    }
    if (heldFlow) {
      await writeSettlementAudit(admin, {
        who: user.id, what: 'held_order_created', orderId: order.id,
        beforeState: null, afterState: 'awaiting_payment', metadata: { item_type: 'service', listing_id: service.id },
      })
    }

    // Reserve the TrustCoin before creating Stripe Checkout so the final
    // amount and the debit are linked to this order. The RPC is atomic and
    // idempotent for retries of the same order.
    if (requestedTrustTokens > 0) {
      const { error: reserveError } = await admin.rpc('reserve_service_discount', {
        p_order_id: order.id,
        p_user_id: user.id,
        p_amount_tokens: requestedTrustTokens,
      })

      if (reserveError) {
        if (heldFlow) {
          await cancelHeldOrderBeforePayment(admin, order.id, 'TrustCoin reservation failed')
        } else {
          await admin
            .from('orders')
            .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('id', order.id)
        }

        if ((reserveError.message ?? '').includes('insufficient_funds')) {
          return NextResponse.json({ error: 'You do not have enough TrustCoin for that discount.', code: 'insufficient_funds' }, { status: 402 })
        }

        console.error('[Checkout Service] TrustCoin reservation failed:', reserveError)
        return NextResponse.json({ error: 'Could not apply the TrustCoin discount. Please try again.' }, { status: 500 })
      }
    }

    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000'

    if (gateway === 'paypal') {
      if (!isPayPalAvailable()) {
        if (requestedTrustTokens > 0) {
          await admin.rpc('reverse_service_discount', {
            p_order_id: order.id,
            p_reason: 'PayPal is not configured',
          })
        }
        await admin
          .from('orders')
          .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq('id', order.id)
        return NextResponse.json({ error: 'PayPal is not currently available' }, { status: 503 })
      }

      try {
        const paypalOrder = await createPayPalOrder({
          referenceId: order.id,
          customId: order.id,
          description: `${service.title} — ${package_tier}`,
          amountCents: buyerTotalCents,
          returnUrl: `${baseUrl}/api/paypal/return?order_id=${encodeURIComponent(order.id)}`,
          cancelUrl: `${baseUrl}/api/paypal/cancel?order_id=${encodeURIComponent(order.id)}`,
          intent: 'AUTHORIZE',
        })
        const approvalUrl = getPayPalApprovalUrl(paypalOrder)
        if (!paypalOrder.id || !approvalUrl) throw new Error('PayPal did not return an approval URL')

        const { error: paypalOrderUpdateError } = await admin
          .from('orders')
          .update({ paypal_order_id: paypalOrder.id, paypal_intent: 'AUTHORIZE', updated_at: new Date().toISOString() })
          .eq('id', order.id)
        if (paypalOrderUpdateError) throw paypalOrderUpdateError

        return NextResponse.json({ url: approvalUrl, order_id: order.id, gateway: 'paypal' })
      } catch (paypalError) {
        if (requestedTrustTokens > 0) {
          await admin.rpc('reverse_service_discount', {
            p_order_id: order.id,
            p_reason: 'PayPal order creation failed',
          })
        }
        await admin
          .from('orders')
          .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq('id', order.id)
        throw paypalError
      }
    }

    if (!stripe) {
      if (requestedTrustTokens > 0) {
        await admin.rpc('reverse_service_discount', {
          p_order_id: order.id,
          p_reason: 'Stripe is not configured',
        })
      }
      if (heldFlow) {
        await cancelHeldOrderBeforePayment(admin, order.id, 'Stripe Checkout session creation failed')
      } else {
        await admin
          .from('orders')
          .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq('id', order.id)
      }
      return NextResponse.json({ error: 'Payments not configured' }, { status: 503 })
    }

    let session: Stripe.Checkout.Session
    try {
      session = await stripe.checkout.sessions.create({
        mode: 'payment',
        // Auto-enables Apple Pay, Google Pay, Link etc based on buyer device
        customer_email: user.email,
        line_items: [{
          price_data: {
            currency: 'eur',
            product_data: {
              name: service.title,
              description: `${package_tier} package — ${service.description || ''}`.slice(0, 500),
            },
            unit_amount: itemSubtotalCents,
          },
          quantity: 1,
        }, {
          price_data: {
            currency: 'eur',
            product_data: { name: MARKETPLACE_FEE_COPY.buyerFeeLabel },
            unit_amount: feeBreakdown.buyerFeeCents,
          },
          quantity: 1,
        }],
        payment_intent_data: {
          capture_method: heldFlow ? 'automatic' : 'manual',
          ...(!heldFlow ? { application_fee_amount: feePence } : {}),
          ...(heldFlow ? { transfer_group: order.id } : {}),
          metadata: {
            order_id: order.id,
            order_type: 'service',
            item_id: service.id,
            ...(selectedPackage ? { package_key: selectedPackage.key, package_name: selectedPackage.name } : {}),
            buyer_id: user.id,
            seller_id: sellerId,
            fee_pence: String(feePence),
            buyer_fee_cents: String(feeBreakdown.buyerFeeCents),
            seller_fee_cents: String(feeBreakdown.sellerFeeCents),
            buyer_fee_rate_bps: String(feeBreakdown.buyerFeeRateBps),
            seller_fee_rate_bps: String(feeBreakdown.sellerFeeRateBps),
            item_subtotal_cents: String(itemSubtotalCents),
            payout_pence: String(payoutPence),
            fee_policy_version: MARKETPLACE_FEE_POLICY.version,
            trust_discount_tokens: String(requestedTrustTokens),
            ...(heldFlow ? { flow: 'held_payout' } : {}),
          },
        },
        metadata: {
          order_id: order.id,
          order_type: 'service',
          item_subtotal_cents: String(itemSubtotalCents),
          buyer_fee_cents: String(feeBreakdown.buyerFeeCents),
          seller_fee_cents: String(feeBreakdown.sellerFeeCents),
          buyer_fee_rate_bps: String(feeBreakdown.buyerFeeRateBps),
          seller_fee_rate_bps: String(feeBreakdown.sellerFeeRateBps),
          total_cents: String(buyerTotalCents),
          fee_policy_version: MARKETPLACE_FEE_POLICY.version,
          trust_discount_tokens: String(requestedTrustTokens),
          ...(selectedPackage ? { package_key: selectedPackage.key, package_name: selectedPackage.name } : {}),
          ...(heldFlow ? { flow: 'held_payout' } : {}),
        },
        success_url: `${baseUrl}/orders/${order.id}/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/services/${service.id}`,
      })
    } catch (error) {
      if (requestedTrustTokens > 0) {
        const { error: reverseError } = await admin.rpc('reverse_service_discount', {
          p_order_id: order.id,
          p_reason: 'Stripe Checkout session creation failed',
        })
        if (reverseError) console.error('[Checkout Service] TrustCoin reversal failed:', reverseError)
      }
      await admin
        .from('orders')
        .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', order.id)
      throw error
    }

    await supabase.from('orders').update({ stripe_session_id: session.id }).eq('id', order.id)

    return NextResponse.json({ url: session.url, order_id: order.id })
  } catch (error) {
    console.error('[Checkout Service Error]', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
