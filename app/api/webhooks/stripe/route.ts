export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail } from "@/lib/email/send";
import { sendBasketSellerOrderEmails } from "@/lib/orders/basketSellerEmails";
import { insertNotification } from "@/lib/notifications/insert";
import { logActivity } from "@/lib/activity/logActivity";
import { FREETRUST_AD_FUNDING_TYPE, handleAdFundingCheckoutSession } from "@/lib/ads/stripe-funding";
import { cancelHeldOrderBeforePayment, createHeldTransfer, isHeldPayoutEventAllowed, isHeldPayoutExtensionEventAllowed, isHeldPayoutFlowEnabled, recordHeldPaymentAwaitingPayoutSetup, verifyManualPayoutSchedule, writeSettlementAudit } from '@/lib/settlement/held-payout'
import { claimStripeEvent, completeStripeEvent } from '@/lib/settlement/stripe-events'
import { getHeldSettlementPilotIdentitiesForCharge, handleHeldStripeDisputeEvent } from '@/lib/settlement/stripe-disputes'
import { confirmHeldRefundsFromChargeEvent, confirmHeldRefundsFromRefundEvent } from '@/lib/settlement/external-refunds'
import { handleStripeAccountUpdated } from '@/lib/stripe/account-updated'
import { customOrderAmountCents, customOrderTermsMatch, type CustomOrderTermsSnapshot } from '@/lib/orders/custom-order-acceptance'
import { calculateFeeCentsAtRate, MARKETPLACE_FEE_POLICY, readPersistedMarketplaceFeeSnapshot } from '../../../../lib/fees/config.ts'

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: "2024-04-10" })
  : null;

const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? "";

