export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canManageMonetizationOwner, isUuid, type MonetizationOwner } from '@/lib/monetization/access'
import { MonetizationAccessError, MonetizationDataError } from '@/lib/monetization/entitlements'
import {
  isBillingInterval,
  isMonetizationPlan,
  isOwnerType,
  isPlanAllowedForOwner,
} from '@/lib/monetization/plans'
import { getStoredSubscription, toPublicSubscription } from '@/lib/monetization/subscriptions'
import {
  getMonetizationStripe,
  getMonetizationStripeLivemode,
  getVerifiedPlanPrice,
  StripeConfigurationError,
} from '@/lib/monetization/stripe'
import { assertStripeEventLivemode } from '@/lib/monetization/stripeEventState'

type ChangeBody = {
  ownerType?: unknown
  ownerId?: unknown
  plan?: unknown
  billingInterval?: unknown
  cancelAtPeriodEnd?: unknown
}

function relatedId(value: string | { id: string } | null | undefined): string | null {
  if (typeof value === 'string') return value
  return value && typeof value.id === 'string' ? value.id : null
}

function stripeDate(seconds: number | null | undefined): string | null {
  return typeof seconds === 'number' && Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString()
    : null
}

function subscriptionPeriods(subscription: Stripe.Subscription) {
  // Stripe moved the billing period fields from Subscription to
  // SubscriptionItem in newer API versions. Keep compatibility with this
  // app's pinned 2024-04-10 API while preferring the typed item fields.
  const legacy = subscription as Stripe.Subscription & {
    current_period_start?: number | null
    current_period_end?: number | null
  }
  const firstItem = subscription.items.data[0]
  return {
    start: firstItem?.current_period_start ?? legacy.current_period_start ?? null,
    end: firstItem?.current_period_end ?? legacy.current_period_end ?? null,
  }
}

function errorResponse(error: unknown) {
  if (error instanceof MonetizationAccessError) {
    return NextResponse.json({ error: error.message }, { status: 403 })
  }
  if (error instanceof MonetizationDataError) {
    return NextResponse.json({ error: error.message }, { status: 503 })
  }
  if (error instanceof StripeConfigurationError) {
    return NextResponse.json({
      error: error.message,
      code: error.code,
      ...(error.requiredConfiguration ? { requiredConfiguration: error.requiredConfiguration } : {}),
    }, { status: 503 })
  }
  console.error('[POST /api/billing/change] unhandled:', error)
  return NextResponse.json({ error: 'Could not update the subscription' }, { status: 503 })
}

async function setCancellation(
  stripe: Stripe,
  owner: MonetizationOwner,
  subscriptionId: string,
  livemode: boolean,
  cancelAtPeriodEnd: boolean,
) {
  const updated = await stripe.subscriptions.update(subscriptionId, {
    cancel_at_period_end: cancelAtPeriodEnd,
  }, {
    idempotencyKey: `freetrust-subscription-cancel-${livemode ? 'live' : 'test'}-${subscriptionId}-${cancelAtPeriodEnd ? 'at-period-end' : 'renew'}`,
  })
  assertStripeEventLivemode(updated, livemode, `FreeTrust subscription ${subscriptionId}`)

  const row = await getStoredSubscription(owner)
  if (!row) throw new MonetizationDataError()
  const periods = subscriptionPeriods(updated)
  return toPublicSubscription({
    ...row,
    status: updated.status,
    cancel_at_period_end: updated.cancel_at_period_end,
    current_period_start: stripeDate(periods.start),
    current_period_end: stripeDate(periods.end),
    canceled_at: stripeDate(updated.canceled_at),
  })
}

