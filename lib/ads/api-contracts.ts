import {
  isUuid,
  validateAdCampaignDraft,
  type AdCampaignDraft,
  type AdCtaAction,
  type AdObjective,
} from './policy.ts'

type ContractResult<T> = { ok: true; value: T } | { ok: false; error: string }
type CampaignRow = {
  id: string
  created_by: string
  owner_type: 'personal' | 'business' | 'organisation'
  owner_id: string
  billing_mode?: 'prepaid' | 'admin_free'
  campaign_name: string
  objective: AdObjective
  cta_action?: AdCtaAction | null
  headline: string
  description: string
  media_url: string | null
  ad_media_storage_path?: string | null
  media_type: 'image' | 'video' | null
  destination_url: string | null
  listing_id: string | null
  targeting: Record<string, unknown> | null
  start_at: string
  end_at: string | null
  daily_budget_cents: number
  lifetime_budget_cents: number
  status: string
  approved_at?: string | null
  cost_per_click_cents?: number | null
  funded_balance_cents?: number
  spent_cents?: number
  updated_at?: string
}

const CAMPAIGN_FIELDS: Record<string, string[]> = {
  campaignName: ['campaignName', 'campaign_name', 'name'],
  objective: ['objective'],
  ctaAction: ['ctaAction', 'cta_action'],
  headline: ['headline'],
  description: ['description'],
  mediaUrl: ['mediaUrl', 'media_url'],
  mediaStoragePath: ['mediaStoragePath', 'adMediaStoragePath', 'ad_media_storage_path'],
  mediaType: ['mediaType', 'media_type'],
  destinationUrl: ['destinationUrl', 'destination_url'],
  listingId: ['listingId', 'listing_id'],
  targeting: ['targeting'],
  startAt: ['startAt', 'start_at'],
  endAt: ['endAt', 'end_at'],
  dailyBudgetCents: ['dailyBudgetCents', 'daily_budget_cents'],
  lifetimeBudgetCents: ['lifetimeBudgetCents', 'lifetime_budget_cents'],
}

const OWNER_FIELDS = ['ownerType', 'owner_type', 'ownerId', 'owner_id']
const CREATE_FIELDS = new Set([...OWNER_FIELDS, ...Object.values(CAMPAIGN_FIELDS).flat()])
const UPDATE_FIELDS = new Set([...OWNER_FIELDS, ...Object.values(CAMPAIGN_FIELDS).flat()])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(value).every(key => allowed.has(key))
}

function readAliasedField(input: Record<string, unknown>, names: string[]): ContractResult<{ present: boolean; value?: unknown }> {
  const present = names.filter(name => Object.prototype.hasOwnProperty.call(input, name))
  if (present.length > 1) {
    const first = input[present[0]]
    if (present.some(name => JSON.stringify(input[name]) !== JSON.stringify(first))) {
      return { ok: false, error: `Conflicting values were provided for ${names[0]}` }
    }
  }
  return present.length > 0
    ? { ok: true, value: { present: true, value: input[present[0]] } }
    : { ok: true, value: { present: false } }
}

export function validateAdCampaignCreateBody(
  input: unknown,
  options: { allowZeroBudget?: boolean } = {},
): ContractResult<AdCampaignDraft> {
  if (!isRecord(input)) return { ok: false, error: 'Campaign details are required' }
  if (!hasOnlyKeys(input, CREATE_FIELDS)) {
    return { ok: false, error: 'Campaign includes unsupported or server-managed fields' }
  }
  const result = validateAdCampaignDraft(input, options)
  return result.ok ? result : { ok: false, error: result.error }
}

function draftFromRow(row: CampaignRow): Record<string, unknown> {
  return {
    ownerType: row.owner_type,
    ownerId: row.owner_id,
    campaignName: row.campaign_name,
    objective: row.objective,
    ctaAction: row.cta_action ?? 'learn_more',
    headline: row.headline,
    description: row.description,
    mediaUrl: row.media_url,
    mediaStoragePath: row.ad_media_storage_path ?? null,
    mediaType: row.media_type,
    destinationUrl: row.destination_url,
    listingId: row.listing_id,
    targeting: row.targeting ?? {},
    startAt: row.start_at,
    endAt: row.end_at,
    dailyBudgetCents: row.daily_budget_cents,
    lifetimeBudgetCents: row.lifetime_budget_cents,
  }
}

