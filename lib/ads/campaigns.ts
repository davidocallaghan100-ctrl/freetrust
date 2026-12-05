import { validateAdCampaignDraft, type AdCampaignDraft, type AdOwnerType } from '@/lib/ads/policy'

export const AD_CAMPAIGN_SELECT = [
  'id',
  'created_by',
  'owner_type',
  'owner_id',
  'billing_mode',
  'livemode',
  'campaign_name',
  'objective',
  'cta_action',
  'headline',
  'description',
  'media_url',
  'ad_media_storage_path',
  'media_type',
  'destination_url',
  'listing_id',
  'targeting',
  'start_at',
  'end_at',
  'daily_budget_cents',
  'lifetime_budget_cents',
  'cost_per_click_cents',
  'funded_balance_cents',
  'total_funded_cents',
  'spent_cents',
  'status',
  'pause_reason',
  'approved_by',
  'approved_at',
  'rejection_reason',
  'created_at',
  'updated_at',
].join(', ')

export type AdCampaignRow = {
  id: string
  created_by: string
  owner_type: AdOwnerType
  owner_id: string
  billing_mode: 'prepaid' | 'admin_free'
  livemode: boolean | null
  campaign_name: string
  objective: AdCampaignDraft['objective']
  cta_action: AdCampaignDraft['ctaAction']
  headline: string
  description: string
  media_url: string | null
  ad_media_storage_path: string | null
  media_type: 'image' | 'video' | null
  destination_url: string | null
  listing_id: string | null
  targeting: AdCampaignDraft['targeting'] | null
  start_at: string
  end_at: string | null
  daily_budget_cents: number
  lifetime_budget_cents: number
  cost_per_click_cents: number | null
  funded_balance_cents: number
  total_funded_cents: number
  spent_cents: number
  status: string
  pause_reason: string | null
  approved_by: string | null
  approved_at: string | null
  rejection_reason: string | null
  created_at: string
  updated_at: string
}

export type ListingOwnerRow = {
  id: string
  seller_id: string | null
  business_id: string | null
  organisation_id: string | null
  status: string | null
}

export function isAdOwnerType(value: unknown): value is AdOwnerType {
  return value === 'personal' || value === 'business' || value === 'organisation'
}

export function listingBelongsToCampaignOwner(
  listing: ListingOwnerRow | null,
  ownerType: AdOwnerType,
  ownerId: string,
): boolean {
  if (!listing || listing.status !== 'active') return false
  if (ownerType === 'personal') return listing.seller_id === ownerId
  if (ownerType === 'business') return listing.business_id === ownerId
  return listing.organisation_id === ownerId
}

export function draftInputFromCampaign(
  campaign: Pick<AdCampaignRow,
    | 'owner_type' | 'owner_id' | 'campaign_name' | 'objective' | 'cta_action' | 'headline' | 'description'
    | 'media_url' | 'ad_media_storage_path' | 'media_type' | 'destination_url' | 'listing_id' | 'targeting'
    | 'start_at' | 'end_at' | 'daily_budget_cents' | 'lifetime_budget_cents'
  >,
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ownerType: campaign.owner_type,
    ownerId: campaign.owner_id,
    campaignName: campaign.campaign_name,
    objective: campaign.objective,
    ctaAction: campaign.cta_action ?? 'learn_more',
    headline: campaign.headline,
    description: campaign.description,
    mediaUrl: campaign.media_url,
    mediaStoragePath: campaign.ad_media_storage_path ?? null,
    mediaType: campaign.media_type,
    destinationUrl: campaign.destination_url,
    listingId: campaign.listing_id,
    targeting: campaign.targeting ?? {},
    startAt: campaign.start_at,
    endAt: campaign.end_at,
    dailyBudgetCents: campaign.daily_budget_cents,
    lifetimeBudgetCents: campaign.lifetime_budget_cents,
    ...patch,
  }
}

