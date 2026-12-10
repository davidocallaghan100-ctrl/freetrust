export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canManageMonetizationOwner, isUuid, type MonetizationOwner } from '@/lib/monetization/access'
import {
  isBillingInterval,
  isMonetizationPlan,
  isOwnerType,
  isPlanAllowedForOwner,
} from '@/lib/monetization/plans'
import { assertStripeEventLivemode, checkoutSessionRetryDecision } from '@/lib/monetization/stripeEventState'
import {
  getVerifiedPlanPrice,
  getMonetizationStripe,
  getMonetizationStripeLivemode,
  getFreeTrustBaseUrl,
  StripeConfigurationError,
} from '@/lib/monetization/stripe'

const CURRENT_STATUSES = ['incomplete', 'trialing', 'active', 'past_due', 'unpaid', 'paused']
const INTENT_STALE_MS = 5 * 60 * 1000
const CHECKOUT_LIFETIME_SECONDS = 30 * 60
type ExistingCheckoutResult =
  | { kind: 'url'; url: string }
  | { kind: 'pending' }
  | { kind: 'none' }

type CheckoutBody = {
  ownerType?: unknown
  ownerId?: unknown
  plan?: unknown
  billingInterval?: unknown
}

function errorResponse(error: unknown) {
  if (error instanceof StripeConfigurationError) {
    return NextResponse.json({
      error: error.message,
      code: error.code,
      ...(error.requiredConfiguration ? { requiredConfiguration: error.requiredConfiguration } : {}),
    }, { status: 503 })
  }
  console.error('[POST /api/billing/checkout] unhandled:', error)
  return NextResponse.json({ error: 'Could not start subscription checkout' }, { status: 500 })
}

async function getOrCreateCustomer(
  stripe: ReturnType<typeof getMonetizationStripe>,
  livemode: boolean,
  owner: MonetizationOwner,
  userId: string,
  email?: string,
) {
  const admin = createAdminClient()
  const { data: existing, error: lookupError } = await admin
    .from('monetization_customers')
    .select('stripe_customer_id')
    .eq('owner_type', owner.ownerType)
    .eq('owner_id', owner.ownerId)
    .eq('livemode', livemode)
    .maybeSingle()

  if (lookupError) throw lookupError
  if (existing?.stripe_customer_id) {
    const customer = await stripe.customers.retrieve(existing.stripe_customer_id)
    if (!('deleted' in customer) || !customer.deleted) {
      assertStripeEventLivemode(customer, livemode, `FreeTrust customer ${existing.stripe_customer_id}`)
      return existing.stripe_customer_id
    }
  }

  const customer = await stripe.customers.create({
    ...(email ? { email } : {}),
    metadata: {
      freetrust_owner_type: owner.ownerType,
      freetrust_owner_id: owner.ownerId,
      freetrust_created_by: userId,
    },
  }, {
    idempotencyKey: `freetrust-monetization-customer-${livemode ? 'live' : 'test'}-${owner.ownerType}-${owner.ownerId}`,
  })
  assertStripeEventLivemode(customer, livemode, `New FreeTrust customer ${customer.id}`)

  const values = {
    owner_type: owner.ownerType,
    owner_id: owner.ownerId,
    stripe_customer_id: customer.id,
    livemode,
    created_by: userId,
    updated_at: new Date().toISOString(),
  }
  const write = existing?.stripe_customer_id
    ? await admin.from('monetization_customers').update(values)
      .eq('owner_type', owner.ownerType)
      .eq('owner_id', owner.ownerId)
      .eq('livemode', livemode)
    : await admin.from('monetization_customers').insert(values)

  if (write.error) {
    // Another request may have won the create race. Use the database mapping
    // as source of truth; the Stripe idempotency key also prevents duplicate
    // customers for concurrent retries of this operation.
    const { data: winner, error: winnerError } = await admin
      .from('monetization_customers')
      .select('stripe_customer_id')
      .eq('owner_type', owner.ownerType)
      .eq('owner_id', owner.ownerId)
      .eq('livemode', livemode)
      .maybeSingle()
    if (winnerError || !winner?.stripe_customer_id) throw write.error
    return winner.stripe_customer_id
  }
  return customer.id
}

