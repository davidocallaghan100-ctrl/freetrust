export const AD_OBJECTIVES = [
  'brand_awareness',
  'promote_business',
  'promote_service',
  'promote_product',
  'generate_enquiries',
  'marketplace_transactions',
  'profile_visits',
] as const

export type AdObjective = typeof AD_OBJECTIVES[number]
export type AdOwnerType = 'personal' | 'business' | 'organisation'

export const AD_CTA_ACTIONS = [
  { value: 'learn_more', label: 'Learn more' },
  { value: 'sign_up', label: 'Sign up' },
  { value: 'contact_us', label: 'Contact us' },
  { value: 'book_now', label: 'Book now' },
  { value: 'shop_now', label: 'Shop now' },
  { value: 'get_quote', label: 'Get a quote' },
  { value: 'apply_now', label: 'Apply now' },
  { value: 'get_directions', label: 'Get directions' },
] as const

export type AdCtaAction = typeof AD_CTA_ACTIONS[number]['value']

export function isAdCtaAction(value: unknown): value is AdCtaAction {
  return AD_CTA_ACTIONS.some(action => action.value === value)
}

export function adCtaLabel(value: unknown): string {
  return AD_CTA_ACTIONS.find(action => action.value === value)?.label ?? 'Learn more'
}

export type AdTargeting = {
  category?: string
}

export type AdCampaignDraft = {
  ownerType: AdOwnerType
  ownerId: string
  campaignName: string
  objective: AdObjective
  ctaAction: AdCtaAction
  headline: string
  description: string
  mediaUrl: string | null
  mediaStoragePath: string | null
  mediaType: 'image' | 'video' | null
  destinationUrl: string | null
  listingId: string | null
  targeting: AdTargeting
  startAt: string
  endAt: string | null
  dailyBudgetCents: number
  lifetimeBudgetCents: number
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_CENTS = 2_000_000_000

function trimmed(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const result = value.trim()
  return result.length > 0 && result.length <= maxLength ? result : null
}

function optionalText(value: unknown, maxLength: number): string | undefined {
  if (value == null || value === '') return undefined
  return trimmed(value, maxLength) ?? undefined
}

function validHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return null
    return parsed.toString()
  } catch {
    return null
  }
}

function validDestination(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048 || value.includes('\\')) return null
  const trimmedValue = value.trim()
  if (trimmedValue.startsWith('/') && !trimmedValue.startsWith('//')) {
    try {
      const resolved = new URL(trimmedValue, 'https://freetrust.co')
      if (resolved.origin !== 'https://freetrust.co') return null
      return `${resolved.pathname}${resolved.search}${resolved.hash}`
    } catch {
      return null
    }
  }
  return validHttpsUrl(trimmedValue)
}

function parseIsoDate(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return null
  return new Date(timestamp).toISOString()
}

function boundedInteger(value: unknown, min: number, max: number): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isInteger(number) || number < min || number > max) return null
  return number
}

export type DraftValidation =
  | { ok: true; value: AdCampaignDraft }
  | { ok: false; error: string }

