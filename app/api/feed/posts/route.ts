export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { notifyAllMembersNewPost } from '@/lib/notifications/new-post-fanout'
import { REAL_EVENT_SOURCE_FILTER, REAL_JOB_SOURCE_FILTER } from '@/lib/dataIntegrity'
import { buildListingFeedCard, mergeUnifiedFeedPage } from '@/lib/feed/listingItems'
import { blockedUserIdsFromLookup, FeedBlockLookupError } from '@/lib/feed/blockLookup'

// Shape returned to the client — matches FeedPost in components/PostCard
type FeedItem = {
  id: string
  user_id: string | null
  type: string
  content: string | null
  media_url: string | null
  media_type: string | null
  media_urls?: string[] | null
  music_background_url?: string | null
  music_waveform?: number[] | null
  title: string | null
  link_url: string | null
  metadata?: Record<string, unknown> | null
  trust_reward?: number | null
  likes_count: number
  comments_count: number
  saves_count: number
  views_count: number
  created_at: string
  profiles: { id: string; full_name: string | null; avatar_url: string | null; trust_balance?: number | null; is_verified?: boolean | null; verified_at?: string | null; verification_status?: string | null; profile_verification_status?: string | null; profile_identity_verified_at?: string | null } | null
  // Display override for "post as organisation" — when set, PostCard
  // renders the org's logo / name / slug in place of the author's
  // profile block. Null for normal personal posts. The `posted_as_
  // organisation_id` scalar stays alongside for the rare client that
  // wants to handle the override manually.
  posted_as_organisation_id?: string | null
  posted_as_organisation?: {
    id: string
    name: string
    slug: string | null
    logo_url: string | null
  } | null
  reactions?: { trust: number; love: number; insightful: number; collab: number; total: number }
  user_reaction?: string | null
  // Poll vote data (only present for type === 'poll')
  poll_vote_counts?: Record<number, number> | null
  user_poll_vote?: number | null
}

type SupabaseLike = Awaited<ReturnType<typeof createClient>>

function normaliseProfile(profile: unknown): FeedItem['profiles'] {
  return Array.isArray(profile) ? (profile[0] ?? null) : ((profile as FeedItem['profiles']) ?? null)
}

async function getBlockedUserIds(supabase: SupabaseLike, userId: string | null): Promise<string[]> {
  if (!userId) return []
  const { data, error } = await supabase
    .from('user_blocks')
    .select('blocked_id')
    .eq('blocker_id', userId)
  if (error) {
    console.warn('[feed/posts] user block lookup failed:', error.message)
  }
  return blockedUserIdsFromLookup(data, error)
}

function withoutBlockedAuthors<T extends { user_id: string | null }>(items: T[], blockedUserIds: string[]): T[] {
  if (blockedUserIds.length === 0) return items
  const blocked = new Set(blockedUserIds)
  return items.filter(item => !item.user_id || !blocked.has(item.user_id))
}

async function withProfileVerificationBadges<T extends { profiles: FeedItem['profiles'] }>(
  supabase: SupabaseLike,
  items: T[],
): Promise<T[]> {
  const ids = Array.from(new Set(items.map(item => item.profiles?.id).filter((id): id is string => Boolean(id))))
  if (ids.length === 0) return items

  const { data, error } = await supabase
    .from('profile_verification_badges')
    .select('user_id, status, verified_at')
    .in('user_id', ids)

  if (error) {
    console.warn('[feed/posts] profile_verification_badges lookup skipped:', error.message)
    return items
  }

  const badges: Record<string, { status: string; verified_at: string | null }> = {}
  for (const row of (data ?? []) as { user_id: string; status: string; verified_at: string | null }[]) {
    badges[row.user_id] = { status: row.status, verified_at: row.verified_at }
  }

  return items.map(item => {
    const badge = item.profiles?.id ? badges[item.profiles.id] : null
    if (!item.profiles || !badge) return item
    return {
      ...item,
      profiles: {
        ...item.profiles,
        is_verified: badge.status === 'verified',
        verified_at: badge.verified_at,
        verification_status: badge.status,
        profile_verification_status: badge.status,
        profile_identity_verified_at: badge.verified_at,
      },
    }
  })
}

type ReactionSummary = { trust: number; love: number; insightful: number; collab: number; total: number }