/** Revalidate persisted advertiser fields at the point a campaign can enter review or delivery. */
export function validateAdCampaignForPublication(
  campaign: Pick<AdCampaignRow,
    | 'owner_type' | 'owner_id' | 'campaign_name' | 'objective' | 'cta_action' | 'headline' | 'description'
    | 'media_url' | 'ad_media_storage_path' | 'media_type' | 'destination_url' | 'listing_id' | 'targeting'
    | 'start_at' | 'end_at' | 'daily_budget_cents' | 'lifetime_budget_cents'
  >,
  options: { allowZeroBudget?: boolean } = {},
  now = new Date(),
) {
  const validation = validateAdCampaignDraft(draftInputFromCampaign(campaign), options)
  if (!validation.ok) return validation
  if (validation.value.endAt && Date.parse(validation.value.endAt) <= now.getTime()) {
    return { ok: false as const, error: 'Campaign end time must be in the future before it can be published' }
  }
  return validation
}

export function draftToCampaignValues(draft: AdCampaignDraft): Record<string, unknown> {
  return {
    campaign_name: draft.campaignName,
    objective: draft.objective,
    cta_action: draft.ctaAction,
    headline: draft.headline,
    description: draft.description,
    media_url: draft.mediaUrl,
    ad_media_storage_path: draft.mediaStoragePath,
    media_type: draft.mediaType,
    destination_url: draft.destinationUrl,
    listing_id: draft.listingId,
    targeting: draft.targeting,
    start_at: draft.startAt,
    end_at: draft.endAt,
    daily_budget_cents: draft.dailyBudgetCents,
    lifetime_budget_cents: draft.lifetimeBudgetCents,
    updated_at: new Date().toISOString(),
  }
}

export function campaignInsertValues(
  draft: AdCampaignDraft,
  createdBy: string,
  livemode: boolean,
): Record<string, unknown> {
  return {
    ...draftToCampaignValues(draft),
    created_by: createdBy,
    owner_type: draft.ownerType,
    owner_id: draft.ownerId,
    livemode,
    status: 'draft',
  }
}

export type ApprovedCampaignState = {
  status: 'active' | 'paused' | 'completed'
  pause_reason: string | null
}

/** Determine a campaign's initial post-approval state from UTC schedule and funded balance. */
export function getApprovedCampaignState(
  campaign: Pick<AdCampaignRow, 'start_at' | 'end_at' | 'funded_balance_cents'>,
  now = Date.now(),
): ApprovedCampaignState {
  const startAt = Date.parse(campaign.start_at)
  const endAt = campaign.end_at === null ? null : Date.parse(campaign.end_at)
  if (endAt !== null && Number.isFinite(endAt) && endAt <= now) return { status: 'completed', pause_reason: 'ended' }
  if (!Number.isFinite(startAt) || (endAt !== null && !Number.isFinite(endAt))) {
    return { status: 'paused', pause_reason: 'scheduled' }
  }
  if (campaign.funded_balance_cents <= 0) return { status: 'paused', pause_reason: 'awaiting_funds' }
  if (startAt > now) return { status: 'paused', pause_reason: 'scheduled' }
  return { status: 'active', pause_reason: null }
}

export function safeCampaignDestination(
  campaign: Pick<AdCampaignRow, 'destination_url' | 'listing_id'>,
  listing?: { id: string; product_type?: string | null; status?: string | null } | null,
): string | null {
  if (campaign.listing_id) {
    if (!listing || listing.id !== campaign.listing_id || listing.status !== 'active') return null
    const type = listing.product_type?.toLowerCase()
    const route = type === 'service' ? 'services' : 'products'
    return `/${route}/${encodeURIComponent(listing.id)}`
  }

  const destination = campaign.destination_url
  if (!destination || destination.length > 2048 || destination.includes('\\')) return null
  if (destination.startsWith('/') && !destination.startsWith('//')) return destination
  try {
    const parsed = new URL(destination)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return null
    return parsed.toString()
  } catch {
    return null
  }
}