/** Validate only campaign fields that can be set by an advertiser. */
export function validateAdCampaignDraft(
  input: unknown,
  options: { allowZeroBudget?: boolean } = {},
): DraftValidation {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Campaign details are required' }
  }
  const body = input as Record<string, unknown>
  const ownerType = body.ownerType ?? body.owner_type
  const ownerId = body.ownerId ?? body.owner_id
  if (!['personal', 'business', 'organisation'].includes(String(ownerType))) {
    return { ok: false, error: 'Choose a valid personal, business, or organisation account' }
  }
  if (typeof ownerId !== 'string' || !UUID_RE.test(ownerId)) {
    return { ok: false, error: 'A valid campaign owner is required' }
  }

  const campaignName = trimmed(body.campaignName ?? body.campaign_name ?? body.name, 120)
  const headline = trimmed(body.headline, 120)
  const description = trimmed(body.description, 700)
  if (!campaignName || !headline || !description) {
    return { ok: false, error: 'Campaign name, headline, and description are required (headline 120 characters; description 700)' }
  }
  if (!AD_OBJECTIVES.includes(body.objective as AdObjective)) {
    return { ok: false, error: 'Choose a valid campaign objective' }
  }

  const rawCtaAction = body.ctaAction ?? body.cta_action ?? 'learn_more'
  if (!isAdCtaAction(rawCtaAction)) {
    return { ok: false, error: 'Choose a valid call to action' }
  }

  const rawMediaUrl = body.mediaUrl ?? body.media_url ?? null
  const rawMediaStoragePath = body.mediaStoragePath ?? body.adMediaStoragePath ?? body.ad_media_storage_path ?? null
  const rawMediaType = body.mediaType ?? body.media_type ?? null
  let mediaUrl: string | null = null
  let mediaStoragePath: string | null = null
  let mediaType: 'image' | 'video' | null = null
  if (rawMediaUrl != null && rawMediaUrl !== '' && rawMediaStoragePath != null && rawMediaStoragePath !== '') {
    return { ok: false, error: 'Choose one campaign media source: an uploaded file or an existing HTTPS creative' }
  }
  if (rawMediaStoragePath != null && rawMediaStoragePath !== '') {
    if (typeof rawMediaStoragePath !== 'string' || rawMediaStoragePath.length > 512) {
      return { ok: false, error: 'Campaign media upload path is invalid' }
    }
    mediaStoragePath = rawMediaStoragePath
    if (rawMediaType !== 'image' && rawMediaType !== 'video') {
      return { ok: false, error: 'Choose whether the uploaded campaign media is an image or video' }
    }
    mediaType = rawMediaType
  } else if (rawMediaUrl != null && rawMediaUrl !== '') {
    mediaUrl = validHttpsUrl(rawMediaUrl)
    if (!mediaUrl) return { ok: false, error: 'Campaign media must use a valid HTTPS URL' }
    if (rawMediaType !== 'image' && rawMediaType !== 'video') {
      return { ok: false, error: 'Choose whether campaign media is an image or video' }
    }
    mediaType = rawMediaType
  } else if (rawMediaType != null && rawMediaType !== '') {
    return { ok: false, error: 'Media type requires a media URL' }
  }

  const rawListingId = body.listingId ?? body.listing_id ?? null
  const listingId = rawListingId == null || rawListingId === ''
    ? null
    : typeof rawListingId === 'string' && UUID_RE.test(rawListingId) ? rawListingId : null
  if (rawListingId != null && rawListingId !== '' && !listingId) {
    return { ok: false, error: 'Choose a valid FreeTrust listing' }
  }

  const rawDestination = body.destinationUrl ?? body.destination_url ?? null
  let destinationUrl: string | null = null
  if (rawDestination != null && rawDestination !== '') {
    if (typeof rawDestination !== 'string' || rawDestination.length > 2048) {
      return { ok: false, error: 'Destination URL is too long or invalid' }
    }
    destinationUrl = validDestination(rawDestination)
    if (!destinationUrl) return { ok: false, error: 'Destination must be an HTTPS URL or a same-site path' }
  }
  if ((destinationUrl == null) === (listingId == null)) {
    return { ok: false, error: 'Choose exactly one destination: a FreeTrust listing or an HTTPS URL' }
  }

  const startAt = parseIsoDate(body.startAt ?? body.start_at)
  const rawEndAt = Object.prototype.hasOwnProperty.call(body, 'endAt') ? body.endAt : body.end_at
  const endAtIsEmpty = rawEndAt == null || rawEndAt === ''
  const endAt = endAtIsEmpty ? null : parseIsoDate(rawEndAt)
  if (!startAt || (!endAtIsEmpty && !endAt) || (endAt && Date.parse(endAt) <= Date.parse(startAt))) {
    return { ok: false, error: 'Campaign start and end dates must be valid, and the end must follow the start' }
  }

  const minimumBudget = options.allowZeroBudget ? 0 : 1
  const dailyBudgetCents = boundedInteger(body.dailyBudgetCents ?? body.daily_budget_cents, minimumBudget, MAX_CENTS)
  const lifetimeBudgetCents = boundedInteger(body.lifetimeBudgetCents ?? body.lifetime_budget_cents, minimumBudget, MAX_CENTS)
  if (
    dailyBudgetCents == null
    || lifetimeBudgetCents == null
    || (!options.allowZeroBudget && (dailyBudgetCents === 0 || lifetimeBudgetCents === 0))
  ) {
    return { ok: false, error: options.allowZeroBudget
      ? 'Daily and lifetime budgets must be non-negative EUR-cent amounts'
      : 'Daily and lifetime budgets must be positive EUR-cent amounts' }
  }
  if (lifetimeBudgetCents < dailyBudgetCents) {
    return { ok: false, error: 'Lifetime budget must be at least the daily budget' }
  }
  const rawTargeting = body.targeting && typeof body.targeting === 'object' && !Array.isArray(body.targeting)
    ? body.targeting as Record<string, unknown>
    : {}
  const targeting: AdTargeting = {}
  const category = optionalText(rawTargeting.category, 80)
  if (category) targeting.category = category

  return {
    ok: true,
    value: {
      ownerType: ownerType as AdOwnerType,
      ownerId,
      campaignName,
      objective: body.objective as AdObjective,
      ctaAction: rawCtaAction as AdCtaAction,
      headline,
      description,
      mediaUrl,
      mediaStoragePath,
      mediaType,
      destinationUrl,
      listingId,
      targeting,
      startAt,
      endAt,
      dailyBudgetCents,
      lifetimeBudgetCents,
    },
  }
}

export function adTargetingMatches(
  targeting: AdTargeting | null | undefined,
  context: { category?: string | null },
): boolean {
  if (!targeting) return true
  const matches = (target: string | undefined, actual: string | null | undefined) => {
    if (!target) return true
    return Boolean(actual && target.trim().toLocaleLowerCase() === actual.trim().toLocaleLowerCase())
  }
  return matches(targeting.category, context.category)
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}
