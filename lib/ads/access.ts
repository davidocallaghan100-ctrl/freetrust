import type { SupabaseClient } from '@supabase/supabase-js'

export type CampaignOwnerType = 'personal' | 'business' | 'organisation'

/** Supabase reports a missing optional cookie session as an auth error. */
export function isMissingOptionalAdSession(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'name' in error
    && (error as { name?: unknown }).name === 'AuthSessionMissingError',
  )
}

/**
 * Check that the authenticated member may create/manage a campaign for this
 * account. All lookups are fail-closed because this helper is used before
 * service-role queries.
 */
export async function canManageCampaignOwner(
  admin: SupabaseClient,
  userId: string,
  ownerType: CampaignOwnerType,
  ownerId: string,
): Promise<boolean> {
  if (ownerType === 'personal') return ownerId === userId

  if (ownerType === 'business') {
    const { data: business, error: businessError } = await admin
      .from('businesses')
      .select('id, owner_id, status')
      .eq('id', ownerId)
      .maybeSingle()
    if (businessError || !business || business.status !== 'active') return false
    if (business.owner_id === userId) return true

    const { data: membership, error: membershipError } = await admin
      .from('business_members')
      .select('role')
      .eq('business_id', ownerId)
      .eq('user_id', userId)
      .maybeSingle()
    if (membershipError || !membership) return false
    return ['owner', 'admin'].includes(String(membership.role).toLowerCase())
  }

  if (ownerType === 'organisation') {
    const { data: organisation, error: organisationError } = await admin
      .from('organisations')
      .select('id, creator_id, status')
      .eq('id', ownerId)
      .maybeSingle()
    if (organisationError || !organisation || organisation.status !== 'active') return false
    if (organisation.creator_id === userId) return true

    const { data: membership, error: membershipError } = await admin
      .from('organisation_members')
      .select('role')
      .eq('organisation_id', ownerId)
      .eq('user_id', userId)
      .maybeSingle()
    if (membershipError || !membership) return false
    return ['owner', 'admin'].includes(String(membership.role).toLowerCase())
  }

  return false
}