export async function POST(req: NextRequest) {
  if (!stripe) {
    return NextResponse.json({ error: "Payments not configured" }, { status: 503 });
  }
  const body = await req.text();
  const sig = req.headers.get("stripe-signature");

  if (!sig) {
    return NextResponse.json({ error: "Missing stripe-signature header" }, { status: 400 });
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, sig, webhookSecret);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[Stripe Webhook] Signature verification failed:", message);
    return NextResponse.json({ error: `Webhook Error: ${message}` }, { status: 400 });
  }

  try {
    const heldPaymentEvent = ['payment_intent.succeeded', 'payment_intent.payment_failed'].includes(event.type)
      && (event.data.object as Stripe.PaymentIntent).metadata?.flow === 'held_payout'
    const heldCheckoutEvent = ['checkout.session.completed', 'checkout.session.expired'].includes(event.type)
      && (event.data.object as Stripe.Checkout.Session).metadata?.flow === 'held_payout'
    const heldTransferEvent = event.type === 'transfer.created'
      && (event.data.object as Stripe.Transfer).metadata?.flow === 'held_payout'
    const disputeEvent = ['charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'].includes(event.type)
    const refundEvent = event.type === 'charge.refunded' || event.type === 'refund.updated'
    let heldChargeEvent = false
    let heldEventIdentities: Array<{ sellerId: string | null; amountCents?: number }> = []
    let heldExtensionOrder: HeldPayoutExtensionOrderContext | null = null

    if (heldPaymentEvent || heldCheckoutEvent || heldTransferEvent) {
      const object = event.data.object as Stripe.PaymentIntent | Stripe.Checkout.Session | Stripe.Transfer
      const orderId = 'metadata' in object ? object.metadata?.order_id : undefined
      const metadataSellerId = 'metadata' in object && 'seller_id' in (object.metadata ?? {})
        ? (object.metadata as Record<string, string>).seller_id
        : undefined
      const metadataBuyerId = 'metadata' in object && 'buyer_id' in (object.metadata ?? {})
        ? (object.metadata as Record<string, string>).buyer_id
        : undefined
      const db = createAdminClient()
      heldExtensionOrder = await resolveHeldPayoutExtensionOrderContext(db, orderId)
      if (heldExtensionOrder) {
        const metadataType = object.metadata?.type
        if (metadataType && metadataType !== heldExtensionOrder.orderType) {
          return NextResponse.json({ error: 'Held-payout webhook type does not match the persisted order' }, { status: 503 })
        }
        if (metadataSellerId && !heldExtensionOrder.sellerIds.includes(metadataSellerId)) {
          return NextResponse.json({ error: 'Held-payout webhook seller does not match the persisted order' }, { status: 503 })
        }
        if (metadataBuyerId && heldExtensionOrder.buyerId !== metadataBuyerId) {
          return NextResponse.json({ error: 'Held-payout webhook buyer does not match the persisted order' }, { status: 503 })
        }
        const eventCurrency = 'currency' in object ? object.currency : null
        if (eventCurrency && eventCurrency.toLowerCase() !== heldExtensionOrder.currency) {
          return NextResponse.json({ error: 'Held-payout webhook currency does not match the persisted order' }, { status: 503 })
        }
        if (heldPaymentEvent && (event.data.object as Stripe.PaymentIntent).amount !== heldExtensionOrder.totalAmountCents) {
          return NextResponse.json({ error: 'Held-payout webhook amount does not match the persisted order' }, { status: 503 })
        }
      } else {
        heldEventIdentities = await resolveHeldOrderPilotIdentity(db, orderId, metadataSellerId)
        if (heldPaymentEvent) {
          const paymentIntent = event.data.object as Stripe.PaymentIntent
          const sellerId = heldEventIdentities[0]?.sellerId ?? null
          heldEventIdentities = [...heldEventIdentities, { sellerId, amountCents: paymentIntent.amount }]
        }
        if (heldTransferEvent) {
          const transfer = event.data.object as Stripe.Transfer
          heldEventIdentities = [...heldEventIdentities, {
            sellerId: heldEventIdentities[0]?.sellerId ?? null,
            amountCents: transfer.amount,
          }]
        }
      }
    }

    if (disputeEvent || refundEvent) {
      const chargeId = disputeEvent
        ? (() => {
          const dispute = event.data.object as Stripe.Dispute
          return typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id ?? null
        })()
        : event.type === 'refund.updated'
          ? (() => {
            const refund = event.data.object as Stripe.Refund
            return typeof refund.charge === 'string' ? refund.charge : refund.charge?.id ?? null
          })()
          : (event.data.object as Stripe.Charge).id
      if (chargeId) {
        heldEventIdentities = await getHeldSettlementPilotIdentitiesForCharge(createAdminClient(), chargeId)
        heldChargeEvent = heldEventIdentities.length > 0
      }
    }

    let claimedSettlementEvent = false
    if (heldPaymentEvent || heldCheckoutEvent || heldTransferEvent || heldChargeEvent) {
      const allowed = heldExtensionOrder
        ? isHeldPayoutExtensionEventAllowed(event.livemode, heldExtensionOrder.sellerIds, heldExtensionOrder.totalAmountCents)
        : isHeldPayoutEventAllowed(event.livemode, heldEventIdentities)
      if (!allowed) {
        return NextResponse.json({ error: 'Held-payout webhook event is not authorized for this Stripe mode or seller' }, { status: 503 })
      }
      const claim = await claimStripeEvent(event)
      if (!claim) return NextResponse.json({ received: true, duplicate: true })
      claimedSettlementEvent = true
    }
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleCheckoutCompleted(session);
        break;
      }

      case "checkout.session.expired": {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleCheckoutExpired(session, event.livemode);
        break;
      }

      case "payment_intent.succeeded": {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        await handlePaymentIntentSucceeded(paymentIntent, event.livemode);
        break;
      }

      case "payment_intent.payment_failed": {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        await handlePaymentIntentFailed(paymentIntent, event.livemode);
        break;
      }

      case 'charge.dispute.created':
      case 'charge.dispute.updated':
      case 'charge.dispute.closed': {
        if (heldChargeEvent) await handleHeldStripeDisputeEvent(createAdminClient(), stripe, event)
        break
      }

      case 'charge.refunded': {
        if (heldChargeEvent) {
          await confirmHeldRefundsFromChargeEvent(createAdminClient(), stripe, event, event.data.object as Stripe.Charge)
        }
        break
      }

      case 'refund.updated': {
        if (heldChargeEvent) await confirmHeldRefundsFromRefundEvent(createAdminClient(), stripe, event)
        break
      }

      case "transfer.created": {
        const transfer = event.data.object as Stripe.Transfer;
        await handleTransferCreated(transfer, event.livemode);
        break;
      }

      case "account.updated": {
        const account = event.data.object as Stripe.Account;
        await handleStripeAccountUpdated(createAdminClient(), account);
        break;
      }

      case 'payout.paid':
      case 'payout.failed': {
        // Connected-account payout events are handled on the dedicated Connect endpoint.
        break
      }

      default:
        console.log(`[Stripe Webhook] Unhandled event type: ${event.type}`);
    }
    if (claimedSettlementEvent) await completeStripeEvent(event.id, 'processed')
  } catch (err) {
    console.error(`[Stripe Webhook] Handler error for ${event.type}:`, err);
    return NextResponse.json({ error: "Webhook handler failed" }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}

async function resolveHeldOrderPilotIdentity(
  db: ReturnType<typeof createAdminClient>,
  orderId?: string,
  metadataSellerId?: string,
) {
  if (!orderId) return []
  const { data: order, error } = await db.from('orders')
    .select('seller_id, amount')
    .eq('id', orderId)
    .maybeSingle()
  if (error) throw error
  if (!order || (metadataSellerId && metadataSellerId !== order.seller_id)) return []
  return [{ sellerId: order.seller_id as string | null, amountCents: Number(order.amount) }]
}

type HeldPayoutExtensionOrderContext = {
  orderType: 'product_basket' | 'custom'
  sellerIds: Array<string | null>
  buyerId: string
  currency: string
  totalAmountCents: number
}

async function resolveHeldPayoutExtensionOrderContext(
  db: ReturnType<typeof createAdminClient>,
  orderId?: string,
): Promise<HeldPayoutExtensionOrderContext | null> {
  if (!orderId) return null
  const { data: order, error } = await db.from('orders')
    .select('type, buyer_id, seller_id, amount, payment_amount_cents, currency, title, notes, custom_order_accepted_at, custom_order_terms_snapshot')
    .eq('id', orderId)
    .maybeSingle()
  if (error) throw error
  if (!order || !['product_basket', 'custom'].includes(String(order.type))) return null

  if (order.type === 'product_basket') {
    const { data: lines, error: linesError } = await db.from('order_items')
      .select('seller_id, subtotal_cents, buyer_fee_cents')
      .eq('order_id', orderId)
    if (linesError) throw linesError
    if (!lines?.length) throw new Error('Held-payout basket has no persisted order lines')
    const totalAmountCents = Number(order.payment_amount_cents ?? order.amount)
    const persistedTotal = lines.reduce((sum, line) => {
      const subtotal = Number(line.subtotal_cents)
      const buyerFee = Number(line.buyer_fee_cents ?? 0)
      if (!Number.isSafeInteger(subtotal) || subtotal <= 0 || !Number.isSafeInteger(buyerFee) || buyerFee < 0) {
        throw new Error('Held-payout basket contains an invalid persisted line amount')
      }
      return sum + subtotal + buyerFee
    }, 0)
    if (!Number.isSafeInteger(totalAmountCents) || totalAmountCents <= 0
      || !Number.isSafeInteger(persistedTotal) || persistedTotal !== totalAmountCents
      || Number(order.amount) !== totalAmountCents) {
      throw new Error('Held-payout basket total does not match its persisted line snapshots')
    }
    return {
      orderType: 'product_basket',
      sellerIds: lines.map(line => line.seller_id as string | null),
      buyerId: String(order.buyer_id),
      currency: String(order.currency ?? '').toLowerCase(),
      totalAmountCents,
    }
  }

  const totalAmountCents = customOrderAmountCents(order.amount as number | string, order.currency as string | null)
  const paymentAmountCents = Number(order.payment_amount_cents)
  if (totalAmountCents === null
    || !Number.isSafeInteger(totalAmountCents)
    || totalAmountCents <= 0
    || !Number.isSafeInteger(paymentAmountCents)
    || paymentAmountCents !== totalAmountCents
    || !order.custom_order_accepted_at
    || !order.custom_order_terms_snapshot
    || !customOrderTermsMatch(
      order.custom_order_terms_snapshot as CustomOrderTermsSnapshot,
      {
        id: orderId,
        buyer_id: String(order.buyer_id),
        seller_id: order.seller_id as string | null,
        title: String(order.title ?? ''),
        notes: order.notes as string | null,
        amount: order.amount as number | string,
        currency: order.currency as string | null,
      },
      totalAmountCents,
      order.custom_order_accepted_at as string,
    )) {
    throw new Error('Held-payout custom order has an invalid persisted total')
  }
  return {
    orderType: 'custom',
    sellerIds: [order.seller_id as string | null],
    buyerId: String(order.buyer_id),
    currency: String(order.currency ?? '').toLowerCase(),
    totalAmountCents,
  }
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  console.log("[Stripe Webhook] Checkout completed:", {
    sessionId: session.id,
    type: session.metadata?.type,
    amountTotal: session.amount_total,
  });

  const type = session.metadata?.type;

  // Ad funding is settled only from the signature-verified Checkout Session;
  // the ad funding RPC validates and idempotently credits the stored intent.
  if (type === FREETRUST_AD_FUNDING_TYPE) {
    const handled = await handleAdFundingCheckoutSession(createAdminClient(), session);
    if (!handled) throw new Error('Ad funding Checkout was not consumed');
    return;
  }

  // Held marketplace payments are finalized only by the PaymentIntent event,
  // keeping the Checkout Session and Charge events from double-processing it.
  if (session.metadata?.flow === 'held_payout') return

  // ── Founder Investment payment confirmed ──────────────────────────────────
  if (type === 'founder_investment') {
    await handleFounderInvestment(session);
    return;
  }

  // ── Community membership payment confirmed ────────────────────────────────
  if (type === 'community_membership') {
    const community_id = session.metadata?.community_id;
    const user_id = session.metadata?.user_id;

    if (!community_id || !user_id) {
      console.error('[Webhook] community_membership missing metadata', session.metadata);
      return;
    }

    try {
      const supabase = createAdminClient();

      // 1. Upsert community_members row (idempotent — safe on retry)
      const { error: memberError } = await supabase
        .from('community_members')
        .upsert(
          { community_id, user_id, role: 'member', tier: 'paid' },
          { onConflict: 'community_id,user_id', ignoreDuplicates: false }
        );

      if (memberError) {
        console.error('[Webhook] Failed to insert community member:', memberError);
      } else {
        console.log(`[Webhook] Community member inserted: user=${user_id} community=${community_id}`);
      }

      // 2. Get community owner for fee recording
      const { data: community, error: commErr } = await supabase
        .from('communities')
        .select('owner_id, name')
        .eq('id', community_id)
        .single();

      if (commErr || !community) {
        console.error('[Webhook] Could not find community for fee:', community_id);
        return;
      }

      // 3. Record 5% platform fee in trust_ledger (against owner)
      //    amount_total is in pence; fee = 5%
      const amountTotal = session.amount_total ?? 0;
      const platformFee = Math.floor(amountTotal * 0.05);

      if (platformFee > 0) {
        const { error: feeError } = await supabase.rpc('issue_trust', {
          p_user_id: community.owner_id,
          p_amount: -platformFee,
          p_type: 'platform_fee',
          p_ref: community_id,
          p_desc: `FreeTrust 5% platform fee — ${community.name} paid membership`,
        });

        if (feeError) {
          console.warn('[Webhook] Trust ledger fee record failed:', feeError);
        } else {
          console.log(`[Webhook] Platform fee recorded: ${platformFee}p against owner=${community.owner_id}`);
        }
      }
    } catch (err) {
      console.error('[Webhook] community_membership handler error:', err);
    }
    return;
  }

  // ── Wallet top-up ─────────────────────────────────────────────────────────
  if (type === 'wallet_topup') {
    const userId = session.metadata?.user_id
    const depositId = session.metadata?.deposit_id
    const amountCents = parseInt(session.metadata?.amount_cents ?? '0', 10)

    if (!userId || !depositId || !amountCents) {
      console.error('[Webhook] wallet_topup missing metadata', session.metadata)
      return
    }

    try {
      const supabase = createAdminClient()

      // Mark deposit as completed
      await supabase
        .from('money_deposits')
        .update({
          status: 'completed',
          stripe_payment_intent: typeof session.payment_intent === 'string'
            ? session.payment_intent : String(session.payment_intent ?? ''),
          updated_at: new Date().toISOString(),
        })
        .eq('id', depositId)

      // money_deposits table is the source of truth for top-ups — no orders row needed

      // Send notification
      await supabase.from('notifications').insert({
        user_id: userId,
        type: 'wallet',
        title: '💰 Funds added!',
        body: `€${(amountCents / 100).toFixed(2)} has been added to your FreeTrust wallet.`,
        link: '/wallet',
      })

      // Send transactional confirmation email (ignores preferences — payment receipt)
      sendEmail({
        type: 'wallet_topup',
        userId,
        payload: { amount: amountCents / 100 },
      }).catch(() => {})

      console.log(`[Webhook] Wallet top-up complete: user=${userId} amount=€${amountCents / 100}`)
    } catch (err) {
      console.error('[Webhook] wallet_topup handler error:', err)
    }
    return
  }

  // Keep legacy FitPlan top-up settlement so any checkout already started
  // before retirement still credits the member's Trust Coin balance.
  if (type === 'fitplan_topup' || session.metadata?.reason === 'fitplan_topup') {
    await handleFitPlanTopup(session)
    return
  }

  // ── Standard escrow checkout (services / products) ────────────────────────
  const orderId = session.metadata?.order_id;
  if (!orderId) {
    console.log('[Stripe Webhook] No order_id in session metadata, skipping DB update');
    return;
  }

  try {
    const supabase = createAdminClient();

    // Update order status to `paid` (funds held in escrow on the
    // platform account via capture_method: 'manual') and store the
    // PaymentIntent id on both the legacy `stripe_payment_intent`
    // column and the canonical `stripe_payment_intent_id` so
    // release_payment can read either.
    //
    // Status semantics:
    //   pending / pending_escrow — checkout session created, buyer
    //     hasn't paid yet
    //   paid — buyer confirmed, PaymentIntent is in requires_capture;
    //     funds held on the platform until release or cancellation
    //   in_progress — seller started work (optional intermediate)
    //   delivered — seller marked the work delivered
    //   completed — buyer released payment; funds captured + transferred
    //   cancelled — order cancelled, PaymentIntent cancelled, no charge
    const piId = typeof session.payment_intent === 'string'
      ? session.payment_intent
      : String(session.payment_intent ?? '')
    const { data: newlyPaidOrder, error: updateError } = await supabase
      .from('orders')
      .update({
        status: 'paid',
        stripe_payment_intent:    piId,
        stripe_payment_intent_id: piId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', orderId)
      .in('status', ['pending', 'pending_escrow'])
      .select('seller_id, title, payment_amount_cents, amount, currency')
      .maybeSingle();

    if (updateError) {
      console.error('[Stripe Webhook] Failed to update order status:', updateError);
      return;
    }

    // Fetch order to issue trust reward to buyer + get listing_id for delivery deadline.
    // The TrustCoin discount remains `reserved` here because this checkout uses
    // manual capture: the card is authorised, but the buyer may still cancel
    // before escrow release and receive the TrustCoin back.
    const { data: order } = await supabase
      .from('orders')
      .select('buyer_id, title, listing_id')
      .eq('id', orderId)
      .single();

    // Notify the seller only on the first transition into paid. Stripe can
    // retry webhook deliveries; the conditional update above prevents duplicate
    // order-received emails and avoids moving a later order state backwards.
    if (newlyPaidOrder?.seller_id) {
      const chargedCents = Number(newlyPaidOrder.payment_amount_cents ?? newlyPaidOrder.amount ?? 0)
      const emailResult = await sendEmail({
        type: 'order_placed',
        userId: newlyPaidOrder.seller_id,
        payload: {
          orderTitle: newlyPaidOrder.title ?? 'Marketplace order',
          amount: chargedCents / 100,
          orderId,
          recipientRole: 'seller',
          currency: newlyPaidOrder.currency ?? 'EUR',
        },
      })
      if (!emailResult.sent) console.warn('[Stripe Webhook] Seller order email not sent:', emailResult.reason)
    }

    // Set expected_delivery_at from listing.delivery_days (non-blocking)
    if (order?.listing_id) {
      supabase
        .from('listings')
        .select('delivery_days')
        .eq('id', order.listing_id)
        .single()
        .then(({ data: listing }) => {
          if (listing?.delivery_days) {
            const expectedDate = new Date()
            expectedDate.setDate(expectedDate.getDate() + listing.delivery_days)
            supabase
              .from('orders')
              .update({ expected_delivery_at: expectedDate.toISOString() })
              .eq('id', orderId)
              .then(() => {})
          }
        })
    }

    // Log payment confirmed to activity feed (non-blocking)
    void logActivity({
      orderId:   orderId,
      actorRole: 'system',
      eventType: 'payment_confirmed',
      title:     'Payment confirmed',
      body:      'Funds held in escrow until delivery is confirmed.',
    })

    if (order?.buyer_id) {
      // Issue ₮5 trust to buyer for making a purchase
      await supabase.rpc('issue_trust', {
        p_user_id: order.buyer_id,
        p_amount: 5,
        p_type: 'purchase_reward',
        p_ref: orderId,
        p_desc: `₮5 trust reward for purchasing: ${(order as any).title}`,
      });

      // Notify buyer
      await supabase.from('notifications').insert({
        user_id: order.buyer_id,
        type: 'order',
        title: 'Order confirmed!',
        body: `Your order for "${(order as any).title}" is confirmed. You earned ₮5 trust!`,
        link: `/orders/${orderId}`,
      });
    }
  } catch (err) {
    console.error('[Stripe Webhook] service/product checkout handler error:', err);
  }
}

async function handleCheckoutExpired(session: Stripe.Checkout.Session, eventLivemode: boolean) {
  if (session.metadata?.type === FREETRUST_AD_FUNDING_TYPE) {
    const handled = await handleAdFundingCheckoutSession(createAdminClient(), session);
    if (!handled) throw new Error('Expired ad funding Checkout was not consumed');
    return;
  }

  const orderId = session.metadata?.order_id
  if (!orderId) return

  const supabase = createAdminClient()
  if (session.metadata?.flow === 'held_payout') {
    const extensionOrder = await resolveHeldPayoutExtensionOrderContext(supabase, orderId)
    if (extensionOrder) {
      if (!isHeldPayoutExtensionEventAllowed(eventLivemode, extensionOrder.sellerIds, extensionOrder.totalAmountCents)) {
        throw new Error('Held-payout extension Checkout expiry is not authorized for this Stripe mode, seller allowlist, or aggregate cap')
      }
    } else {
      const identities = await resolveHeldOrderPilotIdentity(supabase, orderId)
      if (!isHeldPayoutEventAllowed(eventLivemode, identities)) {
        throw new Error('Held-payout Checkout expiry is not authorized for this Stripe mode or seller')
      }
    }
  }
  const { error: reverseError } = await supabase.rpc('reverse_service_discount', {
    p_order_id: orderId,
    p_reason: 'Stripe Checkout session expired before payment',
  })
  if (reverseError) {
    console.error('[Stripe Webhook] Failed to reverse expired service TrustCoin discount:', reverseError)
    throw reverseError
  }

  if (session.metadata?.flow === 'held_payout') {
    await cancelHeldOrderBeforePayment(supabase, orderId, 'Stripe Checkout session expired', { stripe_session_id: session.id })
  } else {
    const { error: orderError } = await supabase.from('orders')
      .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', orderId)
      .eq('status', 'pending_escrow')
    if (orderError) throw orderError
  }
  console.log(`[Stripe Webhook] Expired service checkout reversed: order=${orderId}`)
}

async function handleFitPlanTopup(session: Stripe.Checkout.Session) {
  const userId = session.metadata?.user_id
  const trustAmount = parseInt(session.metadata?.trust_amount ?? '0', 10)
  const amountCents = parseInt(session.metadata?.amount_cents ?? String(session.amount_total ?? 0), 10)

  if (!userId || !trustAmount || !amountCents) {
    console.error('[Webhook] fitplan_topup missing metadata', session.metadata)
    return
  }

  const supabase = createAdminClient()
  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent
    : String(session.payment_intent ?? '')

  const { data: existing } = await supabase
    .from('fitplan_topups')
    .select('id, status')
    .eq('stripe_session_id', session.id)
    .maybeSingle()

  if (existing?.status === 'completed') {
    console.log('[Webhook] FitPlan top-up already completed:', session.id)
    return
  }

  const { data: topup, error: topupError } = await supabase
    .from('fitplan_topups')
    .upsert({
      id: existing?.id,
      user_id: userId,
      stripe_session_id: session.id,
      stripe_payment_intent_id: paymentIntentId || null,
      amount_cents: amountCents,
      trust_amount: trustAmount,
      status: 'completed',
    }, { onConflict: 'stripe_session_id' })
    .select('id')
    .single()

  if (topupError) {
    console.error('[Webhook] FitPlan top-up record failed:', topupError)
    return
  }

  const { error: issueError } = await supabase.rpc('issue_trust', {
    p_user_id: userId,
    p_amount: trustAmount,
    p_type: 'fitplan_topup',
    p_ref: topup.id,
    p_desc: `FitPlan Trust Coin top-up — ₮${trustAmount}`,
  })

  if (issueError) {
    console.error('[Webhook] FitPlan Trust Coin credit failed:', issueError)
    await supabase.from('fitplan_topups').update({ status: 'failed' }).eq('id', topup.id)
    return
  }

  await supabase.from('notifications').insert({
    user_id: userId,
    type: 'wallet',
    title: '💰 Trust Coins added',
    body: `₮${trustAmount} has been added to your Trust Coin balance.`,
    link: '/wallet',
    data: { topup_id: topup.id, trust_amount: trustAmount },
  })

  console.log(`[Webhook] FitPlan top-up complete: user=${userId} trust=₮${trustAmount}`)
}

async function handlePaymentIntentSucceeded(paymentIntent: Stripe.PaymentIntent, eventLivemode: boolean) {
  const meta = paymentIntent.metadata ?? {}
  const piId = paymentIntent.id
  const amountCents = paymentIntent.amount
  const type = meta.type
  const userId = meta.user_id

  console.log("[PaymentIntent] succeeded:", { id: piId, amount: amountCents, type, userId })

  if (meta.flow === 'held_payout') {
    await handleHeldPaymentSucceeded(paymentIntent, eventLivemode)
    return
  }

  if (!type || !userId) {
    console.log("[PaymentIntent] no type/userId in metadata — skipping (not a FreeTrust pay flow)")
    return
  }

  const supabase = createAdminClient()

  // ── Phase 1C product basket: automatic multi-seller Connect transfers ─────
  if (type === 'product_basket') {
    if (!stripe) {
      console.error('[PaymentIntent] product_basket cannot transfer: Stripe is not configured')
      return
    }
    const orderId = meta.order_id
    if (!orderId) {
      console.error('[PaymentIntent] product_basket missing order_id')
      return
    }

    const latestCharge = typeof paymentIntent.latest_charge === 'string'
      ? paymentIntent.latest_charge
      : paymentIntent.latest_charge?.id

    try {
      const { data: newlyPaidBasket, error: basketOrderUpdateError } = await supabase
        .from('orders')
        .update({
          status: 'paid',
          stripe_payment_intent: piId,
          stripe_payment_intent_id: piId,
          updated_at: new Date().toISOString(),
        })
        .eq('id', orderId)
        .eq('type', 'product_basket')
        .in('status', ['pending', 'pending_escrow'])
        .select('id')
        .maybeSingle()

      if (basketOrderUpdateError) {
        console.error('[PaymentIntent] product_basket order status update failed:', basketOrderUpdateError)
        return
      }

      // A webhook retry may arrive after the paid transition but before all
      // item transfers were persisted. Resume only for this same paid basket
      // and PaymentIntent; never pay items for a cancelled/replaced order.
      if (!newlyPaidBasket) {
        const { data: existingBasket, error: existingBasketError } = await supabase
          .from('orders')
          .select('id, type, status, stripe_payment_intent_id, stripe_payment_intent')
          .eq('id', orderId)
          .maybeSingle()
        if (existingBasketError) {
          console.error('[PaymentIntent] product_basket retry state lookup failed:', existingBasketError)
          return
        }
        const recordedPaymentIntent = existingBasket?.stripe_payment_intent_id ?? existingBasket?.stripe_payment_intent
        if (existingBasket?.type !== 'product_basket' || existingBasket.status !== 'paid' || recordedPaymentIntent !== piId) {
          console.warn('[PaymentIntent] product_basket ignored: order is not paid by this PaymentIntent', { orderId, status: existingBasket?.status })
          return
        }
      }

      const { data: orderItems, error: itemErr } = await supabase
        .from('order_items')
        .select('id, seller_id, title, subtotal_cents, seller_payout_cents, stripe_transfer_id, transfer_status')
        .eq('order_id', orderId)

      if (itemErr) {
        console.error('[PaymentIntent] product_basket order_items read error:', itemErr)
        return
      }

      const items = (orderItems ?? []) as Array<{
        id: string
        seller_id: string | null
        title: string
        subtotal_cents: number
        seller_payout_cents: number
        stripe_transfer_id: string | null
        transfer_status: string
      }>

      const sellerIds = Array.from(new Set(items.map(item => item.seller_id).filter(Boolean))) as string[]
      const { data: sellers } = sellerIds.length
        ? await supabase
            .from('profiles')
            .select('id, stripe_account_id')
            .in('id', sellerIds)
        : { data: [] as Array<{ id: string; stripe_account_id: string | null }> }

      const sellerMap = new Map(((sellers ?? []) as Array<{ id: string; stripe_account_id: string | null }>).map(seller => [seller.id, seller.stripe_account_id]))
      const transferIds: string[] = []

      for (const item of items) {
        if (item.transfer_status === 'created' && item.stripe_transfer_id) {
          transferIds.push(item.stripe_transfer_id)
          continue
        }

        const destination = item.seller_id ? sellerMap.get(item.seller_id) : null
        if (!destination) {
          await supabase
            .from('order_items')
            .update({ transfer_status: 'failed', transfer_error: 'Seller Stripe account missing', updated_at: new Date().toISOString() })
            .eq('id', item.id)
          continue
        }

        try {
          const transfer = await stripe.transfers.create({
            amount: item.seller_payout_cents,
            currency: paymentIntent.currency ?? 'eur',
            destination,
            source_transaction: latestCharge,
            metadata: {
              order_id: orderId,
              order_item_id: item.id,
              buyer_id: userId,
              type: 'product_basket_item',
            },
          }, {
            // Stripe may deliver the same PaymentIntent webhook concurrently
            // or retry it after a timeout. Make each seller/item transfer
            // processor-idempotent, scoped to this exact payment attempt.
            idempotencyKey: `basket-transfer-${orderId}-${item.id}-${piId}`,
          })

          transferIds.push(transfer.id)
          await supabase
            .from('order_items')
            .update({
              stripe_transfer_id: transfer.id,
              transfer_status: 'created',
              transfer_error: null,
              updated_at: new Date().toISOString(),
            })
            .eq('id', item.id)
        } catch (transferErr) {
          const message = transferErr instanceof Error ? transferErr.message : 'Stripe transfer failed'
          console.error('[PaymentIntent] product_basket transfer error:', item.id, message)
          await supabase
            .from('order_items')
            .update({ transfer_status: 'failed', transfer_error: message, updated_at: new Date().toISOString() })
            .eq('id', item.id)
        }
      }

      if (newlyPaidBasket) {
        await sendBasketSellerOrderEmails(orderId, paymentIntent.currency ?? 'eur', items)
      }

      if (transferIds.length > 0) {
        await supabase
          .from('orders')
          .update({ stripe_transfer_id: transferIds.join(','), updated_at: new Date().toISOString() })
          .eq('id', orderId)
      }

      await supabase
        .from('basket_items')
        .delete()
        .eq('user_id', userId)
        .eq('product_type', 'community')

      await supabase.from('notifications').insert({
        user_id: userId,
        type: 'order',
        title: 'Basket order confirmed!',
        body: `Your FreeTrust product basket order (${items.length} item${items.length === 1 ? '' : 's'}) is confirmed. Retailer-saved items remain in your basket.`,
        link: `/orders/${orderId}`,
      })

      await supabase.rpc('issue_trust', {
        p_user_id: userId,
        p_amount: 5,
        p_type: 'purchase_reward',
        p_ref: orderId,
        p_desc: '₮5 trust reward for FreeTrust product basket purchase',
      })

      console.log(`[PaymentIntent] product_basket complete: user=${userId} order=${orderId} transfers=${transferIds.length}`)
    } catch (err) {
      console.error('[PaymentIntent] product_basket handler error:', err)
    }
    return
  }

  // ── Wallet top-up (Apple/Google Pay path) ────────────────────────────────
  if (type === 'wallet_topup') {
    try {
      // Create a completed deposit record (bypasses the Checkout Session deposit row)
      const { data: deposit, error: depErr } = await supabase
        .from('money_deposits')
        .insert({
          user_id: userId,
          amount_cents: amountCents,
          currency: (paymentIntent.currency ?? 'eur').toLowerCase(),
          status: 'completed',
          stripe_payment_intent: piId,
          updated_at: new Date().toISOString(),
        })
        .select('id')
        .single()

      if (depErr) {
        console.error('[PaymentIntent] wallet_topup deposit insert error:', depErr)
      } else {
        console.log(`[PaymentIntent] wallet_topup deposit created: ${deposit?.id}`)
      }

      // Notify user
      await supabase.from('notifications').insert({
        user_id: userId,
        type: 'wallet',
        title: '💰 Funds added!',
        body: `€${(amountCents / 100).toFixed(2)} has been added to your FreeTrust wallet.`,
        link: '/wallet',
      })

      // Send email receipt (non-blocking)
      sendEmail({
        type: 'wallet_topup',
        userId,
        payload: { amount: amountCents / 100 },
      }).catch(() => {})

      console.log(`[PaymentIntent] wallet_topup complete: user=${userId} amount=€${(amountCents / 100).toFixed(2)}`)
    } catch (err) {
      console.error('[PaymentIntent] wallet_topup handler error:', err)
    }
    return
  }

  // ── Event ticket purchase (Apple/Google Pay path) ─────────────────────────
  if (type === 'event_ticket') {
    const eventId = meta.event_id
    if (!eventId) {
      console.error('[PaymentIntent] event_ticket missing event_id')
      return
    }

    try {
      // Fetch event details
      const { data: event } = await supabase
        .from('events')
        .select('title, creator_id, price, capacity, attendee_count')
        .eq('id', eventId)
        .single()

      if (!event) {
        console.error('[PaymentIntent] event_ticket: event not found', eventId)
        return
      }

      // Create order for ticket
      const { data: order, error: orderErr } = await supabase
        .from('orders')
        .insert({
          buyer_id: userId,
          seller_id: event.creator_id ?? userId,
          listing_id: null,
          title: event.title,
          amount: amountCents,
          status: 'paid',
          stripe_payment_intent: piId,
          stripe_payment_intent_id: piId,
          type: 'event_ticket',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .select('id')
        .single()

      if (orderErr) {
        console.error('[PaymentIntent] event_ticket order insert error:', orderErr)
      }

      // Increment attendee_count
      await supabase
        .from('events')
        .update({ attendee_count: (event.attendee_count ?? 0) + 1 })
        .eq('id', eventId)

      // Notify buyer
      await supabase.from('notifications').insert({
        user_id: userId,
        type: 'order',
        title: '🎟️ Ticket confirmed!',
        body: `Your ticket for "${event.title}" has been confirmed.`,
        link: order?.id ? `/orders/${order.id}` : '/orders',
      })

      // Issue ₮5 trust reward to buyer
      await supabase.rpc('issue_trust', {
        p_user_id: userId,
        p_amount: 5,
        p_type: 'purchase_reward',
        p_ref: order?.id ?? piId,
        p_desc: `₮5 trust reward for purchasing ticket: ${event.title}`,
      })

      console.log(`[PaymentIntent] event_ticket complete: user=${userId} event=${eventId} order=${order?.id}`)
    } catch (err) {
      console.error('[PaymentIntent] event_ticket handler error:', err)
    }
    return
  }

  // ── Product purchase (Apple/Google Pay path) ──────────────────────────────
  if (type === 'product_purchase') {
    const listingId = meta.listing_id
    if (!listingId) {
      console.error('[PaymentIntent] product_purchase missing listing_id')
      return
    }

    try {
      // Fetch listing details
      const { data: listing } = await supabase
        .from('listings')
        .select('title, seller_id, delivery_days')
        .eq('id', listingId)
        .single()

      if (!listing) {
        console.error('[PaymentIntent] product_purchase: listing not found', listingId)
        return
      }

      const expectedDeliveryAt = listing.delivery_days
        ? new Date(Date.now() + listing.delivery_days * 86400000).toISOString()
        : null

      const { data: order, error: orderErr } = await supabase
        .from('orders')
        .insert({
          buyer_id: userId,
          seller_id: listing.seller_id,
           listing_id: listingId,
          title: listing.title,
          amount: amountCents,
          status: 'paid',
          stripe_payment_intent: piId,
          stripe_payment_intent_id: piId,
          type: 'product',
          expected_delivery_at: expectedDeliveryAt,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .select('id')
        .single()

      if (orderErr) {
        console.error('[PaymentIntent] product_purchase order insert error:', orderErr)
        return
      }

      // Log activity
      void logActivity({
        orderId: order!.id,
        actorRole: 'system',
        eventType: 'payment_confirmed',
        title: 'Payment confirmed',
        body: 'Funds held in escrow until delivery is confirmed.',
      })

      // Notify buyer
      await supabase.from('notifications').insert({
        user_id: userId,
        type: 'order',
        title: 'Order confirmed!',
        body: `Your order for "${listing.title}" is confirmed. You earned ₮5 trust!`,
        link: `/orders/${order!.id}`,
      })

      // Issue ₮5 trust reward
      await supabase.rpc('issue_trust', {
        p_user_id: userId,
        p_amount: 5,
        p_type: 'purchase_reward',
        p_ref: order!.id,
        p_desc: `₮5 trust reward for purchasing: ${listing.title}`,
      })

      console.log(`[PaymentIntent] product_purchase complete: user=${userId} listing=${listingId} order=${order!.id}`)
    } catch (err) {
      console.error('[PaymentIntent] product_purchase handler error:', err)
    }
    return
  }

  // ── Service purchase (Apple/Google Pay path) ──────────────────────────────
  if (type === 'service_purchase') {
    const serviceId = meta.service_id
    if (!serviceId) {
      console.error('[PaymentIntent] service_purchase missing service_id')
      return
    }

    try {
      const { data: listing } = await supabase
        .from('listings')
        .select('title, seller_id, delivery_days')
        .eq('id', serviceId)
        .single()

      if (!listing) {
        console.error('[PaymentIntent] service_purchase: listing not found', serviceId)
        return
      }

      const packageName = typeof meta.package_name === 'string' ? meta.package_name.trim() : ''
      const orderTitle = packageName ? `${listing.title} — ${packageName}` : listing.title

      const expectedDeliveryAt = listing.delivery_days
        ? new Date(Date.now() + listing.delivery_days * 86400000).toISOString()
        : null

      const { data: order, error: orderErr } = await supabase
        .from('orders')
        .insert({
          buyer_id: userId,
          seller_id: listing.seller_id,
           listing_id: serviceId,
          title: orderTitle,
          amount: amountCents,
          status: 'paid',
          stripe_payment_intent: piId,
          stripe_payment_intent_id: piId,
          type: 'service',
          expected_delivery_at: expectedDeliveryAt,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .select('id')
        .single()

      if (orderErr) {
        console.error('[PaymentIntent] service_purchase order insert error:', orderErr)
        return
      }

      void logActivity({
        orderId: order!.id,
        actorRole: 'system',
        eventType: 'payment_confirmed',
        title: 'Payment confirmed',
        body: 'Funds held in escrow until delivery is confirmed.',
      })

      await supabase.from('notifications').insert({
        user_id: userId,
        type: 'order',
        title: 'Service order confirmed!',
        body: `Your order for "${listing.title}" is confirmed. You earned ₮5 trust!`,
        link: `/orders/${order!.id}`,
      })

      await supabase.rpc('issue_trust', {
        p_user_id: userId,
        p_amount: 5,
        p_type: 'purchase_reward',
        p_ref: order!.id,
        p_desc: `₮5 trust reward for purchasing service: ${listing.title}`,
      })

      console.log(`[PaymentIntent] service_purchase complete: user=${userId} service=${serviceId} order=${order!.id}`)
    } catch (err) {
      console.error('[PaymentIntent] service_purchase handler error:', err)
    }
    return
  }

  // ── Cart checkout (Apple/Google Pay path) ─────────────────────────────────
  if (type === 'cart_checkout') {
    // Cart items were client-side only; create a single consolidated cart order
    const itemCount = parseInt(meta.item_count ?? '1', 10)

    try {
      const { data: order, error: orderErr } = await supabase
        .from('orders')
        .insert({
          buyer_id: userId,
          seller_id: userId, // platform handles multi-seller cart
          listing_id: null,
          title: `Cart order (${itemCount} item${itemCount !== 1 ? 's' : ''})`,
          amount: amountCents,
          status: 'paid',
          stripe_payment_intent: piId,
          stripe_payment_intent_id: piId,
          type: 'cart',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .select('id')
        .single()

      if (orderErr) {
        console.error('[PaymentIntent] cart_checkout order insert error:', orderErr)
        return
      }

      await supabase.from('notifications').insert({
        user_id: userId,
        type: 'order',
        title: 'Cart order confirmed!',
        body: `Your cart order (${itemCount} item${itemCount !== 1 ? 's' : ''}) is confirmed. You earned ₮5 trust!`,
        link: `/orders/${order!.id}`,
      })

      await supabase.rpc('issue_trust', {
        p_user_id: userId,
        p_amount: 5,
        p_type: 'purchase_reward',
        p_ref: order!.id,
        p_desc: `₮5 trust reward for cart purchase`,
      })

      console.log(`[PaymentIntent] cart_checkout complete: user=${userId} items=${itemCount} order=${order!.id}`)
    } catch (err) {
      console.error('[PaymentIntent] cart_checkout handler error:', err)
    }
    return
  }

  console.log(`[PaymentIntent] unhandled type="${type}" — no action taken`)
}

async function handleHeldPaymentSucceeded(paymentIntent: Stripe.PaymentIntent, eventLivemode: boolean) {
  if (!stripe) throw new Error('Payments are not configured')
  const orderId = paymentIntent.metadata?.order_id
  if (!orderId) throw new Error('Held-payout PaymentIntent is missing order_id')
  const db = createAdminClient()
  const { data: order, error: orderError } = await db.from('orders')
    .select('id, buyer_id, seller_id, title, amount, payment_amount_cents, item_subtotal_cents, buyer_fee_cents, seller_fee_cents, seller_payout_cents, buyer_fee_rate_bps, seller_fee_rate_bps, fee_policy_version, type, status, stripe_payment_intent_id, stripe_payment_intent, listing_id, custom_order_accepted_at, custom_order_terms_snapshot')
    .eq('id', orderId).maybeSingle()
  if (orderError || !order) throw new Error(orderError?.message ?? 'Held-payout order was not found')
  const isExtensionOrder = order.type === 'product_basket' || order.type === 'custom'
  const extensionContext = isExtensionOrder ? await resolveHeldPayoutExtensionOrderContext(db, orderId) : null
  if (isExtensionOrder) {
    if (!extensionContext || paymentIntent.metadata?.type !== extensionContext.orderType) {
      throw new Error('Held-payout PaymentIntent type does not match the persisted extension order')
    }
    if (!isHeldPayoutExtensionEventAllowed(eventLivemode, extensionContext.sellerIds, extensionContext.totalAmountCents)) {
      throw new Error('Held-payout extension PaymentIntent is not authorized for this Stripe mode, seller allowlist, or aggregate cap')
    }
    if (order.type === 'custom' && (!order.custom_order_accepted_at || !order.custom_order_terms_snapshot)) {
      throw new Error('Custom-order payment is not backed by an accepted immutable terms snapshot')
    }
    if (paymentIntent.currency.toLowerCase() !== extensionContext.currency
      || paymentIntent.metadata?.buyer_id !== extensionContext.buyerId
      || (extensionContext.orderType === 'custom' && paymentIntent.metadata?.seller_id !== extensionContext.sellerIds[0])) {
      throw new Error('Held-payout PaymentIntent buyer, seller, or currency does not match the persisted order')
    }
  } else {
    const identities = [
      { sellerId: order.seller_id as string | null, amountCents: Number(order.amount) },
      { sellerId: order.seller_id as string | null, amountCents: paymentIntent.amount },
    ]
    if (!isHeldPayoutEventAllowed(eventLivemode, identities)) {
      throw new Error('Held-payout PaymentIntent is not authorized for this Stripe mode, seller, or order cap')
    }
  }
  const savedIntent = order.stripe_payment_intent_id ?? order.stripe_payment_intent
  if (savedIntent && savedIntent !== paymentIntent.id) throw new Error('PaymentIntent does not match the order')
  const alreadyPaidStatuses = ['paid_held', 'delivered', 'release_pending', 'released', 'disputed', 'refund_pending', 'refunded', 'chargeback_open', 'payout_failed']
  const alreadyPaid = alreadyPaidStatuses.includes(order.status)
  if (!['awaiting_payment', 'payment_failed'].includes(order.status) && (!isExtensionOrder || !alreadyPaid)) {
    throw new Error(`Held-payout order cannot be paid from status ${order.status}`)
  }

  const expectedAmount = extensionContext?.totalAmountCents
    ?? Number(order.payment_amount_cents ?? order.amount ?? 0)
  if (!Number.isSafeInteger(paymentIntent.amount) || paymentIntent.amount !== expectedAmount) {
    throw new Error(`Held-payout amount mismatch for order ${orderId}`)
  }
  const chargeId = typeof paymentIntent.latest_charge === 'string' ? paymentIntent.latest_charge : paymentIntent.latest_charge?.id
  if (!chargeId) throw new Error('Held-payout PaymentIntent has no source charge')

  const feeSnapshot = readPersistedMarketplaceFeeSnapshot(order as unknown as Record<string, unknown>)
  if (paymentIntent.metadata?.fee_policy_version && !feeSnapshot) {
    throw new Error('Held-payout fee metadata is not backed by a persisted order snapshot')
  }
  let grossAmountCents: number
  let buyerFeeCents: number
  let sellerFeeCents: number
  let sellerPayoutCents: number
  if (feeSnapshot) {
    if (paymentIntent.amount !== feeSnapshot.buyerTotalCents) {
      throw new Error('Held-payout PaymentIntent amount does not match the persisted fee snapshot')
    }
    const metadataAmounts: Array<[string, number]> = [
      ['item_subtotal_cents', feeSnapshot.itemSubtotalCents],
      ['buyer_fee_cents', feeSnapshot.buyerFeeCents],
      ['seller_fee_cents', feeSnapshot.sellerFeeCents],
      ['fee_pence', feeSnapshot.sellerFeeCents],
      ['payout_pence', feeSnapshot.sellerPayoutCents],
      ['total_cents', feeSnapshot.buyerTotalCents],
    ]
    for (const [key, expected] of metadataAmounts) {
      const value = paymentIntent.metadata?.[key]
      if (value !== undefined && (!Number.isSafeInteger(Number(value)) || Number(value) !== expected)) {
        throw new Error(`Held-payout ${key} metadata does not match the persisted fee snapshot`)
      }
    }
    grossAmountCents = feeSnapshot.itemSubtotalCents
    buyerFeeCents = feeSnapshot.buyerFeeCents
    sellerFeeCents = feeSnapshot.sellerFeeCents
    sellerPayoutCents = feeSnapshot.sellerPayoutCents
  } else {
    // Existing in-flight orders predate the two-sided fee policy. Their
    // charge amount and checkout fee metadata remain the authoritative legacy
    // snapshot; never retroactively add a buyer fee during webhook handling.
    grossAmountCents = paymentIntent.amount
    buyerFeeCents = 0
    sellerFeeCents = Number(paymentIntent.metadata?.fee_pence
      ?? Math.round(grossAmountCents * (['service', 'custom'].includes(order.type) ? 0.08 : 0.05)))
    sellerPayoutCents = grossAmountCents - sellerFeeCents
  }
  if (![grossAmountCents, buyerFeeCents, sellerFeeCents, sellerPayoutCents].every(Number.isSafeInteger)
    || grossAmountCents <= 0 || buyerFeeCents < 0 || sellerFeeCents < 0
    || sellerFeeCents >= grossAmountCents || sellerPayoutCents !== grossAmountCents - sellerFeeCents) {
    throw new Error('Held-payout persisted gross, buyer fee, seller fee, or seller payout is invalid')
  }

  if (order.type === 'product_basket') {
    const { data: orderItems, error: itemError } = await db.from('order_items')
      .select('id, seller_id, title, subtotal_cents, platform_fee_cents, seller_fee_cents, buyer_fee_cents, buyer_fee_rate_bps, seller_fee_rate_bps, fee_policy_version, seller_payout_cents, stripe_transfer_id, transfer_status')
      .eq('order_id', orderId)
      .order('created_at', { ascending: true })
    if (itemError) throw itemError
    if (!orderItems?.length || !extensionContext) throw new Error('Held-payout basket has no order lines to settle')

    if (feeSnapshot) {
      let subtotalTotal = 0
      let buyerFeeTotal = 0
      let sellerFeeTotal = 0
      let sellerPayoutTotal = 0
      for (const item of orderItems) {
        const subtotal = Number(item.subtotal_cents)
        const buyerFee = Number(item.buyer_fee_cents ?? 0)
        const sellerFee = Number(item.seller_fee_cents)
        const expectedSellerFee = calculateFeeCentsAtRate(subtotal, MARKETPLACE_FEE_POLICY.sellerRateBps)
        if (!Number.isSafeInteger(subtotal) || subtotal <= 0
          || !Number.isSafeInteger(buyerFee) || buyerFee < 0
          || !Number.isSafeInteger(sellerFee) || sellerFee < 0
          || expectedSellerFee === null || sellerFee !== expectedSellerFee
          || Number(item.platform_fee_cents) !== sellerFee
          || Number(item.seller_payout_cents) !== subtotal - sellerFee
          || Number(item.buyer_fee_rate_bps) !== MARKETPLACE_FEE_POLICY.buyerRateBps
          || Number(item.seller_fee_rate_bps) !== MARKETPLACE_FEE_POLICY.sellerRateBps
          || item.fee_policy_version !== MARKETPLACE_FEE_POLICY.version) {
          throw new Error(`Held-payout basket line ${item.id} does not match its immutable marketplace fee snapshot`)
        }
        subtotalTotal += subtotal
        buyerFeeTotal += buyerFee
        sellerFeeTotal += sellerFee
        sellerPayoutTotal += Number(item.seller_payout_cents)
      }
      if (![subtotalTotal, buyerFeeTotal, sellerFeeTotal, sellerPayoutTotal].every(Number.isSafeInteger)
        || subtotalTotal !== feeSnapshot.itemSubtotalCents
        || buyerFeeTotal !== feeSnapshot.buyerFeeCents
        || sellerFeeTotal !== feeSnapshot.sellerFeeCents
        || sellerPayoutTotal !== feeSnapshot.sellerPayoutCents) {
        throw new Error('Held-payout basket line snapshots do not reconcile to the persisted order fee snapshot')
      }
    }

    const sellerIds = Array.from(new Set(orderItems.map(item => item.seller_id).filter((id): id is string => typeof id === 'string')))
    const expectedSellerIds = new Set(extensionContext.sellerIds)
    if (sellerIds.length !== expectedSellerIds.size || sellerIds.some(id => !expectedSellerIds.has(id))) {
      throw new Error('Held-payout basket seller identity set is incomplete')
    }
    const { data: sellers, error: sellerError } = await db.from('profiles')
      .select('id, stripe_account_id')
      .in('id', sellerIds)
    if (sellerError) throw sellerError
    const sellerById = new Map((sellers ?? []).map(seller => [seller.id, seller.stripe_account_id as string | null]))
    for (const sellerId of sellerIds) {
      if (!sellerById.get(sellerId)) throw new Error(`Held-payout basket seller ${sellerId} has no connected Stripe account`)
    }

    let allManualPayoutSchedulesReady = true
    for (const sellerId of sellerIds) {
      const accountId = sellerById.get(sellerId)!
      if (!await verifyManualPayoutSchedule(stripe, accountId)) allManualPayoutSchedulesReady = false
    }
    if (!allManualPayoutSchedulesReady) {
      for (const item of orderItems) {
        const sellerId = item.seller_id as string | null
        const accountId = sellerId ? sellerById.get(sellerId) : null
        const gross = Number(item.subtotal_cents)
        const platformFee = Number(item.platform_fee_cents)
        if (!sellerId || !accountId || !Number.isSafeInteger(gross) || gross <= 0
          || !Number.isSafeInteger(platformFee) || platformFee < 0 || platformFee >= gross) {
          throw new Error(`Held-payout basket line ${item.id} has invalid seller or fee data`)
        }
        await recordHeldPaymentAwaitingPayoutSetup({
          db, orderId, orderLineId: item.id, sellerId, stripeAccountId: accountId, chargeId,
          grossAmountCents: gross, buyerFeeCents: Number(item.buyer_fee_cents ?? 0),
          platformFeeCents: platformFee, currency: paymentIntent.currency ?? 'eur',
        })
        const { error: itemUpdateError } = await db.from('order_items').update({
          stripe_transfer_id: null,
          transfer_status: 'failed',
          transfer_error: 'Seller is not configured for manual payouts',
          updated_at: new Date().toISOString(),
        }).eq('id', item.id)
        if (itemUpdateError) throw itemUpdateError
      }
      const { data: failedOrder, error: failedOrderError } = await db.from('orders').update({
        status: 'payout_failed', stripe_payment_intent: paymentIntent.id,
        stripe_payment_intent_id: paymentIntent.id, updated_at: new Date().toISOString(),
      }).eq('id', orderId).in('status', ['awaiting_payment', 'payment_failed', 'payout_failed']).select('id').maybeSingle()
      if (failedOrderError) throw failedOrderError
      if (failedOrder) await writeSettlementAudit(db, {
        who: 'system', what: 'basket_payment_waiting_for_payout_setup', orderId,
        beforeState: order.status, afterState: 'payout_failed', metadata: { payment_intent_id: paymentIntent.id, line_count: orderItems.length },
      })
      return
    }

    for (const item of orderItems) {
      const sellerId = item.seller_id as string | null
      const accountId = sellerId ? sellerById.get(sellerId) : null
      const gross = Number(item.subtotal_cents)
      const platformFee = Number(item.platform_fee_cents)
      const buyerFee = Number(item.buyer_fee_cents ?? 0)
      const sellerPayout = Number(item.seller_payout_cents)
      if (!sellerId || !accountId || !Number.isSafeInteger(gross) || gross <= 0
        || !Number.isSafeInteger(platformFee) || platformFee < 0 || platformFee >= gross
        || !Number.isSafeInteger(buyerFee) || buyerFee < 0
        || sellerPayout !== gross - platformFee) {
        throw new Error(`Held-payout basket line ${item.id} has invalid persisted amount data`)
      }
      const ledger = await createHeldTransfer({
        stripe, db, orderId, orderLineId: item.id, sellerId, stripeAccountId: accountId,
        chargeId, grossAmountCents: gross, buyerFeeCents: buyerFee,
        platformFeeCents: platformFee, currency: paymentIntent.currency ?? 'eur',
      })
      if (!ledger.transfer_id) throw new Error(`Held-payout transfer for basket line ${item.id} was not recorded`)
      const { error: itemUpdateError } = await db.from('order_items').update({
        stripe_transfer_id: ledger.transfer_id,
        transfer_status: 'created', transfer_error: null, updated_at: new Date().toISOString(),
      }).eq('id', item.id)
      if (itemUpdateError) throw itemUpdateError
    }

    const { data: transitioned, error: transitionError } = await db.from('orders').update({
      status: 'paid_held', stripe_payment_intent: paymentIntent.id,
      stripe_payment_intent_id: paymentIntent.id, updated_at: new Date().toISOString(),
    }).eq('id', orderId).in('status', ['awaiting_payment', 'payment_failed', 'payout_failed']).select('id').maybeSingle()
    if (transitionError) throw transitionError
    if (!transitioned && !alreadyPaid) {
      const { data: latestOrder, error: latestOrderError } = await db.from('orders').select('status').eq('id', orderId).maybeSingle()
      if (latestOrderError) throw latestOrderError
      if (!latestOrder || !alreadyPaidStatuses.includes(latestOrder.status)) {
        throw new Error(`Paid basket ${orderId} could not transition from ${latestOrder?.status ?? 'missing'}`)
      }
    }
    if (transitioned) {
      await sendBasketSellerOrderEmails(orderId, paymentIntent.currency ?? 'eur', orderItems)
      await db.from('basket_items').delete().eq('user_id', order.buyer_id).eq('product_type', 'community')
      await db.from('notifications').insert({
        user_id: order.buyer_id, type: 'order', title: 'Basket order confirmed!',
        body: `Your held-payout basket order (${orderItems.length} item${orderItems.length === 1 ? '' : 's'}) is confirmed. Each seller payout follows item delivery review.`,
        link: `/orders/${orderId}`,
      })
      await db.rpc('issue_trust', {
        p_user_id: order.buyer_id, p_amount: 5, p_type: 'purchase_reward', p_ref: orderId,
        p_desc: '₮5 trust reward for FreeTrust held-payout basket purchase',
      })
      await writeSettlementAudit(db, {
        who: 'system', what: 'held_basket_payment_succeeded', orderId,
        beforeState: order.status, afterState: 'paid_held', metadata: { payment_intent_id: paymentIntent.id, charge_id: chargeId, line_count: orderItems.length },
      })
    }
    return
  }

  const sellerId = order.seller_id as string | null
  if (!sellerId) throw new Error('Held-payout order has no seller')
  const { data: seller, error: sellerError } = await db.from('profiles').select('stripe_account_id').eq('id', sellerId).maybeSingle()
  if (sellerError || !seller?.stripe_account_id) throw new Error(sellerError?.message ?? 'Seller has no connected Stripe account')
  if (!await verifyManualPayoutSchedule(stripe, seller.stripe_account_id)) {
    await recordHeldPaymentAwaitingPayoutSetup({
      db, orderId, sellerId, stripeAccountId: seller.stripe_account_id, chargeId,
      grossAmountCents, buyerFeeCents, platformFeeCents: sellerFeeCents,
      currency: paymentIntent.currency ?? 'eur',
    })
    const { data: failedOrder, error: stateError } = await db.from('orders').update({
      status: 'payout_failed', stripe_payment_intent: paymentIntent.id,
      stripe_payment_intent_id: paymentIntent.id, updated_at: new Date().toISOString(),
    }).eq('id', orderId).in('status', ['awaiting_payment', 'payment_failed', 'payout_failed']).select('id').maybeSingle()
    if (stateError) throw stateError
    if (!failedOrder) throw new Error('Captured payment could not enter payout-setup reconciliation')
    await writeSettlementAudit(db, { who: 'system', what: 'payment_waiting_for_payout_setup', orderId, beforeState: order.status, afterState: 'payout_failed', metadata: { seller_id: sellerId, payment_intent_id: paymentIntent.id, charge_id: chargeId } })
    return
  }

  const ledger = await createHeldTransfer({
    stripe, db, orderId, sellerId, stripeAccountId: seller.stripe_account_id, chargeId,
    grossAmountCents, buyerFeeCents, platformFeeCents: sellerFeeCents, currency: paymentIntent.currency ?? 'eur',
  })
  if (order.type === 'service' && Number(paymentIntent.metadata?.trust_discount_tokens ?? 0) > 0) {
    const { error: discountError } = await db.rpc('confirm_service_discount', { p_order_id: orderId })
    if (discountError) throw discountError
  }
  const { data: transitioned, error: transitionError } = await db.from('orders').update({
    status: 'paid_held', updated_at: new Date().toISOString(),
  }).eq('id', orderId).in('status', ['awaiting_payment', 'payment_failed']).select('id').maybeSingle()
  if (transitionError) throw transitionError
  if (!transitioned) {
    const { data: latestOrder, error: latestOrderError } = await db.from('orders').select('status').eq('id', orderId).maybeSingle()
    if (latestOrderError) throw latestOrderError
    if (!latestOrder || (!alreadyPaid && latestOrder.status !== 'paid_held')) {
      throw new Error(`Paid held order ${orderId} could not transition from ${latestOrder?.status ?? 'missing'}`)
    }
  }
  if (!transitioned) return
  await db.from('notifications').insert({
    user_id: order.buyer_id, type: 'order', title: 'Order confirmed!',
    body: 'Your payment is confirmed and the seller balance is funded. The seller’s bank payout follows delivery review.', link: `/orders/${orderId}`,
  })
  await writeSettlementAudit(db, { who: 'system', what: 'held_payment_succeeded', orderId, beforeState: order.status, afterState: 'paid_held', metadata: { transfer_id: ledger.transfer_id, charge_id: chargeId } })
}

async function handlePaymentIntentFailed(paymentIntent: Stripe.PaymentIntent, eventLivemode: boolean) {
  console.log("[Escrow] PaymentIntent failed:", {
    id: paymentIntent.id,
    orderId: paymentIntent.metadata?.order_id,
    lastPaymentError: paymentIntent.last_payment_error?.message,
  });

  const orderId = paymentIntent.metadata?.order_id;
  if (!orderId) return;

  // Keep the Production-baseline failure path byte-for-byte in behavior for
  // non-held payments. The guarded lifecycle below is held-flow-only.
  if (paymentIntent.metadata?.flow !== 'held_payout') {
    try {
      const supabase = createAdminClient();
      await supabase
        .from('orders')
        .update({ status: 'refunded', updated_at: new Date().toISOString() })
        .eq('id', orderId);

      const { error: reverseError } = await supabase.rpc('reverse_service_discount', {
        p_order_id: orderId,
        p_reason: 'Stripe PaymentIntent failed before escrow capture',
      })
      if (reverseError) console.error('[Stripe Webhook] Failed to reverse failed-payment TrustCoin discount:', reverseError)

      const { data: order } = await supabase
        .from('orders')
        .select('buyer_id, title')
        .eq('id', orderId)
        .single();

      if (order?.buyer_id) {
        await supabase.from('notifications').insert({
          user_id: order.buyer_id,
          type: 'order',
          title: 'Payment failed',
          body: `Payment for "${(order as any).title}" failed. Please try again.`,
          link: `/orders/${orderId}`,
        });
      }
    } catch (err) {
      console.error('[Stripe Webhook] handlePaymentIntentFailed error:', err);
    }
    return
  }

  try {
    const supabase = createAdminClient();
    const { data: currentOrder, error: lookupError } = await supabase.from('orders')
      .select('status, seller_id, amount, payment_amount_cents, type').eq('id', orderId).maybeSingle()
    if (lookupError) throw lookupError
    if (!currentOrder || ['paid_held', 'delivered', 'release_pending', 'released', 'disputed', 'refund_pending', 'refunded', 'chargeback_open', 'payout_failed', 'completed', 'cancelled'].includes(currentOrder.status)) return
    // `payment_failed` is a held-flow-only lifecycle value. Keep the legacy
    // PaymentIntent path on its existing status until the feature is enabled
    // and the status-widening migration has been applied.
    const isExtensionOrder = currentOrder.type === 'product_basket' || currentOrder.type === 'custom'
    const extensionContext = paymentIntent.metadata?.flow === 'held_payout' && isExtensionOrder
      ? await resolveHeldPayoutExtensionOrderContext(supabase, orderId)
      : null
    const heldEventAllowed = paymentIntent.metadata?.flow === 'held_payout' && (isExtensionOrder
      ? Boolean(extensionContext
        && extensionContext.orderType === paymentIntent.metadata?.type
        && extensionContext.totalAmountCents === paymentIntent.amount
        && isHeldPayoutExtensionEventAllowed(eventLivemode, extensionContext.sellerIds, extensionContext.totalAmountCents))
      : isHeldPayoutEventAllowed(eventLivemode, [
        { sellerId: currentOrder.seller_id, amountCents: Number(currentOrder.amount) },
        { sellerId: currentOrder.seller_id, amountCents: paymentIntent.amount },
      ]))
    if (heldEventAllowed) {
      const { data: transitioned, error: updateError } = await supabase.from('orders')
        .update({ status: 'payment_failed', updated_at: new Date().toISOString() })
        .eq('id', orderId)
        .in('status', ['awaiting_payment', 'payment_failed'])
        .select('id')
        .maybeSingle()
      if (updateError) throw updateError
      if (transitioned) {
        await writeSettlementAudit(supabase, {
          who: 'system', what: 'held_payment_failed', orderId,
          beforeState: currentOrder.status, afterState: 'payment_failed',
          metadata: { payment_intent_id: paymentIntent.id },
        })
      }
    }

    // A PaymentIntent can recover from a failed payment attempt. Keep a
    // held-flow discount reserved until the intent is cancelled or expires,
    // otherwise a later successful retry could consume the discount twice.

    const { data: order } = await supabase
      .from('orders')
      .select('buyer_id, title')
      .eq('id', orderId)
      .single();

    if (order?.buyer_id) {
      await supabase.from('notifications').insert({
        user_id: order.buyer_id,
        type: 'order',
        title: 'Payment failed',
        body: `Payment for "${(order as any).title}" failed. Please try again.`,
        link: `/orders/${orderId}`,
      });
    }
  } catch (err) {
    console.error('[Stripe Webhook] handlePaymentIntentFailed error:', err);
    throw err
  }
}

async function handleTransferCreated(transfer: Stripe.Transfer, eventLivemode: boolean) {
  console.log("[Escrow] Transfer to seller created:", {
    id: transfer.id,
    amount: transfer.amount,
    destination: transfer.destination,
  });

  const orderId = (transfer.metadata as Record<string, string> | null)?.order_id
  if (!orderId) {
    console.log("[Escrow] Transfer has no order_id in metadata — nothing to update")
    return
  }

  try {
    const supabase = createAdminClient()

    // Fetch order for notification context
    const { data: order } = await supabase
      .from('orders')
      .select('buyer_id, seller_id, title, status, amount, payment_amount_cents, type')
      .eq('id', orderId)
      .single()

    if (!order) {
      console.error('[Escrow] Transfer: order not found', orderId)
      return
    }

    if (transfer.metadata?.flow === 'held_payout') {
      const isExtensionOrder = order.type === 'product_basket' || order.type === 'custom'
      const extensionContext = isExtensionOrder ? await resolveHeldPayoutExtensionOrderContext(supabase, orderId) : null
      const eventAllowed = isExtensionOrder
        ? Boolean(extensionContext && isHeldPayoutExtensionEventAllowed(
          eventLivemode, extensionContext.sellerIds, extensionContext.totalAmountCents,
        ))
        : isHeldPayoutEventAllowed(eventLivemode, [{
          sellerId: order.seller_id,
          amountCents: Number(order.amount),
        }])
      if (!eventAllowed) {
        throw new Error('Held-payout transfer event is not authorized for this Stripe mode or seller')
      }
      // A Connect transfer funds a seller balance; it is not proof that a bank payout completed.
      await supabase.from('settlement_ledger').update({ transfer_id: transfer.id, updated_at: new Date().toISOString() })
        .eq('order_id', orderId).eq('transfer_id', transfer.id)
      console.log(`[Stripe] Seller-balance transfer created: order=${orderId} amount=€${(transfer.amount / 100).toFixed(2)}`)
      return
    }

    // Legacy release flow: preserve the established completion and notification behavior.
    await supabase.from('orders')
      .update({ status: 'completed', updated_at: new Date().toISOString() })
      .eq('id', orderId)
    if (order.seller_id) {
      await supabase.from('notifications').insert({
        user_id: order.seller_id,
        type: 'order',
        title: '💸 Payment received!',
        body: `Payment for "${(order as any).title}" has been transferred to your Stripe account.`,
        link: `/orders/${orderId}`,
      })
    }
    if (order.buyer_id) {
      await supabase.from('notifications').insert({
        user_id: order.buyer_id,
        type: 'order',
        title: '✅ Order complete',
        body: `Your order for "${(order as any).title}" is now complete. Funds released to seller.`,
        link: `/orders/${orderId}`,
      })
    }
    console.log(`[Escrow] Transfer complete: order=${orderId} amount=€${(transfer.amount / 100).toFixed(2)}`)
  } catch (err) {
    console.error('[Escrow] handleTransferCreated error:', err)
  }
}

async function handleFounderInvestment(session: Stripe.Checkout.Session) {
  if (session.payment_status !== 'paid') {
    console.log('[Founder] Skipped — not paid:', session.id);
    return;
  }

  const meta = session.metadata ?? {};
  const userId = meta.user_id;
  const tierKey = meta.tier_key;
  const investmentAmount = meta.investment_amount_eur;
  const serviceFeeBps = meta.service_fee_bps;
  const productFeeBps = meta.product_fee_bps;
  const aiCreditsBonus = meta.ai_credits_bonus;
  const trustBonus = meta.trust_bonus;
  const monthlyRefill = meta.monthly_refill;

  if (
    !userId ||
    !tierKey ||
    !investmentAmount ||
    !serviceFeeBps ||
    !productFeeBps ||
    !aiCreditsBonus ||
    !trustBonus ||
    !monthlyRefill
  ) {
    console.error('[Founder] Missing required metadata:', session.id, meta);
    return;
  }

  const paymentIntentId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id ?? null;

  const admin = createAdminClient();
  const { data, error } = await admin.rpc('grant_founder_investment', {
    p_user_id: userId,
    p_tier: tierKey,
    p_investment_amount_eur: parseInt(investmentAmount, 10),
    p_service_fee_bps: parseInt(serviceFeeBps, 10),
    p_product_fee_bps: parseInt(productFeeBps, 10),
    p_ai_credits_bonus: parseInt(aiCreditsBonus, 10),
    p_trust_bonus: parseInt(trustBonus, 10),
    p_monthly_refill: parseInt(monthlyRefill, 10),
    p_stripe_session_id: session.id,
    p_stripe_payment_intent_id: paymentIntentId,
  });

  if (error) {
    console.error('[Founder] grant_founder_investment RPC error:', error);
    throw new Error(`Founder grant failed: ${error.message}`);
  }

  console.log('[Founder] Granted:', session.id, data);

  // Fire-and-forget — webhook must respond quickly to Stripe
  void insertNotification({
    userId,
    type: 'founder_investment',
    title: `🏅 ${tierKey.charAt(0).toUpperCase() + tierKey.slice(1)} Early Investor tier activated!`,
    body: 'Your lifetime lower fees, AI Credits, and TrustCoin bonus are live.',
    link: '/wallet',
  }).catch(e => console.error('[Founder] notification failed:', e));
}
