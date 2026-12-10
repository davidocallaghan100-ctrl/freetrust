import { createAdminClient } from '@/lib/supabase/admin'
import { canManageMonetizationOwner, type MonetizationOwner } from '@/lib/monetization/access'
import {
  FREETRUST_PLAN_CATALOG,
  FREE_FEATURES,
  isPlanAllowedForOwner,
  type MonetizationOwnerType,
  type MonetizationPlan,
} from '@/lib/monetization/plans'
import { getMonetizationStripeLivemode } from '@/lib/monetization/stripe'

export class MonetizationAccessError extends Error {
  readonly status = 403

  constructor(message = 'You are not authorised to manage this account') {
    super(message)
    this.name = 'MonetizationAccessError'
  }
}

export class MonetizationDataError extends Error {
  readonly status = 503

  constructor(message = 'Subscription information is temporarily unavailable') {
    super(message)
    this.name = 'MonetizationDataError'
  }
}


export type AccountEntitlements = {
  ownerType: MonetizationOwnerType
  ownerId: string
  plan: 'free' | MonetizationPlan
  active: boolean
  status: string | null
  billingInterval: 'month' | 'year' | null
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  features: typeof FREE_FEATURES | (typeof FREETRUST_PLAN_CATALOG)[MonetizationPlan]['features']
}

/**
 * Resolve live entitlements from webhook-maintained database state. This is a
 * server-only helper; callers must pass the current authenticated user ID.
 * Unauthorised and database-failure cases throw so callers cannot mistake
 * those states for a valid paid entitlement.
 */
export async function getAccountEntitlements(
  userId: string,
  owner: MonetizationOwner,
): Promise<AccountEntitlements> {
  if (!await canManageMonetizationOwner(userId, owner.ownerType, owner.ownerId)) {
    throw new MonetizationAccessError()
  }

  const admin = createAdminClient()
  const livemode = getMonetizationStripeLivemode()
  const { data: subscription, error } = await admin
    .from('monetization_subscriptions')
    .select('plan_key, status, payment_state, billing_interval, current_period_end, cancel_at_period_end')
    .eq('owner_type', owner.ownerType)
    .eq('owner_id', owner.ownerId)
    .eq('livemode', livemode)
    .in('status', ['incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) {
    console.error('[monetization] entitlement lookup failed:', error.message)
    throw new MonetizationDataError()
  }

  const planKey = subscription?.plan_key
  const status = typeof subscription?.status === 'string' ? subscription.status : null
  const periodEnd = typeof subscription?.current_period_end === 'string'
    ? subscription.current_period_end
    : null
  const unexpired = Boolean(periodEnd && Date.parse(periodEnd) > Date.now())
  const paymentState = typeof subscription?.payment_state === 'string' ? subscription.payment_state : null
  // Checkout does not configure trials. Never grant access just because
  // Stripe reports `trialing`; a trial policy must be explicitly added here
  // alongside its configuration before it can grant entitlements.
  const paidActive = Boolean(
    subscription
    && status === 'active'
    && unexpired
    && paymentState === 'paid'
    && (planKey === 'professional' || planKey === 'business')
    && isPlanAllowedForOwner(planKey as MonetizationPlan, owner.ownerType),
  )

  // cancel_at_period_end intentionally does not revoke access early; the
  // confirmed paid period remains valid until current_period_end.
  const plan: AccountEntitlements['plan'] = paidActive ? planKey as MonetizationPlan : 'free'
  return {
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    plan,
    active: paidActive,
    status,
    billingInterval: subscription?.billing_interval === 'month' || subscription?.billing_interval === 'year'
      ? subscription.billing_interval
      : null,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd: subscription?.cancel_at_period_end === true,
    features: paidActive ? FREETRUST_PLAN_CATALOG[plan as MonetizationPlan].features : FREE_FEATURES,
  }
}
