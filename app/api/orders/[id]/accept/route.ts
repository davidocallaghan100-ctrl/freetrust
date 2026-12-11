export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { buildCustomOrderTermsSnapshot, customOrderAmountCents, customOrderTermsMatch, type CustomOrderTermsSnapshot } from '@/lib/orders/custom-order-acceptance'
import { calculateFeeCentsAtRate, MARKETPLACE_FEE_COPY, MARKETPLACE_FEE_POLICY, readPersistedMarketplaceFeeSnapshot } from '@/lib/fees/config'
import {
  getHeldPayoutExtensionEligibility,
  heldPayoutExtensionBlockMessage,
  verifyManualPayoutSchedule,
  writeSettlementAudit,
} from '@/lib/settlement/held-payout'

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

type CustomOrderRow = {
  id: string
  type: string
  buyer_id: string
  seller_id: string | null
  title: string
  amount: number | string
  currency: string | null
  notes: string | null
  status: string
  payment_amount_cents: number | null
  item_subtotal_cents: number | null
  buyer_fee_cents: number | null
  seller_fee_cents: number | null
  seller_payout_cents: number | null
  buyer_fee_rate_bps: number | null
  seller_fee_rate_bps: number | null
  fee_policy_version: string | null
  stripe_session_id: string | null
  custom_order_accepted_at: string | null
  custom_order_terms_snapshot: CustomOrderTermsSnapshot | null
}

