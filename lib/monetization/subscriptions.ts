import { createAdminClient } from '@/lib/supabase/admin'
import { type MonetizationOwner } from '@/lib/monetization/access'
import { MonetizationDataError } from '@/lib/monetization/entitlements'
import type { MonetizationOwnerType, MonetizationPlan } from '@/lib/monetization/plans'
import { getMonetizationStripeLivemode } from '@/lib/monetization/stripe'

export type StoredMonetizationSubscription = {
  id: string
  owner_type: MonetizationOwnerType
  owner_id: string
  plan_key: MonetizationPlan
  billing_interval: 'month' | 'year'
  status: string
  currency: 'eur'
  livemode: boolean
  current_period_start: string | null
  current_period_end: string | null
  cancel_at_period_end: boolean
  scheduled_plan_key: MonetizationPlan | null
  scheduled_billing_interval: 'month' | 'year' | null
  scheduled_change_at: string | null
  canceled_at: string | null
  ended_at: string | null
  stripe_customer_id: string
  stripe_subscription_id: string
  stripe_price_id: string
  created_at: string
  updated_at: string
}

export type PublicMonetizationSubscription = {
  id: string
  ownerType: MonetizationOwnerType
  ownerId: string
  plan: MonetizationPlan
  billingInterval: 'month' | 'year'
  status: string
  currency: 'eur'
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  scheduledChange: {
    plan: 'professional' | 'business'
    billingInterval: 'month' | 'year'
    effectiveAt: string | null
  } | null
  canceledAt: string | null
  endedAt: string | null
  createdAt: string
  updatedAt: string
}

export function toPublicSubscription(row: StoredMonetizationSubscription | null): PublicMonetizationSubscription | null {
  if (!row) return null
  return {
    id: row.id,
    ownerType: row.owner_type,
    ownerId: row.owner_id,
    plan: row.plan_key,
    billingInterval: row.billing_interval,
    status: row.status,
    currency: row.currency,
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    cancelAtPeriodEnd: row.cancel_at_period_end,
    scheduledChange: row.scheduled_plan_key && row.scheduled_billing_interval
      ? {
          plan: row.scheduled_plan_key,
          billingInterval: row.scheduled_billing_interval,
          effectiveAt: row.scheduled_change_at,
        }
      : null,
    canceledAt: row.canceled_at,
    endedAt: row.ended_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function getStoredSubscription(owner: MonetizationOwner): Promise<StoredMonetizationSubscription | null> {
  const admin = createAdminClient()
  const livemode = getMonetizationStripeLivemode()
  const { data, error } = await admin
    .from('monetization_subscriptions')
    .select('id, owner_type, owner_id, plan_key, billing_interval, status, currency, livemode, current_period_start, current_period_end, cancel_at_period_end, scheduled_plan_key, scheduled_billing_interval, scheduled_change_at, canceled_at, ended_at, stripe_customer_id, stripe_subscription_id, stripe_price_id, created_at, updated_at')
    .eq('owner_type', owner.ownerType)
    .eq('owner_id', owner.ownerId)
    .eq('livemode', livemode)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) {
    console.error('[monetization] subscription lookup failed:', error.message)
    throw new MonetizationDataError()
  }
  return (data as StoredMonetizationSubscription | null) ?? null
}

export async function getStoredCustomerId(owner: MonetizationOwner): Promise<string | null> {
  const admin = createAdminClient()
  const livemode = getMonetizationStripeLivemode()
  const { data, error } = await admin
    .from('monetization_customers')
    .select('stripe_customer_id, livemode')
    .eq('owner_type', owner.ownerType)
    .eq('owner_id', owner.ownerId)
    .eq('livemode', livemode)
    .maybeSingle()

  if (error) {
    console.error('[monetization] Stripe customer lookup failed:', error.message)
    throw new MonetizationDataError()
  }
  return typeof data?.stripe_customer_id === 'string' ? data.stripe_customer_id : null
}