async function schedulePlanChange(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  owner: MonetizationOwner,
  plan: 'professional' | 'business',
  billingInterval: 'month' | 'year',
  priceId: string,
  livemode: boolean,
) {
  const periods = subscriptionPeriods(subscription)
  const currentPeriodEnd = periods.end
  if (!currentPeriodEnd || currentPeriodEnd <= Math.floor(Date.now() / 1000)) {
    throw new Error('The current billing period is not available for scheduling')
  }

  const currentItems = subscription.items.data.map(item => ({
    price: relatedId(item.price),
    quantity: item.quantity ?? 1,
  })).filter((item): item is { price: string; quantity: number } => Boolean(item.price))
  if (currentItems.length !== 1) {
    throw new Error('This subscription has an unsupported number of billing items')
  }

  const existingScheduleId = relatedId(subscription.schedule as string | { id: string } | null)
  let schedule: Stripe.SubscriptionSchedule
  if (existingScheduleId) {
    schedule = await stripe.subscriptionSchedules.retrieve(existingScheduleId)
    assertStripeEventLivemode(schedule, livemode, `FreeTrust subscription schedule ${existingScheduleId}`)
    if (schedule.status !== 'active' || schedule.metadata?.freetrust_managed !== 'true') {
      throw new Error('This subscription already has a billing schedule that needs support review')
    }
  } else {
    schedule = await stripe.subscriptionSchedules.create({ from_subscription: subscription.id }, {
      idempotencyKey: `freetrust-subscription-schedule-${livemode ? 'live' : 'test'}-${subscription.id}`,
    })
    assertStripeEventLivemode(schedule, livemode, `New FreeTrust subscription schedule ${schedule.id}`)
  }

  const currentPeriodStart = periods.start ?? Math.floor(Date.now() / 1000)
  const updatedSchedule = await stripe.subscriptionSchedules.update(schedule.id, {
    end_behavior: 'release',
    metadata: {
      freetrust_managed: 'true',
      freetrust_owner_type: owner.ownerType,
      freetrust_owner_id: owner.ownerId,
    },
    phases: [
      {
        start_date: schedule.current_phase?.start_date ?? currentPeriodStart,
        end_date: currentPeriodEnd,
        items: currentItems,
        proration_behavior: 'none',
      },
      {
        start_date: currentPeriodEnd,
        items: [{ price: priceId, quantity: 1 }],
        metadata: {
          type: 'freetrust_account_subscription',
          owner_type: owner.ownerType,
          owner_id: owner.ownerId,
          plan,
          billing_interval: billingInterval,
        },
        proration_behavior: 'none',
      },
    ],
  }, {
    idempotencyKey: `freetrust-subscription-schedule-change-${livemode ? 'live' : 'test'}-${subscription.id}-${priceId}-${currentPeriodEnd}`,
  })
  assertStripeEventLivemode(updatedSchedule, livemode, `Updated FreeTrust subscription schedule ${updatedSchedule.id}`)

  const admin = createAdminClient()
  const { data: row, error } = await admin
    .from('monetization_subscriptions')
    .update({
      scheduled_plan_key: plan,
      scheduled_billing_interval: billingInterval,
      scheduled_price_id: priceId,
      scheduled_change_at: new Date(currentPeriodEnd * 1000).toISOString(),
      stripe_schedule_id: updatedSchedule.id,
      updated_at: new Date().toISOString(),
    })
    .eq('stripe_subscription_id', subscription.id)
    .eq('livemode', livemode)
    .select('id, owner_type, owner_id, plan_key, billing_interval, status, currency, livemode, current_period_start, current_period_end, cancel_at_period_end, scheduled_plan_key, scheduled_billing_interval, scheduled_change_at, canceled_at, ended_at, stripe_customer_id, stripe_subscription_id, stripe_price_id, created_at, updated_at')
    .single()
  if (error || !row) throw error ?? new Error('Could not persist the scheduled plan change')

  return {
    subscription: toPublicSubscription(row),
    scheduleId: updatedSchedule.id,
    effectiveAt: new Date(currentPeriodEnd * 1000).toISOString(),
  }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const body = await request.json().catch(() => null) as ChangeBody | null
    if (!body || !isOwnerType(body.ownerType) || !isUuid(body.ownerId)) {
      return NextResponse.json({ error: 'Valid ownerType and ownerId are required' }, { status: 400 })
    }
    if (body.plan !== undefined && !isMonetizationPlan(body.plan)) {
      return NextResponse.json({ error: 'Invalid plan' }, { status: 400 })
    }
    if (body.billingInterval !== undefined && !isBillingInterval(body.billingInterval)) {
      return NextResponse.json({ error: 'Invalid billingInterval' }, { status: 400 })
    }
    if (body.cancelAtPeriodEnd !== undefined && typeof body.cancelAtPeriodEnd !== 'boolean') {
      return NextResponse.json({ error: 'cancelAtPeriodEnd must be a boolean' }, { status: 400 })
    }
    if (body.plan === undefined && body.billingInterval === undefined && body.cancelAtPeriodEnd === undefined) {
      return NextResponse.json({ error: 'Provide a plan, billingInterval, or cancelAtPeriodEnd change' }, { status: 400 })
    }

    const owner: MonetizationOwner = { ownerType: body.ownerType, ownerId: body.ownerId }
    if (!await canManageMonetizationOwner(user.id, owner.ownerType, owner.ownerId)) {
      return NextResponse.json({ error: 'You are not authorised to manage this account' }, { status: 403 })
    }

    const livemode = getMonetizationStripeLivemode()
    const stored = await getStoredSubscription(owner)
    if (!stored || !['active', 'trialing', 'past_due'].includes(stored.status)) {
      return NextResponse.json({ error: 'No manageable active subscription was found for this account' }, { status: 404 })
    }
    const stripe = getMonetizationStripe()

    // Cancellation is always scheduled for the end of the already-paid term.
    // Passing false reverses a scheduled cancellation and resumes auto-renewal.
    if (body.cancelAtPeriodEnd !== undefined) {
      const subscription = await setCancellation(stripe, owner, stored.stripe_subscription_id, livemode, body.cancelAtPeriodEnd)
      return NextResponse.json({ subscription })
    }

    const plan = (body.plan ?? stored.plan_key)
    const billingInterval = (body.billingInterval ?? stored.billing_interval)
    if (!isPlanAllowedForOwner(plan, owner.ownerType)) {
      return NextResponse.json({ error: 'That plan is not available for this account type' }, { status: 400 })
    }

    const targetPrice = await getVerifiedPlanPrice(stripe, plan, billingInterval)
    if (targetPrice.id === stored.stripe_price_id) {
      return NextResponse.json({ subscription: toPublicSubscription(stored), scheduled: false })
    }

    const stripeSubscription = await stripe.subscriptions.retrieve(stored.stripe_subscription_id, { expand: ['schedule'] })
    assertStripeEventLivemode(stripeSubscription, livemode, `FreeTrust subscription ${stored.stripe_subscription_id}`)
    if (!['active', 'trialing'].includes(stripeSubscription.status)) {
      return NextResponse.json({ error: 'Plan changes require a subscription in good standing' }, { status: 409 })
    }

    // Schedule all plan/tier changes at renewal. This avoids surprise prorated
    // charges and keeps existing paid access/features unchanged until the
    // current period ends. The second phase's signed Stripe metadata lets the
    // webhook activate the new plan only when Stripe enters that phase.
    const scheduled = await schedulePlanChange(
      stripe,
      stripeSubscription,
      owner,
      plan,
      billingInterval,
      targetPrice.id,
      livemode,
    )
    return NextResponse.json({
      subscription: scheduled.subscription,
      scheduled: true,
      effectiveAt: scheduled.effectiveAt,
    })
  } catch (error) {
    return errorResponse(error)
  }
}
