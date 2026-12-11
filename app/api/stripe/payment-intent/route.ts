export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import {
  isAllowedDirectPaymentIntentType,
  isDirectMarketplacePaymentIntentType,
} from '@/lib/checkout/payment-intent-policy'

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

// GET /api/stripe/payment-intent?payment_intent_id=pi_xxx
// Retrieves a PaymentIntent and returns the order summary for the success page.
export async function GET(req: NextRequest) {
  if (!stripe) return NextResponse.json({ error: 'Payments not configured' }, { status: 503 })

  const { searchParams } = new URL(req.url)
  const piId = searchParams.get('payment_intent_id')
  if (!piId) return NextResponse.json({ error: 'Missing payment_intent_id' }, { status: 400 })

  try {
    const intent = await stripe.paymentIntents.retrieve(piId)

    const amountTotal = intent.amount
    const currency = intent.currency ?? 'eur'
    const description = intent.description ?? intent.metadata?.listing_title ?? 'Order'
    const type = intent.metadata?.type ?? 'product'
    // Platform fee stored in metadata when PI was created, or derive 5% default
    const platformFeeAmount = intent.metadata?.platformFeeAmount
      ? parseInt(intent.metadata.platformFeeAmount, 10)
      : Math.round(amountTotal * 0.05)
    const platformFeeRate = intent.metadata?.platformFeeRate
      ? parseFloat(intent.metadata.platformFeeRate)
      : 5

    return NextResponse.json({
      itemName: description,
      amountTotal,
      platformFeeAmount,
      platformFeeRate,
      type,
      currency,
    })
  } catch (err) {
    console.error('[GET /api/stripe/payment-intent]', err)
    if (err instanceof Stripe.errors.StripeError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode ?? 500 })
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// POST /api/stripe/payment-intent
// Creates a PaymentIntent for use with the Payment Request Button (Apple Pay / Google Pay).
// Body: { amount_cents: number, currency?: string, description?: string, metadata?: Record<string, string> }
export async function POST(req: NextRequest) {
  if (!stripe) return NextResponse.json({ error: 'Payments not configured' }, { status: 503 })

  try {
    const authClient = await createClient()
    const { data: { user }, error: authError } = await authClient.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const body = await req.json() as {
      amount_cents: number
      currency?: string
      description?: string
      metadata?: Record<string, string>
    }

    let amountCents = Number(body.amount_cents)
    if (!amountCents || amountCents < 50) {
      return NextResponse.json({ error: 'Invalid amount (min 50 cents)' }, { status: 400 })
    }

    const currency = typeof body.currency === 'string' && body.currency.trim()
      ? body.currency.trim().toLowerCase()
      : 'eur'
    const description = body.description ?? 'FreeTrust payment'
    const submittedMetadata = body.metadata && typeof body.metadata === 'object'
      ? body.metadata
      : {}
    const type = submittedMetadata.type
    if (isDirectMarketplacePaymentIntentType(type)) {
      return NextResponse.json({
        error: 'Product and service purchases must use the fee-snapshotted marketplace checkout.',
        code: 'marketplace_checkout_required',
      }, { status: 409 })
    }
    if (!isAllowedDirectPaymentIntentType(type)) {
      return NextResponse.json({ error: 'Unsupported direct PaymentIntent type.' }, { status: 400 })
    }
    if (type === 'event_ticket'
      && (typeof submittedMetadata.event_id !== 'string' || !submittedMetadata.event_id.trim())) {
      return NextResponse.json({ error: 'Missing event_id for event ticket payment.' }, { status: 400 })
    }

    // Forward only the fields required by these two remaining UI callers.
    // In particular, client metadata cannot turn a wallet/event intent into
    // a held order, select another user's wallet, or reference a saved order.
    const safeMetadata: Record<string, string> = {}
    if (type === 'event_ticket') safeMetadata.event_id = String(submittedMetadata.event_id).trim()

    const intent = await stripe.paymentIntents.create({
      amount: amountCents,
      currency,
      description,
      metadata: {
        ...safeMetadata,
        type,
        user_id: user.id,
      },
      // Apple Pay / Google Pay come through as 'card' payment methods
      payment_method_types: ['card'],
    })

    return NextResponse.json({ client_secret: intent.client_secret })
  } catch (err) {
    console.error('[POST /api/stripe/payment-intent]', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
