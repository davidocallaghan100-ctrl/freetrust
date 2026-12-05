import type { SupabaseClient } from '@supabase/supabase-js'
import type { CampaignOwnerType } from './access'

export type AdListingOwnershipResult =
  | { ok: true; listing: { id: string; product_type: string } }
  | { ok: false; reason: 'lookup_failed' | 'unavailable' | 'not_owned' | 'unsupported_type' }

/**
 * A FreeTrust listing can only be promoted by the account that owns it. The
 * service-role lookup is deliberately paired with an explicit owner check.
 */
export async function verifyAdListingOwnership(
  admin: SupabaseClient,
  listingId: string,
  ownerType: CampaignOwnerType,
  ownerId: string,
): Promise<AdListingOwnershipResult> {
  const { data: listing, error } = await admin
    .from('listings')
    .select('id, seller_id, business_id, organisation_id, product_type, status')
    .eq('id', listingId)
    .maybeSingle()

  if (error) return { ok: false, reason: 'lookup_failed' }
  if (!listing || listing.status !== 'active') return { ok: false, reason: 'unavailable' }

  const supported = ['service', 'physical', 'digital', 'product'].includes(String(listing.product_type))
  if (!supported) return { ok: false, reason: 'unsupported_type' }

  const owned = ownerType === 'personal'
    ? listing.seller_id === ownerId && !listing.business_id && !listing.organisation_id
    : ownerType === 'business'
      ? listing.business_id === ownerId
      : listing.organisation_id === ownerId

  return owned
    ? { ok: true, listing: { id: listing.id, product_type: listing.product_type } }
    : { ok: false, reason: 'not_owned' }
}