export function validateAdCampaignUpdateBody(
  input: unknown,
  current: CampaignRow,
  options: { allowZeroBudget?: boolean } = {},
): ContractResult<{ draft: AdCampaignDraft; changed: boolean }> {
  if (!isRecord(input)) return { ok: false, error: 'Campaign updates are required' }
  if (!hasOnlyKeys(input, UPDATE_FIELDS)) {
    return { ok: false, error: 'Campaign includes unsupported or server-managed fields' }
  }

  const ownerType = input.ownerType ?? input.owner_type
  const ownerId = input.ownerId ?? input.owner_id
  if (ownerType != null && ownerType !== current.owner_type) {
    return { ok: false, error: 'Campaign ownership cannot be changed' }
  }
  if (ownerId != null && ownerId !== current.owner_id) {
    return { ok: false, error: 'Campaign ownership cannot be changed' }
  }

  const merged = draftFromRow(current)
  let changed = false
  for (const [field, aliases] of Object.entries(CAMPAIGN_FIELDS)) {
    const next = readAliasedField(input, aliases)
    if (!next.ok) return next
    if (next.value.present) {
      merged[field] = next.value.value
      changed = true
    }
  }
  if (!changed) return { ok: false, error: 'No editable campaign fields were provided' }

  const result = validateAdCampaignDraft(merged, options)
  if (!result.ok) return { ok: false, error: result.error }
  if (options.allowZeroBudget
    && (result.value.dailyBudgetCents !== 0 || result.value.lifetimeBudgetCents !== 0)) {
    return { ok: false, error: 'Admin-free campaigns must remain zero budget' }
  }
  return { ok: true, value: { draft: result.value, changed } }
}

export function campaignDraftToDatabaseFields(draft: AdCampaignDraft): Record<string, unknown> {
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
  }
}

export function campaignDraftToInsert(
  draft: AdCampaignDraft,
  createdBy: string,
  livemode: boolean,
): Record<string, unknown> {
  return {
    ...campaignDraftToDatabaseFields(draft),
    created_by: createdBy,
    owner_type: draft.ownerType,
    owner_id: draft.ownerId,
    billing_mode: 'prepaid',
    livemode,
    status: 'pending_approval',
  }
}

export function campaignDraftToUpdate(
  draft: AdCampaignDraft,
  currentStatus: string,
): Record<string, unknown> {
  return {
    ...campaignDraftToDatabaseFields(draft),
    status: currentStatus === 'draft' ? 'draft' : 'pending_approval',
    cost_per_click_cents: null,
    approved_by: null,
    approved_at: null,
    rejection_reason: null,
    pause_reason: null,
    updated_at: new Date().toISOString(),
  }
}

export function validateAdFundingAmountBody(input: unknown): ContractResult<number> {
  if (!isRecord(input) || !hasOnlyKeys(input, new Set(['amountCents', 'amount_cents']))) {
    return { ok: false, error: 'A single funding amount in EUR cents is required' }
  }
  const result = readAliasedField(input, ['amountCents', 'amount_cents'])
  if (!result.ok) return result
  const amount = result.value.value
  if (!Number.isSafeInteger(amount) || (amount as number) < 100 || (amount as number) > 2_000_000_000) {
    return { ok: false, error: 'Funding must be an integer EUR-cent amount of at least €1.00' }
  }
  return { ok: true, value: amount as number }
}

export type AdminCampaignForUpdate = {
  status: string
  start_at: string
  end_at: string | null
  daily_budget_cents: number
  lifetime_budget_cents: number
  funded_balance_cents: number
  spent_cents: number
  cost_per_click_cents: number | null
  approved_at: string | null
}

