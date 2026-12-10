export type ListingFeedKind = 'service' | 'product'

export type ListingFeedProfile = {
  id: string
  full_name: string | null
  avatar_url: string | null
  username?: string | null
  trust_balance?: number | null
  is_verified?: boolean | null
  verified_at?: string | null
  verification_status?: string | null
  profile_verification_status?: string | null
  profile_identity_verified_at?: string | null
}

export type ListingFeedOrganisation = {
  id: string
  name: string
  slug: string | null
  logo_url: string | null
}

export type ListingFeedBusiness = {
  id: string
  name: string
  logo_url: string | null
}

export type ListingFeedCard = {
  id: string
  user_id: string | null
  type: ListingFeedKind
  content: string | null
  media_url: string | null
  media_type: string | null
  media_urls: string[]
  title: string
  link_url: string
  metadata: Record<string, unknown> | null
  likes_count: number
  comments_count: number
  saves_count: number
  views_count: number
  created_at: string
  profiles: ListingFeedProfile | null
  posted_as_organisation_id: string | null
  posted_as_organisation: ListingFeedOrganisation | null
}

export type ListingFeedCardInput = {
  id: string
  kind: ListingFeedKind
  sellerId: string | null
  seller: ListingFeedProfile | null
  title: string
  description: string | null
  category: string | null
  price: number | null
  currency: string | null
  coverImage: string | null
  images: unknown
  createdAt: string
  organisation: ListingFeedOrganisation | null
  business: ListingFeedBusiness | null
  commentsCount?: number
}

function normaliseImageUrls(images: unknown, coverImage: string | null): string[] {
  const source = Array.isArray(images) ? images : []
  const urls = source
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim())
    .filter(value => /^https?:\/\//i.test(value) && value.length <= 2048)

  if (coverImage && coverImage.length <= 2048 && /^https?:\/\//i.test(coverImage) && !urls.includes(coverImage)) {
    urls.unshift(coverImage)
  }
  return Array.from(new Set(urls)).slice(0, 10)
}

/**
 * Convert a live marketplace listing into the unified feed's virtual-card
 * shape. This deliberately does not create a feed_posts row: listing edits,
 * deactivation and deletion are reflected from the source listing itself.
 */
export function buildListingFeedCard(input: ListingFeedCardInput): ListingFeedCard {
  const mediaUrls = normaliseImageUrls(input.images, input.coverImage)
  const category = input.category?.trim() || null
  const metadata: Record<string, unknown> = {}

  if (category) metadata.listing_category = category
  if (typeof input.price === 'number' && Number.isFinite(input.price) && input.price >= 0) {
    metadata.listing_price = input.price
    const currency = input.currency?.trim().toUpperCase()
    if (currency && /^[A-Z]{3}$/.test(currency)) metadata.listing_currency = currency
  }
  if (mediaUrls.length > 1) metadata.media_urls = mediaUrls

  // Organisations already have a first-class feed identity. Businesses use
  // PostCard's author-display override so the listing remains human-accountable
  // while linking readers to the actual business profile.
  if (input.business && !input.organisation) {
    metadata.feed_author_name = input.business.name
    metadata.feed_author_avatar_url = input.business.logo_url
    metadata.feed_author_href = `/business/${input.business.id}`
    metadata.feed_author_subtitle = 'Business account'
    metadata.feed_author_kind = 'business'
  }

  return {
    id: `${input.kind}-${input.id}`,
    user_id: input.sellerId,
    type: input.kind,
    content: input.description?.trim() || null,
    media_url: mediaUrls[0] ?? null,
    media_type: mediaUrls.length > 0 ? 'image' : null,
    media_urls: mediaUrls,
    title: input.title,
    link_url: input.kind === 'service' ? `/services/${input.id}` : `/products/${input.id}`,
    metadata: Object.keys(metadata).length > 0 ? metadata : null,
    likes_count: 0,
    comments_count: input.commentsCount ?? 0,
    saves_count: 0,
    views_count: 0,
    created_at: input.createdAt,
    profiles: input.seller,
    posted_as_organisation_id: input.organisation?.id ?? null,
    posted_as_organisation: input.organisation,
  }
}

function feedTieBreakId(id: string): string {
  // Posts use their plain UUID while virtual records use a type prefix. Strip
  // those prefixes for equal timestamps so source concatenation order does not
  // systematically put products or services behind feed_posts.
  return id.replace(/^(?:article|service|product)-/, '')
}

/**
 * Merge the already-loaded source windows in chronological order and page
 * once. De-duplicating by the canonical feed ID prevents the same listing
 * appearing twice if a source query is later expanded or retried.
 */
export function mergeUnifiedFeedPage<T extends { id: string; created_at: string }>(
  items: T[],
  offset: number,
  limit: number,
): { posts: T[]; hasMore: boolean } {
  const unique = new Map<string, T>()
  for (const item of items) {
    if (!unique.has(item.id)) unique.set(item.id, item)
  }
  const merged = Array.from(unique.values()).sort((a, b) => {
    const aTime = new Date(a.created_at).getTime()
    const bTime = new Date(b.created_at).getTime()
    const aHasTime = Number.isFinite(aTime)
    const bHasTime = Number.isFinite(bTime)
    if (aHasTime && bHasTime && aTime !== bTime) return bTime - aTime
    if (aHasTime !== bHasTime) return aHasTime ? -1 : 1

    const aTieId = feedTieBreakId(a.id)
    const bTieId = feedTieBreakId(b.id)
    if (aTieId < bTieId) return -1
    if (aTieId > bTieId) return 1
    if (a.id < b.id) return -1
    if (a.id > b.id) return 1
    return 0
  })
  return {
    posts: merged.slice(offset, offset + limit),
    hasMore: merged.length > offset + limit,
  }
}
