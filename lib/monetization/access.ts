import { createAdminClient } from '@/lib/supabase/admin'
import {
  isMonetizationPlan,
  isOwnerType,
  isPlanAllowedForOwner,
  type MonetizationOwnerType,
  type MonetizationPlan,
} from '@/lib/monetization/plans'

export type MonetizationPlanKey = MonetizationPlan
export type MonetizationOwner = { ownerType: MonetizationOwnerType; ownerId: string }

export type ManagedMonetizationOwner = {
  ownerType: MonetizationOwnerType
  ownerId: string
  name: string
  availablePlans: MonetizationPlanKey[]
}

export function isAuthorisedMonetizationManagerRole(role: unknown): boolean {
  return ['owner', 'admin'].includes(String(role ?? '').trim().toLowerCase())
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}

export function isPlanKey(value: unknown): value is MonetizationPlanKey {
  return isMonetizationPlan(value)
}

/**
 * Verify ownership against the source entity and membership tables. This is
 * intentionally explicit because business_members currently has no browser
 * read policy and a service-role lookup must never substitute for authz.
 */
export async function canManageMonetizationOwner(
  userId: string,
  ownerType: MonetizationOwnerType,
  ownerId: string,
): Promise<boolean> {
  if (!isUuid(userId) || !isUuid(ownerId) || !isOwnerType(ownerType)) return false
  if (ownerType === 'personal') return ownerId === userId

  const admin = createAdminClient()
  if (ownerType === 'business') {
    const { data: business, error } = await admin
      .from('businesses')
      .select('id, owner_id')
      .eq('id', ownerId)
      .maybeSingle()
    if (error || !business) return false
    if (business.owner_id === userId) return true

    const { data: membership, error: membershipError } = await admin
      .from('business_members')
      .select('role')
      .eq('business_id', ownerId)
      .eq('user_id', userId)
      .maybeSingle()
    return !membershipError && isAuthorisedMonetizationManagerRole(membership?.role)
  }

  const { data: organisation, error } = await admin
    .from('organisations')
    .select('id, creator_id, status')
    .eq('id', ownerId)
    .maybeSingle()
  if (error || !organisation || organisation.status === 'deleted') return false
  if (organisation.creator_id === userId) return true

  const { data: membership, error: membershipError } = await admin
    .from('organisation_members')
    .select('role')
    .eq('organisation_id', ownerId)
    .eq('user_id', userId)
    .maybeSingle()
  return !membershipError && isAuthorisedMonetizationManagerRole(membership?.role)
}

export async function listManagedMonetizationOwners(userId: string): Promise<ManagedMonetizationOwner[]> {
  if (!isUuid(userId)) return []
  const admin = createAdminClient()
  const [ownedBusinesses, businessMemberships, createdOrganisations, orgMemberships] = await Promise.all([
    admin.from('businesses').select('id, name').eq('owner_id', userId).eq('status', 'active'),
    admin.from('business_members').select('business_id, role').eq('user_id', userId).in('role', ['owner', 'admin']),
    admin.from('organisations').select('id, name, status').eq('creator_id', userId).eq('status', 'active'),
    admin.from('organisation_members').select('organisation_id, role').eq('user_id', userId).in('role', ['owner', 'admin']),
  ])

  const initialErrors = [ownedBusinesses.error, businessMemberships.error, createdOrganisations.error, orgMemberships.error]
  const initialError = initialErrors.find(Boolean)
  if (initialError) {
    console.error('[monetization] managed entity lookup failed:', initialError.message)
    throw new Error('Could not load managed billing entities')
  }

  const businessIds = Array.from(new Set((businessMemberships.data ?? []).map(row => row.business_id).filter(isUuid)))
  const organisationIds = Array.from(new Set((orgMemberships.data ?? []).map(row => row.organisation_id).filter(isUuid)))
  const [memberBusinesses, memberOrganisations] = await Promise.all([
    businessIds.length
      ? admin.from('businesses').select('id, name').in('id', businessIds).eq('status', 'active')
      : Promise.resolve({ data: [], error: null }),
    organisationIds.length
      ? admin.from('organisations').select('id, name, status').in('id', organisationIds).eq('status', 'active')
      : Promise.resolve({ data: [], error: null }),
  ])

  const memberLookupError = memberBusinesses.error ?? memberOrganisations.error
  if (memberLookupError) {
    console.error('[monetization] managed entity detail lookup failed:', memberLookupError.message)
    throw new Error('Could not load managed billing entities')
  }

  const businesses = new Map<string, string>()
  for (const row of [...(ownedBusinesses.data ?? []), ...(memberBusinesses.data ?? [])]) {
    if (isUuid(row.id) && typeof row.name === 'string') businesses.set(row.id, row.name)
  }
  const organisations = new Map<string, string>()
  for (const row of [...(createdOrganisations.data ?? []), ...(memberOrganisations.data ?? [])]) {
    if (isUuid(row.id) && typeof row.name === 'string') organisations.set(row.id, row.name)
  }

  const owners: ManagedMonetizationOwner[] = [
    {
      ownerType: 'personal',
      ownerId: userId,
      name: 'Personal account',
      availablePlans: ['professional'],
    },
    ...Array.from(businesses, ([ownerId, name]) => ({
      ownerType: 'business' as const,
      ownerId,
      name,
      availablePlans: ['professional', 'business'] as MonetizationPlanKey[],
    })),
    ...Array.from(organisations, ([ownerId, name]) => ({
      ownerType: 'organisation' as const,
      ownerId,
      name,
      availablePlans: ['professional', 'business'] as MonetizationPlanKey[],
    })),
  ]
  return owners
}

export function subscriptionGrantsAccess(subscription: {
  status?: string | null
  payment_state?: string | null
  current_period_end?: string | null
  plan_key?: string | null
}, now = Date.now()): boolean {
  if (!subscription || !isPlanKey(subscription.plan_key) || subscription.status !== 'active') return false
  if (subscription.payment_state !== 'paid') return false
  if (!subscription.current_period_end) return false
  const end = new Date(subscription.current_period_end).getTime()
  return Number.isFinite(end) && end > now
}

export function subscriptionMatchesOwnerPlan(
  ownerType: MonetizationOwnerType,
  planKey: MonetizationPlanKey,
): boolean {
  if (!isOwnerType(ownerType) || !isPlanKey(planKey)) return false
  return isPlanAllowedForOwner(planKey, ownerType)
}