async function withSideTableReactions(
  supabase: SupabaseLike,
  items: FeedItem[],
  itemType: 'article' | 'service' | 'product',
  userId: string | null,
): Promise<FeedItem[]> {
  if (items.length === 0) return items

  const prefix = `${itemType}-`
  const itemIds = items
    .map(item => item.id.startsWith(prefix) ? item.id.slice(prefix.length) : null)
    .filter((id): id is string => Boolean(id))
  if (itemIds.length === 0) return items

  const [allReactionsRes, userReactionsRes] = await Promise.all([
    supabase
      .from('feed_item_reactions')
      .select('item_id, reaction_type')
      .eq('item_type', itemType)
      .in('item_id', itemIds),
    userId
      ? supabase
          .from('feed_item_reactions')
          .select('item_id, reaction_type')
          .eq('item_type', itemType)
          .eq('user_id', userId)
          .in('item_id', itemIds)
      : Promise.resolve({ data: [], error: null }),
  ])

  // Keep the feed available during a rolling deploy if the database migration
  // has not reached a replica yet. The reaction endpoint will report the real
  // error instead of silently writing to the wrong table.
  if (allReactionsRes.error) {
    console.warn('[feed/posts] side-table reactions lookup skipped:', allReactionsRes.error.message)
    return items
  }

  const empty = (): ReactionSummary => ({ trust: 0, love: 0, insightful: 0, collab: 0, total: 0 })
  const counts: Record<string, ReactionSummary> = {}
  for (const row of (allReactionsRes.data ?? []) as { item_id: string; reaction_type: string }[]) {
    const summary = counts[row.item_id] ?? (counts[row.item_id] = empty())
    if (row.reaction_type in summary) {
      summary[row.reaction_type as keyof Omit<ReactionSummary, 'total'>]++
      summary.total++
    }
  }

  const userReactions: Record<string, string> = {}
  if (!userReactionsRes.error) {
    for (const row of (userReactionsRes.data ?? []) as { item_id: string; reaction_type: string }[]) {
      userReactions[row.item_id] = row.reaction_type
    }
  }

  return items.map(item => {
    const itemId = item.id.startsWith(prefix) ? item.id.slice(prefix.length) : null
    return {
      ...item,
      reactions: itemId ? (counts[itemId] ?? empty()) : empty(),
      user_reaction: itemId ? (userReactions[itemId] ?? null) : null,
    }
  })
}