export async function POST(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await props.params
    const body = await request.json().catch(() => null) as { accept_terms?: unknown } | null
    if (body?.accept_terms !== true) {
      return NextResponse.json({ error: 'Explicitly accept the seller’s terms before continuing.' }, { status: 400 })
    }

    const auth = await createClient()
    const { data: { user }, error: authError } = await auth.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const admin = createAdminClient()
    const { data: orderData, error: orderError } = await admin.from('orders')
      .select('id, type, buyer_id, seller_id, title, amount, currency, notes, status, payment_amount_cents, item_subtotal_cents, buyer_fee_cents, seller_fee_cents, seller_payout_cents, buyer_fee_rate_bps, seller_fee_rate_bps, fee_policy_version, stripe_session_id, custom_order_accepted_at, custom_order_terms_snapshot')
      .eq('id', id)
      .maybeSingle()
    if (orderError) {
      console.error('[POST /api/orders/[id]/accept] order lookup failed:', orderError.message)
      return NextResponse.json({ error: 'Could not load this order for acceptance' }, { status: 500 })
    }
    if (!orderData) return NextResponse.json({ error: 'Order not found' }, { status: 404 })

    const order = orderData as CustomOrderRow
    if (order.type !== 'custom' || order.buyer_id !== user.id) {
      return NextResponse.json({ error: 'Only the buyer can accept this custom-order proposal' }, { status: 403 })
    }
    if (!order.seller_id || order.seller_id === order.buyer_id) {
      return NextResponse.json({ error: 'This proposal has invalid seller details' }, { status: 409 })
    }
    if (!['pending_escrow', 'awaiting_payment'].includes(order.status)) {
      return NextResponse.json({ error: 'This proposal is no longer available for payment' }, { status: 409 })
    }
    if (!stripe) return NextResponse.json({ error: 'Stripe payments are not configured' }, { status: 503 })

    const amountCents = customOrderAmountCents(order.amount, order.currency)
    if (amountCents !== null && amountCents < 50) {
      return NextResponse.json({ error: 'The custom-order total must be at least €0.50 for secure card checkout.' }, { status: 409 })
    }
    if (amountCents === null) {
      return NextResponse.json({ error: 'The proposal must have a valid, cent-precise EUR amount.' }, { status: 409 })
    }

    const hasFeeSnapshot = [
      order.item_subtotal_cents, order.buyer_fee_cents, order.seller_fee_cents,
      order.seller_payout_cents, order.buyer_fee_rate_bps, order.seller_fee_rate_bps,
      order.fee_policy_version,
    ].some(value => value !== null && value !== undefined)
    const feeSnapshot = hasFeeSnapshot
      ? readPersistedMarketplaceFeeSnapshot(order as unknown as Record<string, unknown>)
      : null
    if (hasFeeSnapshot && !feeSnapshot) {
      return NextResponse.json({ error: 'The saved marketplace fee snapshot is incomplete; contact support.' }, { status: 409 })
    }

    const existingTerms = order.custom_order_terms_snapshot as CustomOrderTermsSnapshot | null
    const usesLegacyV1Terms = existingTerms?.version === 1 || (!existingTerms && !feeSnapshot)
    if (existingTerms?.version === 2 && !feeSnapshot) {
      return NextResponse.json({ error: 'The accepted custom-order fee snapshot is missing; contact support.' }, { status: 409 })
    }
    if (existingTerms?.version === 1 && feeSnapshot) {
      return NextResponse.json({ error: 'The saved custom-order terms and fee snapshots conflict; contact support.' }, { status: 409 })
    }

    const buyerFeeCents = usesLegacyV1Terms ? 0 : feeSnapshot?.buyerFeeCents ?? -1
    const sellerFeeCents = usesLegacyV1Terms
      ? calculateFeeCentsAtRate(amountCents, 800) ?? -1
      : feeSnapshot?.sellerFeeCents ?? -1
    const sellerPayoutCents = usesLegacyV1Terms
      ? amountCents - sellerFeeCents
      : feeSnapshot?.sellerPayoutCents ?? -1
    const buyerTotalCents = usesLegacyV1Terms ? amountCents : feeSnapshot?.buyerTotalCents ?? -1
    if (![buyerFeeCents, sellerFeeCents, sellerPayoutCents, buyerTotalCents].every(Number.isSafeInteger)
      || buyerFeeCents < 0 || sellerFeeCents < 0 || sellerPayoutCents <= 0
      || sellerFeeCents + sellerPayoutCents !== amountCents
      || buyerTotalCents !== amountCents + buyerFeeCents) {
      return NextResponse.json({ error: 'The proposal fee amounts do not reconcile; contact support.' }, { status: 409 })
    }
    if (order.payment_amount_cents != null && order.payment_amount_cents !== buyerTotalCents) {
      return NextResponse.json({ error: 'The proposal payment total does not match its saved fee terms.' }, { status: 409 })
    }

    const eligibility = getHeldPayoutExtensionEligibility([order.seller_id], buyerTotalCents)
    if (!eligibility.enabled) {
      return NextResponse.json({ error: heldPayoutExtensionBlockMessage(eligibility.reason) }, { status: 503 })
    }

    const { data: seller, error: sellerError } = await admin.from('profiles')
      .select('stripe_account_id')
      .eq('id', order.seller_id)
      .maybeSingle()
    if (sellerError || !seller?.stripe_account_id) {
      return NextResponse.json({ error: 'The seller is not ready for Stripe held-payout checkout' }, { status: 409 })
    }
    try {
      if (!await verifyManualPayoutSchedule(stripe, seller.stripe_account_id)) {
        return NextResponse.json({ error: 'The seller’s Stripe payout setup is not ready for delayed payout' }, { status: 409 })
      }
    } catch (error) {
      console.error('[POST /api/orders/[id]/accept] payout schedule check failed:', error)
      return NextResponse.json({ error: 'Could not verify the seller’s payout setup' }, { status: 503 })
    }

    let acceptedAt = order.custom_order_accepted_at
    let termsSnapshot = order.custom_order_terms_snapshot
    if (Boolean(acceptedAt) !== Boolean(termsSnapshot)) {
      return NextResponse.json({ error: 'The saved custom-order acceptance record is incomplete; contact support.' }, { status: 409 })
    }

    if (!acceptedAt || !termsSnapshot) {
      acceptedAt = new Date().toISOString()
      termsSnapshot = buildCustomOrderTermsSnapshot(order, amountCents, acceptedAt, feeSnapshot)
      let acceptQuery = admin.from('orders').update({
        custom_order_accepted_at: acceptedAt,
        custom_order_terms_snapshot: termsSnapshot,
        payment_amount_cents: buyerTotalCents,
        item_subtotal_cents: feeSnapshot?.itemSubtotalCents ?? null,
        buyer_fee_cents: feeSnapshot?.buyerFeeCents ?? null,
        seller_fee_cents: feeSnapshot?.sellerFeeCents ?? null,
        seller_payout_cents: feeSnapshot?.sellerPayoutCents ?? null,
        buyer_fee_rate_bps: feeSnapshot?.buyerFeeRateBps ?? null,
        seller_fee_rate_bps: feeSnapshot?.sellerFeeRateBps ?? null,
        fee_policy_version: feeSnapshot?.feePolicyVersion ?? null,
        payment_gateway: 'stripe',
        fulfilment_type: 'service',
        review_extended: false,
        status: 'awaiting_payment',
        updated_at: acceptedAt,
      }).eq('id', order.id)
        .eq('type', 'custom')
        .eq('buyer_id', user.id)
        .eq('seller_id', order.seller_id)
        .eq('title', order.title)
        .eq('amount', order.amount)
        .eq('currency', 'EUR')
        .eq('status', 'pending_escrow')
        .is('custom_order_accepted_at', null)
        .is('custom_order_terms_snapshot', null)
      acceptQuery = order.notes === null ? acceptQuery.is('notes', null) : acceptQuery.eq('notes', order.notes)
      const { data: accepted, error: acceptError } = await acceptQuery
        .select('id')
        .maybeSingle()

      if (acceptError) {
        console.error('[POST /api/orders/[id]/accept] acceptance snapshot write failed:', acceptError.message)
        return NextResponse.json({ error: 'Could not record your acceptance; please retry.' }, { status: 500 })
      }
      if (!accepted) {
        return NextResponse.json({ error: 'The proposal changed while you were accepting it. Refresh the order and retry.' }, { status: 409 })
      }
      await writeSettlementAudit(admin, {
        who: user.id,
        what: 'custom_order_terms_accepted',
        orderId: order.id,
        beforeState: 'pending_escrow',
        afterState: 'awaiting_payment',
        metadata: {
          amount_cents: amountCents,
          buyer_total_cents: buyerTotalCents,
          buyer_fee_cents: buyerFeeCents,
          seller_fee_cents: sellerFeeCents,
          terms_version: termsSnapshot.version,
          accepted_at: acceptedAt,
        },
      })
    } else if (!customOrderTermsMatch(termsSnapshot, order, amountCents, acceptedAt)) {
      return NextResponse.json({ error: 'The proposal no longer matches the accepted terms snapshot; contact support.' }, { status: 409 })
    }

    if (order.stripe_session_id) {
      let existingSession: Stripe.Checkout.Session
      try {
        existingSession = await stripe.checkout.sessions.retrieve(order.stripe_session_id)
      } catch (error) {
        console.error('[POST /api/orders/[id]/accept] saved Checkout Session lookup failed:', error)
        return NextResponse.json({ error: 'Could not resume the saved checkout session' }, { status: 503 })
      }
      if (existingSession.status === 'open' && existingSession.url) {
        return NextResponse.json({ checkout_url: existingSession.url, order_id: order.id, amount_cents: buyerTotalCents })
      }
      return NextResponse.json({ error: 'This accepted proposal already has a completed or expired checkout session. Ask the seller for a new proposal if payment did not complete.' }, { status: 409 })
    }

    const acceptedAtMs = Date.parse(acceptedAt)
    if (!Number.isFinite(acceptedAtMs)) return NextResponse.json({ error: 'The acceptance timestamp is invalid' }, { status: 409 })
    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000'
    const feeMetadata: Record<string, string> = feeSnapshot ? {
      item_subtotal_cents: String(feeSnapshot.itemSubtotalCents),
      buyer_fee_cents: String(feeSnapshot.buyerFeeCents),
      seller_fee_cents: String(feeSnapshot.sellerFeeCents),
      buyer_fee_rate_bps: String(feeSnapshot.buyerFeeRateBps),
      seller_fee_rate_bps: String(feeSnapshot.sellerFeeRateBps),
      payout_pence: String(feeSnapshot.sellerPayoutCents),
      total_cents: String(feeSnapshot.buyerTotalCents),
      fee_policy_version: MARKETPLACE_FEE_POLICY.version,
    } : {}
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: user.email ?? undefined,
      line_items: [
        {
          price_data: {
            currency: 'eur',
            product_data: {
              name: order.title,
              description: (order.notes ?? '').slice(0, 500) || 'Custom order',
            },
            unit_amount: amountCents,
          },
          quantity: 1,
        },
        ...(buyerFeeCents > 0 ? [{
          price_data: {
            currency: 'eur',
            product_data: { name: MARKETPLACE_FEE_COPY.buyerFeeLabel },
            unit_amount: buyerFeeCents,
          },
          quantity: 1,
        }] : []),
      ],
      payment_intent_data: {
        capture_method: 'automatic',
        transfer_group: order.id,
        metadata: {
          type: 'custom',
          order_id: order.id,
          buyer_id: order.buyer_id,
          seller_id: order.seller_id,
          fee_pence: String(sellerFeeCents),
          ...feeMetadata,
          flow: 'held_payout',
        },
      },
      metadata: {
        type: 'custom',
        order_id: order.id,
        buyer_id: order.buyer_id,
        seller_id: order.seller_id,
        ...feeMetadata,
        flow: 'held_payout',
      },
      success_url: `${baseUrl}/orders/${order.id}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/orders/${order.id}`,
    }, { idempotencyKey: `held-custom-${order.id}-${acceptedAtMs}` })

    if (!session.id || !session.url) throw new Error('Stripe did not return a Checkout URL for the accepted custom order')
    const { data: linkedSession, error: sessionUpdateError } = await admin.from('orders').update({
      stripe_session_id: session.id,
      updated_at: new Date().toISOString(),
    }).eq('id', order.id)
      .eq('buyer_id', user.id)
      .eq('status', 'awaiting_payment')
      .eq('custom_order_accepted_at', acceptedAt)
      .is('stripe_session_id', null)
      .select('stripe_session_id')
      .maybeSingle()
    if (sessionUpdateError) {
      console.error('[POST /api/orders/[id]/accept] Checkout Session id could not be saved:', sessionUpdateError.message)
      return NextResponse.json({ error: 'Checkout was prepared but could not be linked to the order. Retry to resume safely.' }, { status: 503 })
    }
    if (!linkedSession) {
      const { data: currentOrder, error: currentOrderError } = await admin.from('orders')
        .select('status, stripe_session_id, custom_order_accepted_at')
        .eq('id', order.id)
        .eq('buyer_id', user.id)
        .maybeSingle()
      if (currentOrderError) {
        console.error('[POST /api/orders/[id]/accept] concurrent checkout state lookup failed:', currentOrderError.message)
        return NextResponse.json({ error: 'Could not verify the saved checkout session. Retry safely.' }, { status: 503 })
      }
      if (currentOrder?.status !== 'awaiting_payment'
        || currentOrder.custom_order_accepted_at !== acceptedAt
        || currentOrder.stripe_session_id !== session.id) {
        return NextResponse.json({ error: 'The proposal changed while checkout was being prepared. Refresh and retry.' }, { status: 409 })
      }
    }

    return NextResponse.json({ checkout_url: session.url, order_id: order.id, amount_cents: buyerTotalCents })
  } catch (error) {
    console.error('[POST /api/orders/[id]/accept] unexpected error:', error)
    if (error instanceof Stripe.errors.StripeError) {
      return NextResponse.json({ error: 'Stripe could not start the custom-order checkout' }, { status: error.statusCode ?? 502 })
    }
    return NextResponse.json({ error: 'Could not accept this custom-order proposal' }, { status: 500 })
  }
}
