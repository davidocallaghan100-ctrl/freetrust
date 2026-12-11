export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveServicePackageSelection } from '@/lib/service-packages'

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

function priceToCents(value: unknown): number | null {
  const price = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(price) && price > 0 ? Math.round(price * 100) : null
}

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

    let currency = typeof body.currency === 'string' && body.currency.trim()
      ? body.currency.trim().toLowerCase()
      : 'eur'
    let description = body.description ?? 'FreeTrust payment'
    let metadata = { ...(body.metadata ?? {}) }
    if (metadata.type === 'event_ticket') {
      return NextResponse.json(
        { error: 'Paid tickets coming soon', code: 'PAID_TICKETS_COMING_SOON' },
        { status: 409 },
      )
    }
    if (!stripe) return NextResponse.json({ error: 'Payments not configured' }, { status: 503 })

    if (metadata.type === 'service_purchase') {
      if (currency !== 'eur') {
        return NextResponse.json({ error: 'Service payments are only available in EUR' }, { status: 400 })
      }

      const serviceId = metadata.service_id
      if (typeof serviceId !== 'string' || !serviceId.trim()) {
        return NextResponse.json({ error: 'Missing service_id for service payment' }, { status: 400 })
      }

      const admin = createAdminClient()
      const { data: service, error: serviceError } = await admin
        .from('listings')
        .select('id, title, price, price_eur, packages, seller_id, product_type, status')
        .eq('id', serviceId)
        .eq('product_type', 'service')
        .eq('status', 'active')
        .maybeSingle()

      if (serviceError) {
        console.error('[POST /api/stripe/payment-intent] service lookup failed:', serviceError)
        return NextResponse.json({ error: 'Could not verify the service price' }, { status: 500 })
      }
      if (!service || service.seller_id === user.id) {
        return NextResponse.json({ error: 'This service is not available for purchase' }, { status: 409 })
      }

      const packageSelection = resolveServicePackageSelection(service.packages, metadata.package_key)
      if (!packageSelection.valid) {
        return NextResponse.json({ error: 'That package is not available for this service. Please refresh and choose an available package.' }, { status: 409 })
      }

      const selectedPackage = packageSelection.selected
      const expectedAmountCents = priceToCents(selectedPackage?.price ?? service.price_eur ?? service.price)
      if (!expectedAmountCents) {
        return NextResponse.json({ error: 'Service price is not available for payment' }, { status: 409 })
      }
      if (amountCents !== expectedAmountCents) {
        return NextResponse.json({ error: 'The selected package price has changed. Please refresh before paying.' }, { status: 409 })
      }

      amountCents = expectedAmountCents
      description = selectedPackage ? `${service.title} — ${selectedPackage.name}` : service.title
      metadata = {
        type: 'service_purchase',
        service_id: service.id,
        ...(selectedPackage ? { package_key: selectedPackage.key, package_name: selectedPackage.name } : {}),
      }
    }

    const intent = await stripe.paymentIntents.create({
      amount: amountCents,
      currency,
      description,
      metadata: {
        user_id: user.id,
        ...metadata,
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