export function buildAdminCampaignUpdate(
  input: unknown,
  campaign: AdminCampaignForUpdate,
  adminId: string,
  now = new Date(),
  spendTodayCents = 0,
): ContractResult<Record<string, unknown>> {
  if (!isRecord(input) || typeof input.action !== 'string') {
    return { ok: false, error: 'Choose an admin campaign action' }
  }
  const action = input.action
  if (action === 'approve') {
    if (!hasOnlyKeys(input, new Set(['action', 'costPerClickCents']))) {
      return { ok: false, error: 'Approval includes unsupported fields' }
    }
    if (campaign.status !== 'pending_approval') {
      return { ok: false, error: 'Only campaigns pending approval can be approved' }
    }
    const cpc = input.costPerClickCents
    if (!Number.isSafeInteger(cpc) || (cpc as number) < 1 || (cpc as number) > 2_000_000_000) {
      return { ok: false, error: 'A positive EUR-cent click price is required' }
    }
    if ((cpc as number) > campaign.daily_budget_cents || (cpc as number) > campaign.lifetime_budget_cents) {
      return { ok: false, error: 'Click price cannot exceed the campaign daily or lifetime budget' }
    }
    const endAt = campaign.end_at === null ? null : Date.parse(campaign.end_at)
    if (endAt !== null && (!Number.isFinite(endAt) || endAt <= now.getTime())) {
      return { ok: false, error: 'An expired campaign cannot be approved' }
    }
    const scheduled = Date.parse(campaign.start_at) > now.getTime()
    const funded = campaign.funded_balance_cents > 0 && campaign.spent_cents < campaign.lifetime_budget_cents
    return {
      ok: true,
      value: {
        status: scheduled || !funded ? 'paused' : 'active',
        pause_reason: scheduled ? 'scheduled' : funded ? null : 'awaiting_funds',
        cost_per_click_cents: cpc,
        approved_by: adminId,
        approved_at: now.toISOString(),
        moderated_by: adminId,
        moderated_at: now.toISOString(),
        rejection_reason: null,
        updated_at: now.toISOString(),
      },
    }
  }

  if (action === 'reject') {
    if (!hasOnlyKeys(input, new Set(['action', 'reason']))) {
      return { ok: false, error: 'Rejection includes unsupported fields' }
    }
    if (!['draft', 'pending_approval'].includes(campaign.status)) {
      return { ok: false, error: 'Only unapproved campaigns can be rejected' }
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (reason.length < 3 || reason.length > 500) {
      return { ok: false, error: 'A rejection reason between 3 and 500 characters is required' }
    }
    return {
      ok: true,
      value: {
        status: 'rejected',
        rejection_reason: reason,
        pause_reason: null,
        moderated_by: adminId,
        moderated_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    }
  }

  if (action === 'pause') {
    if (!hasOnlyKeys(input, new Set(['action']))) {
      return { ok: false, error: 'Pause includes unsupported fields' }
    }
    if (campaign.status !== 'active') return { ok: false, error: 'Only active campaigns can be paused' }
    return {
      ok: true,
      value: {
        status: 'paused',
        pause_reason: 'admin_moderation',
        moderated_by: adminId,
        moderated_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    }
  }

  if (action === 'resume') {
    if (!hasOnlyKeys(input, new Set(['action']))) {
      return { ok: false, error: 'Resume includes unsupported fields' }
    }
    if (campaign.status !== 'paused' || !campaign.approved_at || !campaign.cost_per_click_cents) {
      return { ok: false, error: 'Only an approved, paused campaign can be resumed' }
    }
    const startAt = Date.parse(campaign.start_at)
    const endAt = campaign.end_at === null ? null : Date.parse(campaign.end_at)
    if (!Number.isFinite(startAt) || startAt > now.getTime()
      || (endAt !== null && (!Number.isFinite(endAt) || endAt <= now.getTime()))) {
      return { ok: false, error: 'Campaign is outside its scheduled delivery window' }
    }
    if (campaign.funded_balance_cents <= 0 || campaign.spent_cents >= campaign.lifetime_budget_cents) {
      return { ok: false, error: 'Campaign has no available prepaid balance' }
    }
    if (spendTodayCents + campaign.cost_per_click_cents > campaign.daily_budget_cents) {
      return { ok: false, error: 'Campaign daily budget is exhausted' }
    }
    return {
      ok: true,
      value: {
        status: 'active',
        pause_reason: null,
        moderated_by: adminId,
        moderated_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    }
  }

  return { ok: false, error: 'Unsupported admin campaign action' }
}

export const AD_REPORT_REASONS = ['misleading', 'unsafe', 'spam', 'privacy', 'other'] as const
export const AD_REPORT_STATUSES = ['open', 'reviewing', 'resolved', 'dismissed'] as const

export function validateAdReportBody(input: unknown): ContractResult<{ reason: typeof AD_REPORT_REASONS[number]; details: string | null }> {
  if (!isRecord(input) || !hasOnlyKeys(input, new Set(['reason', 'details']))) {
    return { ok: false, error: 'A valid campaign report is required' }
  }
  if (!AD_REPORT_REASONS.includes(input.reason as typeof AD_REPORT_REASONS[number])) {
    return { ok: false, error: 'Choose a valid report reason' }
  }
  if (input.details != null && typeof input.details !== 'string') {
    return { ok: false, error: 'Report details must be text' }
  }
  const details = typeof input.details === 'string' ? input.details.trim() : ''
  if (details.length > 1000) return { ok: false, error: 'Report details cannot exceed 1000 characters' }
  return { ok: true, value: { reason: input.reason as typeof AD_REPORT_REASONS[number], details: details || null } }
}

export function validateAdDeliveryBody(input: unknown): ContractResult<{ category: string | null }> {
  if (!isRecord(input) || !hasOnlyKeys(input, new Set(['category']))) {
    return { ok: false, error: 'Delivery accepts only an optional feed category' }
  }
  if (input.category == null || input.category === '') return { ok: true, value: { category: null } }
  if (typeof input.category !== 'string' || input.category.trim().length === 0 || input.category.trim().length > 80) {
    return { ok: false, error: 'Feed category must be text of at most 80 characters' }
  }
  return { ok: true, value: { category: input.category.trim() } }
}

export function validateAdDeliveryTokenBody(input: unknown): ContractResult<string> {
  if (!isRecord(input) || !hasOnlyKeys(input, new Set(['deliveryToken']))) {
    return { ok: false, error: 'A delivery token is required' }
  }
  if (!isUuid(input.deliveryToken)) return { ok: false, error: 'A valid delivery token is required' }
  return { ok: true, value: input.deliveryToken }
}

export function isAdReportStatus(value: unknown): value is typeof AD_REPORT_STATUSES[number] {
  return AD_REPORT_STATUSES.includes(value as typeof AD_REPORT_STATUSES[number])
}

export function isSafeAdMediaUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password
  } catch {
    return false
  }
}

export function resolveAdDestination(
  campaign: { destination_url: string | null; listing_id: string | null },
  listing: { id: string; status: string; product_type: string } | null,
): ContractResult<string> {
  if (campaign.listing_id) {
    if (!isUuid(campaign.listing_id) || !listing || listing.id !== campaign.listing_id || listing.status !== 'active') {
      return { ok: false, error: 'The advertised listing is unavailable' }
    }
    if (listing.product_type === 'service') return { ok: true, value: `/services/${listing.id}` }
    if (['physical', 'digital', 'product'].includes(listing.product_type)) {
      return { ok: true, value: `/products/${listing.id}` }
    }
    return { ok: false, error: 'The advertised listing type is unsupported' }
  }

  const destination = campaign.destination_url
  if (!destination || destination.length > 2048 || destination.includes('\\')) {
    return { ok: false, error: 'The campaign destination is unavailable' }
  }
  if (destination.startsWith('/') && !destination.startsWith('//')) {
    try {
      const url = new URL(destination, 'https://freetrust.co')
      if (url.origin !== 'https://freetrust.co') return { ok: false, error: 'The campaign destination is invalid' }
      return { ok: true, value: `${url.pathname}${url.search}${url.hash}` }
    } catch {
      return { ok: false, error: 'The campaign destination is invalid' }
    }
  }
  try {
    const url = new URL(destination)
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
      return { ok: false, error: 'The campaign destination is invalid' }
    }
    return { ok: true, value: url.toString() }
  } catch {
    return { ok: false, error: 'The campaign destination is invalid' }
  }
}