async function getExistingCheckoutUrl(
  stripe: ReturnType<typeof getMonetizationStripe>,
  admin: ReturnType<typeof createAdminClient>,
  livemode: boolean,
  owner: MonetizationOwner,
): Promise<ExistingCheckoutResult> {
  const { data: intent, error } = await admin
    .from('monetization_checkout_intents')
    .select('id, owner_type, owner_id, plan_key, billing_interval, stripe_customer_id, stripe_checkout_session_id, status, expires_at, created_at, livemode')
    .eq('owner_type', owner.ownerType)
    .eq('owner_id', owner.ownerId)
    .eq('livemode', livemode)
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) throw error
  if (!intent) return { kind: 'none' }
  if (intent.livemode !== livemode) {
    throw new Error(`FreeTrust checkout intent ${intent.id} mode does not match the configured Stripe key`)
  }

  const now = Date.now()
  if (intent.stripe_checkout_session_id) {
    const session = await stripe.checkout.sessions.retrieve(intent.stripe_checkout_session_id)
    assertStripeEventLivemode(session, livemode, `FreeTrust Checkout session ${session.id}`)
    if (
      session.mode !== 'subscription'
      || session.metadata?.type !== 'freetrust_account_subscription'
      || session.metadata.subscription_intent_id !== intent.id
      || session.metadata.owner_type !== intent.owner_type
      || session.metadata.owner_id !== intent.owner_id
      || session.metadata.plan !== intent.plan_key
      || session.metadata.billing_interval !== intent.billing_interval
      || session.client_reference_id !== intent.id
      || (typeof session.customer === 'string' ? session.customer : session.customer?.id) !== intent.stripe_customer_id
    ) {
      throw new Error(`Stripe Checkout session ${session.id} does not match its pending FreeTrust intent`)
    }
    const decision = checkoutSessionRetryDecision(session)
    if (decision.kind === 'reuse') return { kind: 'url', url: decision.url }
    if (decision.kind === 'pending') return { kind: 'pending' }

    const { error: expireSessionError } = await admin
      .from('monetization_checkout_intents')
      .update({ status: 'expired', updated_at: new Date().toISOString() })
      .eq('id', intent.id)
      .eq('livemode', livemode)
      .eq('status', 'pending')
    if (expireSessionError) throw expireSessionError
    return { kind: 'none' }
  }

  if (Date.parse(intent.expires_at) <= now) {
    const { error: expireError } = await admin
      .from('monetization_checkout_intents')
      .update({ status: 'expired', updated_at: new Date().toISOString() })
      .eq('id', intent.id)
      .eq('livemode', livemode)
      .eq('status', 'pending')
    if (expireError) throw expireError
    return { kind: 'none' }
  }

  if (now - Date.parse(intent.created_at) < INTENT_STALE_MS) {
    // The first request may still be creating the Stripe session. Avoid a
    // second subscription session while it finishes.
    return { kind: 'pending' }
  }

  const { error: expireError } = await admin
    .from('monetization_checkout_intents')
    .update({ status: 'failed', updated_at: new Date().toISOString() })
    .eq('id', intent.id)
    .eq('livemode', livemode)
    .eq('status', 'pending')
  if (expireError) throw expireError
  return { kind: 'none' }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const body = await request.json().catch(() => null) as CheckoutBody | null
    if (!body || !isOwnerType(body.ownerType) || !isUuid(body.ownerId)) {
      return NextResponse.json({ error: 'Valid ownerType and ownerId are required' }, { status: 400 })
    }
    if (!isMonetizationPlan(body.plan) || !isBillingInterval(body.billingInterval)) {
      return NextResponse.json({ error: 'A valid plan and billingInterval are required' }, { status: 400 })
    }

    const owner: MonetizationOwner = { ownerType: body.ownerType, ownerId: body.ownerId }
    if (!isPlanAllowedForOwner(body.plan, owner.ownerType)) {
      return NextResponse.json({ error: 'That plan is not available for this account type' }, { status: 400 })
    }
    if (!await canManageMonetizationOwner(user.id, owner.ownerType, owner.ownerId)) {
      return NextResponse.json({ error: 'You are not authorised to manage this account' }, { status: 403 })
    }

    const stripe = getMonetizationStripe()
    const livemode = getMonetizationStripeLivemode()
    const price = await getVerifiedPlanPrice(stripe, body.plan, body.billingInterval)
    const admin = createAdminClient()

    const { data: current, error: currentError } = await admin
      .from('monetization_subscriptions')
      .select('id, status, current_period_end, cancel_at_period_end')
      .eq('owner_type', owner.ownerType)
      .eq('owner_id', owner.ownerId)
      .eq('livemode', livemode)
      .in('status', CURRENT_STATUSES)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (currentError) throw currentError
    if (current) {
      return NextResponse.json({
        error: 'This account already has a subscription or an outstanding payment. Manage it before starting another checkout.',
        code: 'subscription_exists',
        status: current.status,
        currentPeriodEnd: current.current_period_end,
        cancelAtPeriodEnd: current.cancel_at_period_end === true,
      }, { status: 409 })
    }

    const existingCheckout = await getExistingCheckoutUrl(stripe, admin, livemode, owner)
    if (existingCheckout.kind === 'pending') {
      return NextResponse.json({ error: 'A checkout is already being prepared for this account. Retry shortly.', code: 'checkout_in_progress' }, { status: 409 })
    }
    if (existingCheckout.kind === 'url') return NextResponse.json({ url: existingCheckout.url })

    const customerId = await getOrCreateCustomer(stripe, livemode, owner, user.id, user.email ?? undefined)
    const { data: intent, error: intentError } = await admin
      .from('monetization_checkout_intents')
      .insert({
        owner_type: owner.ownerType,
        owner_id: owner.ownerId,
        created_by: user.id,
        plan_key: body.plan,
        billing_interval: body.billingInterval,
        stripe_customer_id: customerId,
        livemode,
        stripe_price_id: price.id,
        expires_at: new Date(Date.now() + CHECKOUT_LIFETIME_SECONDS * 1000).toISOString(),
      })
      .select('id')
      .single()

    if (intentError || !intent) {
      if (intentError?.code === '23505') {
        const pendingCheckout = await getExistingCheckoutUrl(stripe, admin, livemode, owner)
        if (pendingCheckout.kind === 'url') return NextResponse.json({ url: pendingCheckout.url })
        return NextResponse.json({ error: 'A checkout is already being prepared for this account. Retry shortly.', code: 'checkout_in_progress' }, { status: 409 })
      }
      throw intentError ?? new Error('Could not reserve checkout intent')
    }

    const baseUrl = getFreeTrustBaseUrl()
    try {
      const expiresAt = Math.floor(Date.now() / 1000) + CHECKOUT_LIFETIME_SECONDS
      const metadata = {
        type: 'freetrust_account_subscription',
        subscription_intent_id: intent.id,
        owner_type: owner.ownerType,
        owner_id: owner.ownerId,
        created_by: user.id,
        plan: body.plan,
        billing_interval: body.billingInterval,
      }
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: customerId,
        line_items: [{ price: price.id, quantity: 1 }],
        expires_at: expiresAt,
        client_reference_id: intent.id,
        metadata,
        subscription_data: { metadata },
        success_url: `${baseUrl}/upgrade?billing=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/upgrade?billing=cancelled`,
      }, { idempotencyKey: `freetrust-subscription-checkout-${livemode ? 'live' : 'test'}-${intent.id}` })

      if (!session.url) throw new Error('Stripe did not return a Checkout URL')
      assertStripeEventLivemode(session, livemode, `New FreeTrust Checkout session ${session.id}`)
      const { error: updateError } = await admin
        .from('monetization_checkout_intents')
        .update({
          stripe_checkout_session_id: session.id,
          expires_at: new Date(session.expires_at * 1000).toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', intent.id)
        .eq('livemode', livemode)
      if (updateError) throw updateError

      console.info('[billing/checkout] created account subscription checkout', {
        ownerType: owner.ownerType,
        plan: body.plan,
        interval: body.billingInterval,
        amountCents: price.unit_amount,
      })
      return NextResponse.json({ url: session.url })
    } catch (error) {
      await admin
        .from('monetization_checkout_intents')
        .update({ status: 'failed', updated_at: new Date().toISOString() })
        .eq('id', intent.id)
        .eq('livemode', livemode)
        .eq('status', 'pending')
      throw error
    }
  } catch (error) {
    return errorResponse(error)
  }
}