export async function GET(req: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    const { searchParams } = new URL(req.url)
    // The frontend sends `filter`; legacy callers may send `tab`/`type`
    const filter = (searchParams.get('filter') ?? searchParams.get('tab') ?? 'all').toLowerCase()
    const legacyType = searchParams.get('type')
    const page = Math.max(1, parseInt(searchParams.get('page') ?? '1', 10))
    const requestedLimit = parseInt(searchParams.get('limit') ?? '20', 10)
    const limit = Math.min(50, Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : 20))
    const offset = (page - 1) * limit
    const authorId = searchParams.get('authorId')?.trim() || null
    const organisationId = searchParams.get('organisationId')?.trim() || null
    const isProfileScoped = Boolean(authorId || organisationId)
    const blockedUserIds = await getBlockedUserIds(supabase, user?.id ?? null)

    // ── Side-table filters: query a different table and map to FeedItem ─────
    if (filter === 'articles') {
      return await fetchArticles(supabase, offset, limit, user?.id ?? null, blockedUserIds)
    }
    if (filter === 'services') {
      return await fetchServices(supabase, offset, limit, user?.id ?? null, blockedUserIds)
    }
    if (filter === 'products') {
      return await fetchProducts(supabase, offset, limit, user?.id ?? null, blockedUserIds)
    }
    if (filter === 'jobs') {
      return await fetchJobs(supabase, offset, limit, blockedUserIds)
    }
    if (filter === 'events') {
      return await fetchEvents(supabase, offset, limit, blockedUserIds)
    }

    // ── feed_posts query (all/discover / media / photos / videos / trending / following) ─────
    // All/Discover is the canonical newsfeed. Keep it complete and stable:
    // fetch from the start of each source window, include one lookahead item,
    // merge by created_at, then apply the global page slice once. The previous wider-candidate ranking
    // fetched 60 rows for page 1, sliced to 20, then page 2 started at row 60;
    // posts ranked 21–60 could therefore disappear entirely.
    const isUnifiedAll = !isProfileScoped && (filter === 'all' || filter === 'discover')
    const fetchLimit = isUnifiedAll ? offset + limit + 1 : limit

    // NOTE: keep this select list as a single template literal. Supabase's
    // typed client infers the row type from the literal argument; splitting
    // with + concatenation collapses it to `string` and the result type
    // degrades to GenericStringError, breaking every downstream access.
    // See commit 5a71dce for the bug history.
     // Only show posts with created_at <= now so future-scheduled posts
     // don't surface prematurely when inserted with a future timestamp.
     const nowIso = new Date().toISOString()

     let query = supabase
       .from('feed_posts')
       .select(`
          id, user_id, type, content, media_url, media_type, music_background_url, music_waveform, title, link_url,
         trust_reward, likes_count, comments_count, saves_count, views_count, created_at, updated_at,
         posted_as_organisation_id,
          profiles!feed_posts_user_id_fkey(id, full_name, avatar_url, trust_balance, is_verified, verified_at, verification_status),
         posted_as_organisation:organisations!posted_as_organisation_id(id, name, slug, logo_url)
       `)
       .lte('created_at', nowIso)

    if (organisationId) {
      query = query.eq('posted_as_organisation_id', organisationId)
    } else if (authorId) {
      query = query.eq('user_id', authorId).is('posted_as_organisation_id', null)
    }

    if (filter === 'media') {
      query = query.or('type.eq.photo,media_type.eq.image,type.eq.video,type.eq.short,media_type.eq.video')
    } else if (filter === 'photos') {
      query = query.or('type.eq.photo,media_type.eq.image')
    } else if (filter === 'videos') {
      query = query.or('type.eq.video,type.eq.short,media_type.eq.video')
    } else if (filter === 'trending') {
      // Posts from the last 24h, ordered by engagement (likes + comments)
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      query = query
        .gte('created_at', since)
        .order('likes_count', { ascending: false })
        .order('comments_count', { ascending: false })
    } else if (filter === 'following' && user) {
      // Posts from users the current user follows (newest first)
      const { data: following } = await supabase
        .from('user_follows')
        .select('following_id')
        .eq('follower_id', user.id)
      const ids = (following ?? []).map((f: { following_id: string }) => f.following_id)
      if (ids.length > 0) {
        query = query.in('user_id', ids)
      } else {
        return NextResponse.json({ posts: [], hasMore: false, message: 'no_following' })
      }
    } else if (legacyType && legacyType !== 'all') {
      query = query.eq('type', legacyType)
    }
    if (blockedUserIds.length > 0) {
      query = query.not('user_id', 'in', `(${blockedUserIds.map(id => `"${id}"`).join(',')})`)
    }
    // 'all'/'discover' falls through — re-ranked below

    if (filter !== 'trending') {
      query = query.order('created_at', { ascending: false })
    }

    if (isUnifiedAll) {
      // Fetch the full source window needed for this global page. This is more
      // predictable than ranking a partial window, and lets services/articles
      // be merged into the same All feed without skipping middle items.
      query = query.range(0, fetchLimit - 1)
    } else {
      query = query.range(offset, offset + limit - 1)
    }

    const { data: posts, error } = await query

    if (error) {
      console.error('[feed/posts GET]', error)
      return NextResponse.json({ error: 'Failed to fetch posts' }, { status: 500 })
    }

    let likedIds: string[] = []
    let savedIds: string[] = []
    const commentCountMap: Record<string, number> = {}
    const likeCountMap: Record<string, number> = {}
    const saveCountMap: Record<string, number> = {}
    const reactionCountsMap: Record<string, { trust: number; love: number; insightful: number; collab: number; total: number }> = {}
    const userReactionMap: Record<string, string> = {}
    const topCommentMap: Record<string, { id: string; content: string; author_name: string | null } | null> = {}

    if (posts && posts.length > 0) {
      const postIds = posts.map((p: { id: string }) => p.id)

      // Real engagement counts come from the junction tables, not the cached
      // columns on feed_posts. Run everything in parallel.
      const [
        allLikesRes,
        allSavesRes,
        commentsRes,
        userLikesRes,
        userSavesRes,
        allReactionsRes,
        userReactionsRes,
        topCommentsRes,
      ] = await Promise.all([
        supabase.from('feed_likes').select('post_id').in('post_id', postIds),
        supabase.from('feed_saves').select('post_id').in('post_id', postIds),
        supabase.from('feed_comments').select('post_id').in('post_id', postIds),
        user ? supabase.from('feed_likes').select('post_id').eq('user_id', user.id).in('post_id', postIds) : Promise.resolve({ data: [] }),
        user ? supabase.from('feed_saves').select('post_id').eq('user_id', user.id).in('post_id', postIds) : Promise.resolve({ data: [] }),
        // Reactions are optional — table may not exist yet. .catch handled below.
        supabase.from('feed_reactions').select('post_id, reaction_type').in('post_id', postIds),
        user ? supabase.from('feed_reactions').select('post_id, reaction_type').eq('user_id', user.id).in('post_id', postIds) : Promise.resolve({ data: [] }),
        // Top comment per post (most recent for now). Limited to 1 per post via
        // a single query that's grouped client-side.
        supabase
          .from('feed_comments')
          .select('id, post_id, content, created_at, profiles:user_id(full_name)')
          .in('post_id', postIds)
          .order('created_at', { ascending: false }),
      ])

      // Per-post counts
      ;((allLikesRes.data ?? []) as { post_id: string }[]).forEach((l) => {
        likeCountMap[l.post_id] = (likeCountMap[l.post_id] ?? 0) + 1
      })
      ;((allSavesRes.data ?? []) as { post_id: string }[]).forEach((s) => {
        saveCountMap[s.post_id] = (saveCountMap[s.post_id] ?? 0) + 1
      })
      ;((commentsRes.data ?? []) as { post_id: string }[]).forEach((c) => {
        commentCountMap[c.post_id] = (commentCountMap[c.post_id] ?? 0) + 1
      })

      // Reactions per post (per-type counts). Silently ignore if table missing.
      if (!allReactionsRes.error) {
        ;((allReactionsRes.data ?? []) as { post_id: string; reaction_type: string }[]).forEach((r) => {
          if (!reactionCountsMap[r.post_id]) {
            reactionCountsMap[r.post_id] = { trust: 0, love: 0, insightful: 0, collab: 0, total: 0 }
          }
          const m = reactionCountsMap[r.post_id]
          if (r.reaction_type in m) {
            (m as Record<string, number>)[r.reaction_type]++
            m.total++
          }
        })
      }

      if (userReactionsRes && !('error' in userReactionsRes && userReactionsRes.error)) {
        ;((userReactionsRes.data ?? []) as { post_id: string; reaction_type: string }[]).forEach((r) => {
          userReactionMap[r.post_id] = r.reaction_type
        })
      }

      // Top comment per post — first comment encountered per post id (newest
      // first because the query was ordered DESC).
      const seen = new Set<string>()
      ;((topCommentsRes.data ?? []) as Array<{ id: string; post_id: string; content: string; profiles: { full_name: string | null } | { full_name: string | null }[] | null }>).forEach((c) => {
        if (seen.has(c.post_id)) return
        seen.add(c.post_id)
        const author = Array.isArray(c.profiles) ? c.profiles[0] : c.profiles
        topCommentMap[c.post_id] = {
          id: c.id,
          content: c.content,
          author_name: author?.full_name ?? null,
        }
      })

      // Per-user flags
      likedIds = ((userLikesRes as { data: { post_id: string }[] | null }).data ?? []).map((l) => l.post_id)
      savedIds = ((userSavesRes as { data: { post_id: string }[] | null }).data ?? []).map((s) => s.post_id)
    }

    // ── Poll vote data ───────────────────────────────────────────────────────
    // Fetch vote counts + user's vote for any poll-type posts in this batch
    const pollVoteCountsMap: Record<string, Record<number, number>> = {}
    const pollUserVoteMap: Record<string, number | null> = {}
    const pollPostIds = (posts ?? [])
      .filter((p: Record<string, unknown>) => p.type === 'poll')
      .map((p: Record<string, unknown>) => p.id as string)

    if (pollPostIds.length > 0) {
      const [allVotesRes, userVotesRes] = await Promise.all([
        supabase.from('poll_votes').select('post_id, option_idx').in('post_id', pollPostIds),
        user
          ? supabase.from('poll_votes').select('post_id, option_idx').eq('user_id', user.id).in('post_id', pollPostIds)
          : Promise.resolve({ data: [] }),
      ])
      for (const v of (allVotesRes.data ?? []) as { post_id: string; option_idx: number }[]) {
        if (!pollVoteCountsMap[v.post_id]) pollVoteCountsMap[v.post_id] = {}
        pollVoteCountsMap[v.post_id][v.option_idx] = (pollVoteCountsMap[v.post_id][v.option_idx] ?? 0) + 1
      }
      for (const v of (userVotesRes.data ?? []) as { post_id: string; option_idx: number }[]) {
        pollUserVoteMap[v.post_id] = v.option_idx
      }
    }

    let enriched: Record<string, unknown>[] = (posts ?? []).map((p: Record<string, unknown>) => {
      const realLikes = likeCountMap[p.id as string] ?? 0
      const realComments = commentCountMap[p.id as string] ?? 0
      const reactions = reactionCountsMap[p.id as string] ?? { trust: 0, love: 0, insightful: 0, collab: 0, total: 0 }
      // Normalise the posted_as_organisation join — Supabase returns
      // either a single row or a one-element array depending on the
      // relationship direction. PostCard expects a plain object or null.
      const orgRaw = p.posted_as_organisation
      const postedAsOrg = Array.isArray(orgRaw) ? (orgRaw[0] ?? null) : (orgRaw ?? null)
      const isPoll = p.type === 'poll'
      return {
        ...p,
        likes_count: realLikes,
        saves_count: saveCountMap[p.id as string] ?? 0,
        comments_count: realComments,
        views_count: Number((p as { views_count?: number }).views_count ?? 0),
        reactions,
        user_reaction: userReactionMap[p.id as string] ?? null,
        top_comment: topCommentMap[p.id as string] ?? null,
        liked: likedIds.includes(p.id as string),
        saved: savedIds.includes(p.id as string),
        posted_as_organisation: postedAsOrg,
        poll_vote_counts: isPoll ? (pollVoteCountsMap[p.id as string] ?? {}) : null,
        user_poll_vote: isPoll ? (pollUserVoteMap[p.id as string] ?? null) : null,
      }
    })

    const feedItemsWithBadges = await withProfileVerificationBadges(supabase, enriched.map((p) => ({
      ...(p as FeedItem),
      profiles: normaliseProfile((p as { profiles?: unknown }).profiles),
    })))

    const unifiedResult = isUnifiedAll
      ? await buildUnifiedAllFeed(supabase, feedItemsWithBadges, offset, limit, fetchLimit, user?.id ?? null, blockedUserIds)
      : { posts: feedItemsWithBadges, hasMore: enriched.length === limit }

    return NextResponse.json({
      posts: unifiedResult.posts,
      hasMore: unifiedResult.hasMore,
    })
  } catch (err) {
    console.error('[feed/posts GET]', err)
    if (err instanceof FeedBlockLookupError) {
      return NextResponse.json({ error: 'Feed privacy settings are temporarily unavailable' }, { status: 503 })
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// ── Side-table fetchers ────────────────────────────────────────────────────
// Each one queries a different table and maps the result to the FeedItem shape
// so PostCard can render them without changes.

async function buildUnifiedAllFeed(
  supabase: SupabaseLike,
  feedPosts: FeedItem[],
  offset: number,
  limit: number,
  sourceWindow: number,
  userId: string | null,
  blockedUserIds: string[],
): Promise<{ posts: FeedItem[]; hasMore: boolean }> {
  const [articles, services, products] = await Promise.all([
    loadArticles(supabase, 0, sourceWindow, userId, blockedUserIds),
    loadServices(supabase, 0, sourceWindow, userId, blockedUserIds),
    loadProducts(supabase, 0, sourceWindow, userId, blockedUserIds),
  ])

  return mergeUnifiedFeedPage([...feedPosts, ...articles, ...services, ...products], offset, limit)
}

type ListingBrands = {
  businesses: Map<string, { id: string; name: string; logo_url: string | null }>
  organisations: Map<string, { id: string; name: string; slug: string | null; logo_url: string | null }>
}

async function loadListingBrands(rows: Record<string, unknown>[]): Promise<ListingBrands> {
  const businessIds = Array.from(new Set(rows
    .map(row => typeof row.business_id === 'string' ? row.business_id : null)
    .filter((id): id is string => Boolean(id))))
  const organisationIds = Array.from(new Set(rows
    .map(row => typeof row.organisation_id === 'string' ? row.organisation_id : null)
    .filter((id): id is string => Boolean(id))))
  const businesses: ListingBrands['businesses'] = new Map()
  const organisations: ListingBrands['organisations'] = new Map()
  if (businessIds.length === 0 && organisationIds.length === 0) return { businesses, organisations }

  // `businesses` has no browser SELECT policy in the production schema. Read
  // only public display columns with the server-only client, and only for
  // associations on already-filtered active listings.
  const admin = createAdminClient()
  if (businessIds.length > 0) {
    const { data, error } = await admin
      .from('businesses')
      .select('id, name, logo_url')
      .eq('status', 'active')
      .in('id', businessIds)
    if (error) {
      console.warn('[feed/posts] business listing attribution lookup skipped:', error.message)
    } else {
      for (const row of (data ?? []) as Array<{ id: string; name: string | null; logo_url: string | null }>) {
        if (row.name?.trim()) businesses.set(row.id, { id: row.id, name: row.name.trim(), logo_url: row.logo_url ?? null })
      }
    }
  }
  if (organisationIds.length > 0) {
    const { data, error } = await admin
      .from('organisations')
      .select('id, name, slug, logo_url')
      .eq('status', 'active')
      .in('id', organisationIds)
    if (error) {
      console.warn('[feed/posts] organisation listing attribution lookup skipped:', error.message)
    } else {
      for (const row of (data ?? []) as Array<{ id: string; name: string | null; slug: string | null; logo_url: string | null }>) {
        if (row.name?.trim()) organisations.set(row.id, { id: row.id, name: row.name.trim(), slug: row.slug ?? null, logo_url: row.logo_url ?? null })
      }
    }
  }
  return { businesses, organisations }
}

function listingNumber(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(number) && number >= 0 ? number : null
}

async function loadArticles(supabase: SupabaseLike, offset: number, limit: number, userId: string | null = null, blockedUserIds: string[] = []): Promise<FeedItem[]> {
  let query = supabase
    .from('articles')
    .select(`
      id, author_id, title, slug, excerpt, body, featured_image_url,
      created_at, published_at,
      posted_as_organisation_id,
      author:profiles!author_id(id, full_name, avatar_url, trust_balance, is_verified, verified_at, verification_status),
      posted_as_organisation:organisations!posted_as_organisation_id(id, name, slug, logo_url)
    `)
    .eq('status', 'published')
    .order('published_at', { ascending: false })

  // Apply blocks before pagination so hidden authors do not consume source
  // slots and silently reduce the visible organic feed window.
  if (blockedUserIds.length > 0) {
    query = query.not('author_id', 'in', `(${blockedUserIds.map(id => `"${id}"`).join(',')})`)
  }
  const { data, error } = await query.range(offset, offset + limit - 1)

  if (error) {
    console.error('[feed/posts articles]', error.message)
    return []
  }

  // Don't trust the cached articles.comment_count / clap_count columns —
  // they may have drifted from seeded data or buggy increment logic.
  // Count real rows in article_comments, feed_item_comments, and
  // article_claps for the visible article ids.
  const articleIds = (data ?? []).map((a: Record<string, unknown>) => a.id as string)
  const realCommentCounts: Record<string, number> = {}
  const realClapCounts: Record<string, number> = {}
  if (articleIds.length > 0) {
    const [commentsRes, feedItemCommentsRes, clapsRes] = await Promise.all([
      supabase.from('article_comments').select('article_id').in('article_id', articleIds),
      supabase
        .from('feed_item_comments')
        .select('item_id')
        .eq('item_type', 'article')
        .in('item_id', articleIds),
      supabase.from('article_claps').select('article_id').in('article_id', articleIds),
    ])
    for (const row of commentsRes.data ?? []) {
      const aid = (row as { article_id: string }).article_id
      realCommentCounts[aid] = (realCommentCounts[aid] ?? 0) + 1
    }
    if (feedItemCommentsRes.error) {
      // Keep the feed available while a deployment is waiting for the
      // additive side-table migration to reach production.
      console.warn('[feed/posts articles] feed item comment count skipped:', feedItemCommentsRes.error.message)
    } else {
      for (const row of feedItemCommentsRes.data ?? []) {
        const aid = (row as { item_id: string }).item_id
        realCommentCounts[aid] = (realCommentCounts[aid] ?? 0) + 1
      }
    }
    for (const row of clapsRes.data ?? []) {
      const aid = (row as { article_id: string }).article_id
      realClapCounts[aid] = (realClapCounts[aid] ?? 0) + 1
    }
  }

  const items: FeedItem[] = (data ?? []).map((a: Record<string, unknown>) => {
    // Supabase returns foreign-key joins as EITHER a single row OR a
    // one-element array depending on the relationship direction. We
    // normalise both shapes so PostCard sees a plain object or null.
    const orgRaw = a.posted_as_organisation
    const postedAsOrg = Array.isArray(orgRaw)
      ? (orgRaw[0] ?? null)
      : (orgRaw as FeedItem['posted_as_organisation']) ?? null
    return {
      id: `article-${a.id}`,
      user_id: a.author_id as string,
      type: 'article',
      content: (a.excerpt as string) ?? null,
      media_url: (a.featured_image_url as string) ?? null,
      media_type: a.featured_image_url ? 'image' : null,
      title: a.title as string,
      link_url: `/articles/${a.slug}`,
      likes_count: realClapCounts[a.id as string] ?? 0,
      comments_count: realCommentCounts[a.id as string] ?? 0,
      saves_count: 0,
      views_count: 0,
      created_at: (a.published_at as string) ?? (a.created_at as string),
      profiles: normaliseProfile(a.author),
      posted_as_organisation_id: (a.posted_as_organisation_id as string | null) ?? null,
      posted_as_organisation: postedAsOrg,
    }
  })

  return withoutBlockedAuthors(await withProfileVerificationBadges(supabase, await withSideTableReactions(supabase, items, 'article', userId)), blockedUserIds)
}

async function loadServices(supabase: SupabaseLike, offset: number, limit: number, userId: string | null = null, blockedUserIds: string[] = []): Promise<FeedItem[]> {
  // Services live in the `listings` table with product_type='service'.
  // Same canonical pattern as app/services/page.tsx and
  // app/api/admin/content/route.ts. There is no separate `services` table.
  let query = supabase
    .from('listings')
    .select(`
      id, seller_id, title, description, category, price, currency, cover_image, images,
      business_id, organisation_id, created_at,
      seller:profiles!seller_id(id, full_name, avatar_url, trust_balance, is_verified, verified_at, verification_status)
    `)
    .eq('product_type', 'service')
    .eq('status', 'active')
    .lte('created_at', new Date().toISOString())
    .order('created_at', { ascending: false })

  if (blockedUserIds.length > 0) {
    query = query.not('seller_id', 'in', `(${blockedUserIds.map(id => `"${id}"`).join(',')})`)
  }
  const { data, error } = await query.range(offset, offset + limit - 1)

  if (error) {
    console.error('[feed/posts services]', error.message)
    return []
  }

  const listingRows = (data ?? []) as Record<string, unknown>[]
  const serviceIds = listingRows.map(s => s.id as string)
  const serviceCommentCounts: Record<string, number> = {}
  const brands = await loadListingBrands(listingRows)
  if (serviceIds.length > 0) {
    const { data: comments, error: commentsError } = await supabase
      .from('feed_item_comments')
      .select('item_id')
      .eq('item_type', 'service')
      .in('item_id', serviceIds)
    if (commentsError) {
      console.warn('[feed/posts services] feed item comment count skipped:', commentsError.message)
    } else {
      for (const row of comments ?? []) {
        const serviceId = (row as { item_id: string }).item_id
        serviceCommentCounts[serviceId] = (serviceCommentCounts[serviceId] ?? 0) + 1
      }
    }
  }

  const items: FeedItem[] = listingRows.map(s => {
    const businessId = typeof s.business_id === 'string' ? s.business_id : null
    const organisationId = typeof s.organisation_id === 'string' ? s.organisation_id : null
    return buildListingFeedCard({
      id: s.id as string,
      kind: 'service',
      sellerId: typeof s.seller_id === 'string' ? s.seller_id : null,
      seller: normaliseProfile(s.seller),
      title: s.title as string,
      description: (s.description as string | null) ?? null,
      category: (s.category as string | null) ?? null,
      price: listingNumber(s.price),
      currency: (s.currency as string | null) ?? null,
      coverImage: (s.cover_image as string | null) ?? null,
      images: s.images,
      createdAt: s.created_at as string,
      organisation: organisationId ? brands.organisations.get(organisationId) ?? null : null,
      business: businessId ? brands.businesses.get(businessId) ?? null : null,
      commentsCount: serviceCommentCounts[s.id as string] ?? 0,
    })
  })

  return withoutBlockedAuthors(await withProfileVerificationBadges(supabase, await withSideTableReactions(supabase, items, 'service', userId)), blockedUserIds)
}

async function loadProducts(supabase: SupabaseLike, offset: number, limit: number, userId: string | null = null, blockedUserIds: string[] = []): Promise<FeedItem[]> {
  // Product listing values used by the marketplace are `physical` and
  // `digital`; `product` is also allowed by a legacy NOT VALID constraint.
  // Grassroots rows are intentionally excluded from this product feed.
  let query = supabase
    .from('listings')
    .select(`
      id, seller_id, title, description, category, price, currency, cover_image, images,
      business_id, organisation_id, created_at,
      seller:profiles!seller_id(id, full_name, avatar_url, trust_balance, is_verified, verified_at, verification_status)
    `)
    .in('product_type', ['physical', 'digital', 'product'])
    .eq('status', 'active')
    .lte('created_at', new Date().toISOString())
    .order('created_at', { ascending: false })

  if (blockedUserIds.length > 0) {
    query = query.not('seller_id', 'in', `(${blockedUserIds.map(id => `"${id}"`).join(',')})`)
  }
  const { data, error } = await query.range(offset, offset + limit - 1)

  if (error) {
    console.error('[feed/posts products]', error.message)
    return []
  }

  const listingRows = (data ?? []) as Record<string, unknown>[]
  const productIds = listingRows.map(product => product.id as string)
  const productCommentCounts: Record<string, number> = {}
  const brands = await loadListingBrands(listingRows)
  if (productIds.length > 0) {
    const { data: comments, error: commentsError } = await supabase
      .from('feed_item_comments')
      .select('item_id')
      .eq('item_type', 'product')
      .in('item_id', productIds)
    if (commentsError) {
      console.warn('[feed/posts products] feed item comment count skipped:', commentsError.message)
    } else {
      for (const row of comments ?? []) {
        const productId = (row as { item_id: string }).item_id
        productCommentCounts[productId] = (productCommentCounts[productId] ?? 0) + 1
      }
    }
  }

  const items: FeedItem[] = listingRows.map(product => {
    const businessId = typeof product.business_id === 'string' ? product.business_id : null
    const organisationId = typeof product.organisation_id === 'string' ? product.organisation_id : null
    return buildListingFeedCard({
      id: product.id as string,
      kind: 'product',
      sellerId: typeof product.seller_id === 'string' ? product.seller_id : null,
      seller: normaliseProfile(product.seller),
      title: product.title as string,
      description: (product.description as string | null) ?? null,
      category: (product.category as string | null) ?? null,
      price: listingNumber(product.price),
      currency: (product.currency as string | null) ?? null,
      coverImage: (product.cover_image as string | null) ?? null,
      images: product.images,
      createdAt: product.created_at as string,
      organisation: organisationId ? brands.organisations.get(organisationId) ?? null : null,
      business: businessId ? brands.businesses.get(businessId) ?? null : null,
      commentsCount: productCommentCounts[product.id as string] ?? 0,
    })
  })

  return withoutBlockedAuthors(await withProfileVerificationBadges(supabase, await withSideTableReactions(supabase, items, 'product', userId)), blockedUserIds)
}

async function fetchArticles(supabase: SupabaseLike, offset: number, limit: number, userId: string | null, blockedUserIds: string[]) {
  const items = await loadArticles(supabase, offset, limit, userId, blockedUserIds)
  return NextResponse.json({ posts: items, hasMore: items.length === limit })
}

async function fetchServices(supabase: SupabaseLike, offset: number, limit: number, userId: string | null, blockedUserIds: string[]) {
  const items = await loadServices(supabase, offset, limit + 1, userId, blockedUserIds)
  return NextResponse.json({ posts: items.slice(0, limit), hasMore: items.length > limit })
}

async function fetchProducts(supabase: SupabaseLike, offset: number, limit: number, userId: string | null, blockedUserIds: string[]) {
  const items = await loadProducts(supabase, offset, limit + 1, userId, blockedUserIds)
  return NextResponse.json({ posts: items.slice(0, limit), hasMore: items.length > limit })
}

async function fetchJobs(supabase: SupabaseLike, offset: number, limit: number, blockedUserIds: string[] = []) {
  const { data, error } = await supabase
    .from('jobs')
    .select(`
      id, poster_id, org_id, title, description, job_type, location_type, location,
      salary_min, salary_max, salary_currency, category, created_at,
      company_logo_url, company_name, company_website,
      poster:profiles!poster_id(id, full_name, avatar_url, trust_balance, is_verified, verified_at, verification_status),
      org:organisations!org_id(id, name, slug, logo_url)
    `)
    .eq('status', 'active')
    .or(REAL_JOB_SOURCE_FILTER)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)

  if (error) {
    console.error('[feed/posts jobs]', error.message)
    return NextResponse.json({ posts: [], hasMore: false })
  }

  const items: FeedItem[] = (data ?? []).map((j: Record<string, unknown>) => {
    const poster = normaliseProfile(j.poster)
    const orgRaw = j.org
    const postedAsOrg = Array.isArray(orgRaw)
      ? (orgRaw[0] ?? null)
      : (orgRaw as FeedItem['posted_as_organisation']) ?? null
    const companyLogoUrl = (j.company_logo_url as string | null) ?? null
    const companyName = ((j.company_name as string | null) ?? '').trim() || null
    const displayCompanyName = postedAsOrg?.name ?? companyName
    // External/API-ingested jobs are stored under a system/admin poster_id so
    // the FK stays valid, but the feed should visibly attribute the card to
    // the real company supplied by the job source. Keep the poster profile in
    // place for data lineage while sending explicit display metadata to
    // PostCard so David's personal profile is not shown as the job owner.
    const profilesWithCompany = displayCompanyName || companyLogoUrl
      ? {
          ...(poster ?? { id: j.poster_id as string, trust_balance: null }),
          full_name: displayCompanyName ?? poster?.full_name ?? 'FreeTrust Member',
          avatar_url: companyLogoUrl ?? postedAsOrg?.logo_url ?? poster?.avatar_url ?? null,
        }
      : poster
    const authorOverride = !postedAsOrg && displayCompanyName
      ? {
          feed_author_name: displayCompanyName,
          feed_author_avatar_url: companyLogoUrl,
          feed_author_href: `/jobs/${j.id}`,
          feed_author_subtitle: 'Job owner',
          feed_hide_personal_byline: true,
          feed_suppress_owner_menu: true,
        }
      : null
    return {
      id: `job-${j.id}`,
      user_id: j.poster_id as string,
      type: 'job',
      content: (j.description as string) ?? null,
      media_url: null,
      media_type: null,
      title: j.title as string,
      link_url: `/jobs/${j.id}`,
      likes_count: 0,
      comments_count: 0,
      saves_count: 0,
      views_count: 0,
      created_at: j.created_at as string,
      profiles: profilesWithCompany as FeedItem['profiles'],
      metadata: authorOverride,
      posted_as_organisation_id: (j.org_id as string | null) ?? null,
      posted_as_organisation: postedAsOrg,
    }
  })

  const visibleItems = withoutBlockedAuthors(await withProfileVerificationBadges(supabase, items), blockedUserIds)
  return NextResponse.json({ posts: visibleItems, hasMore: items.length === limit })
}

async function fetchEvents(supabase: SupabaseLike, offset: number, limit: number, blockedUserIds: string[] = []) {
  const { data, error } = await supabase
    .from('events')
    .select(`
      id, creator_id, title, description, starts_at, ends_at, venue_name, is_online, cover_image_url, category, organiser_name, created_at,
      creator:profiles!creator_id(id, full_name, avatar_url, trust_balance, is_verified, verified_at, verification_status)
    `)
    .eq('status', 'published')
    .or(REAL_EVENT_SOURCE_FILTER)
    .gte('starts_at', new Date().toISOString())
    .order('starts_at', { ascending: true })
    .range(offset, offset + limit - 1)

  if (error) {
    console.error('[feed/posts events]', error.message)
    return NextResponse.json({ posts: [], hasMore: false })
  }

  const items: FeedItem[] = (data ?? []).map((e: Record<string, unknown>) => {
    const organiserName = typeof e.organiser_name === 'string' && e.organiser_name.trim()
      ? e.organiser_name.trim()
      : null
    return {
      id: `event-${e.id}`,
      user_id: e.creator_id as string,
      type: 'event',
      content: (e.description as string) ?? null,
      media_url: (e.cover_image_url as string) ?? null,
      media_type: e.cover_image_url ? 'image' : null,
      title: e.title as string,
      link_url: `/events/${e.id}`,
      likes_count: 0,
      comments_count: 0,
      saves_count: 0,
      views_count: 0,
      created_at: (e.starts_at as string) ?? (e.created_at as string),
      profiles: normaliseProfile(e.creator),
      metadata: organiserName
        ? {
            feed_author_name: organiserName,
            feed_author_href: `/events/${e.id}`,
            feed_author_subtitle: 'Event organiser',
            feed_hide_personal_byline: true,
            feed_suppress_owner_menu: true,
          }
        : null,
    }
  })

  const visibleItems = withoutBlockedAuthors(await withProfileVerificationBadges(supabase, items), blockedUserIds)
  return NextResponse.json({ posts: visibleItems, hasMore: items.length === limit })
}

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json()
    const content = (body?.content ?? '').trim()
    const type = (body?.type ?? 'text').trim()
    const media_url = body?.media_url ?? null
    const media_type = body?.media_type ?? null
    const title = body?.title ?? null
    const link_url = body?.link_url ?? null

    if (!content && !media_url) {
      return NextResponse.json({ error: 'Content or media required' }, { status: 400 })
    }

    const { data: post, error: insertError } = await supabase
      .from('feed_posts')
      .insert({ user_id: user.id, type, content, media_url, media_type, title, link_url })
      .select(`
        id, user_id, type, content, media_url, media_type, title, link_url,
        trust_reward, likes_count, comments_count, saves_count, views_count, created_at,
        profiles!feed_posts_user_id_fkey(id, full_name, avatar_url, trust_balance, is_verified, verified_at, verification_status)
      `)
      .single()

    if (insertError) {
      console.error('[feed/posts POST]', insertError)
      return NextResponse.json({ error: 'Failed to create post' }, { status: 500 })
    }

    // Fan-out: notify all members of new post (fire and forget — don't await)
    const profilesData = post.profiles as { full_name?: string | null } | null
    notifyAllMembersNewPost({
      postId:         post.id,
      authorId:       user.id,
      authorName:     profilesData?.full_name ?? 'A member',
      contentPreview: (post.content ?? post.title ?? '').slice(0, 120),
    }).catch(err => console.error('[new-post fan-out]', err))

    return NextResponse.json({ success: true, post })
  } catch (err) {
    console.error('[feed/posts POST]', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
