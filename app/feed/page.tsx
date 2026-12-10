'use client'
import React, { useState, useEffect, useCallback, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import Avatar from '@/components/Avatar'
import PostCard, { FeedPost } from '@/components/PostCard'
import StoriesBar from '@/components/stories/StoriesBar'
import { createClient } from '@/lib/supabase/client'
import SalesAiOneSponsoredCard from '@/components/ads/SalesAiOneSponsoredCard'
import PaidAdSponsoredCard, { type PaidAdDelivery } from '@/components/ads/PaidAdSponsoredCard'
import AdsRightRailPlacement from '@/components/ads/AdsRightRailPlacement'
import { isFreeTrustAdminEmail } from '@/lib/admin/emails'

// ── Types ─────────────────────────────────────────────────────────────────────

type FeedScope = 'discover' | 'following'
type Filter = 'all' | 'photos' | 'videos' | 'articles' | 'services' | 'products' | 'jobs' | 'events' | 'trending'

const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all',      label: 'All'      },
  { key: 'photos',   label: 'Photos'   },
  { key: 'videos',   label: 'Videos'   },
  { key: 'articles', label: 'Articles' },
  { key: 'services', label: 'Services' },
  { key: 'products', label: 'Products' },
  { key: 'jobs',     label: 'Jobs'     },
  { key: 'events',   label: 'Events'   },
  { key: 'trending', label: 'Trending' },
]

const TRENDING_TAGS = ['#TrustEconomy', '#FreelanceLife', '#ImpactInvesting', '#BuildInPublic', '#SustainableBusiness', '#CreatorEconomy']
const PULL_REFRESH_THRESHOLD = 78
const PULL_REFRESH_MAX = 118
const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, [role="button"]'

const isInteractiveTarget = (target: EventTarget | null) => {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR))
}

const isAndroidRuntime = () => {
  if (typeof navigator === 'undefined') return false
  return /Android/i.test(navigator.userAgent || '')
}

const EMPTY_META: Record<Filter, { icon: string; title: string; sub: string }> = {
  all:      { icon: '🌱', title: 'No posts yet',         sub: 'Be the first to share something!' },
  photos:   { icon: '📷', title: 'No photos yet',        sub: 'Share a photo to get this filter going.' },
  videos:   { icon: '🎬', title: 'No videos yet',        sub: 'Upload a video to be the first.' },
  articles: { icon: '📰', title: 'No articles yet',      sub: 'Publish an article to get featured here.' },
  services: { icon: '🛠',  title: 'No services yet',      sub: 'List a service to get discovered.' },
  products: { icon: '📦', title: 'No products yet',      sub: 'List a product to get discovered.' },
  jobs:     { icon: '💼', title: 'No active jobs',       sub: 'Post a job to find collaborators.' },
  events:   { icon: '📅', title: 'No upcoming events',   sub: 'Create an event to bring people together.' },
  trending: { icon: '🔥', title: 'Nothing trending yet', sub: 'Posts from the last 24 hours will appear here once they get likes and comments.' },
}

// ── Composer ──────────────────────────────────────────────────────────────────
// Note: the previous version of this card had a row of quick-action icons
// (Photo / Video / Article / Job / Event / Listing) that navigated to
// /create?type=X. Those labels were almost identical to the filter pills
// rendered just below the composer, so users were clicking them expecting
// to filter the feed and getting navigated to the create page instead.
// We removed the icon row — the "What's on your mind?" button still goes
// to /create where the type picker lives.

function ComposerCard() {
  const router   = useRouter()
  const supabase = createClient()
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null)
  const [userName,  setUserName]  = useState<string | null>(null)
  const [signedIn, setSignedIn] = useState(false)

  useEffect(() => {
    const load = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession()
        if (session?.user) {
          setSignedIn(true)
          const { data } = await supabase.from('profiles').select('full_name, avatar_url').eq('id', session.user.id).maybeSingle()
          setAvatarUrl(data?.avatar_url ?? null)
          setUserName(data?.full_name ?? null)
        } else {
          setSignedIn(false)
          setAvatarUrl(null)
          setUserName(null)
        }
      } catch { /* silent */ }
    }
    load()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div style={{ background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: '14px', padding: '1rem 1.25rem', marginBottom: '0.85rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
        <Avatar url={avatarUrl} name={userName} size={40} />
        <button
          onClick={() => router.push(signedIn ? '/create' : '/login?redirect=%2Fcreate')}
          style={{ flex: 1, textAlign: 'left', background: 'var(--ft-bg)', border: '1px solid var(--ft-border-strong)', borderRadius: '999px', padding: '0.65rem 1.1rem', fontSize: '0.9rem', color: 'var(--ft-text-faint)', cursor: 'pointer', outline: 'none', fontFamily: 'inherit' }}
        >
          {signedIn ? 'What\'s on your mind?' : 'Sign in to post on FreeTrust'}
        </button>
        <button
          onClick={() => router.push(signedIn ? '/create' : '/login?redirect=%2Fcreate')}
          style={{ flexShrink: 0, background: 'var(--ft-accent)', color: 'var(--ft-bg)', border: 'none', borderRadius: 8, padding: '0.55rem 1rem', fontSize: '0.85rem', fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' }}
          title={signedIn ? 'Create a new post' : 'Sign in to create a post'}
        >
          {signedIn ? '+ Post' : 'Sign in'}
        </button>
      </div>
    </div>
  )
}

// ── Main Page ─────────────────────────────────────────────────────────────────

// Read initial filter from URL once on mount. Server-rendered first paint
// always sees `all` to avoid hydration mismatches; the effect below restores
// the URL filter on the client.
const VALID_FILTERS: Filter[] = ['all', 'photos', 'videos', 'articles', 'services', 'products', 'jobs', 'events', 'trending']

type PaidAdRequestContext = {
  key: string
  generation: number
  requestedSlots: Set<number>
  cadence: number | null
}

function paidAdSlotForOrganicPostCount(organicPostCount: number, cadence: number | null): number | null {
  if (!cadence || ![4, 5].includes(cadence)) return null
  // Keep the existing Sales AI One partner placement after organic post 4.
  // Paid placements begin only after the configured number of further organic
  // posts, then continue at that same server-controlled cadence.
  const firstPaidPostCount = 4 + cadence
  if (organicPostCount < firstPaidPostCount) return null
  const organicPostsSinceFirstPaidSlot = organicPostCount - firstPaidPostCount
  if (organicPostsSinceFirstPaidSlot % cadence !== 0) return null
  return Math.floor(organicPostsSinceFirstPaidSlot / cadence) + 1
}

function isPaidAdDelivery(value: unknown): value is PaidAdDelivery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const delivery = value as Record<string, unknown>
  return typeof delivery.campaignId === 'string'
    && typeof delivery.campaignName === 'string'
    && typeof delivery.objective === 'string'
    && typeof delivery.headline === 'string'
    && typeof delivery.description === 'string'
    && typeof delivery.deliveryToken === 'string'
    && (delivery.mediaUrl === null || typeof delivery.mediaUrl === 'string')
    && (delivery.mediaType === null || delivery.mediaType === 'image' || delivery.mediaType === 'video')
}

export default function FeedPage() {
  const [posts,         setPosts]         = useState<FeedPost[]>([])
  const [page,          setPage]          = useState(1)
  const [hasMore,       setHasMore]       = useState(true)
  const [loading,       setLoading]       = useState(true)
  const [loadingMore,   setLoadingMore]   = useState(false)
  const [refreshing,    setRefreshing]    = useState(false)
  const [pullDistance,  setPullDistance]  = useState(0)
  const [scope,         setScope]         = useState<FeedScope>('discover')
  const [activeFilter,  setActiveFilter]  = useState<Filter>('all')
  const [currentUserId, setCurrentUserId] = useState<string | undefined>(undefined)
  const [canModerateContent, setCanModerateContent] = useState(false)
  const [newPostsAvailable, setNewPostsAvailable] = useState(0)
  const [paidAdCadence, setPaidAdCadence] = useState<number | null>(null)
  const [paidAdsBySlot, setPaidAdsBySlot] = useState<Record<number, PaidAdDelivery | null>>({})
  const [paidAdsUnavailable, setPaidAdsUnavailable] = useState(false)
  const [paidAdRefreshKey, setPaidAdRefreshKey] = useState(0)
  const newestSeenAtRef = useRef<string | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const pullStartYRef = useRef<number | null>(null)
  const pullActiveRef = useRef(false)
  const penDragRef = useRef<{ active: boolean; startY: number; lastY: number; total: number }>({ active: false, startY: 0, lastY: 0, total: 0 })
  const paidAdRequestContextRef = useRef<PaidAdRequestContext>({ key: '', generation: 0, requestedSlots: new Set(), cadence: null })

  // ── URL <-> filter sync ──
  // On mount, restore filter from ?filter=X. After mount, every filter
  // change writes back to the URL via replaceState (no navigation).
  useEffect(() => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    const fromUrl = params.get('filter') as Filter | null
    if (fromUrl && VALID_FILTERS.includes(fromUrl)) {
      setActiveFilter(fromUrl)
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    if (activeFilter === 'all') {
      params.delete('filter')
    } else {
      params.set('filter', activeFilter)
    }
    const qs = params.toString()
    const newUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname
    window.history.replaceState(null, '', newUrl)
  }, [activeFilter])

  // Server param: when scope=following, override the filter param
  const apiFilter = scope === 'following' && activeFilter === 'all' ? 'following' : activeFilter
  const signedIn = Boolean(currentUserId)

  const fetchPosts = useCallback(async (pageNum: number, append = false) => {
    try {
      const res  = await fetch(`/api/feed/posts?page=${pageNum}&filter=${apiFilter}`, { cache: 'no-store' })
      const data = await res.json()
      const newPosts: FeedPost[] = (data.posts ?? []).map((p: Record<string, unknown>) => ({
        ...p,
        profiles: Array.isArray(p.profiles) ? (p.profiles[0] ?? null) : (p.profiles ?? null),
      }))
      setPosts(prev => append ? [...prev, ...newPosts] : newPosts)
      setHasMore(data.hasMore ?? false)
      // Track the newest created_at we've seen so realtime can compare
      if (!append && newPosts.length > 0) {
        newestSeenAtRef.current = newPosts[0].created_at
        setNewPostsAvailable(0)
      }
    } catch { /* silent */ }
    finally { setLoading(false); setLoadingMore(false) }
  }, [apiFilter])

  const requestPaidAdSlot = useCallback(async (slot: number, generation: number) => {
    const markUnavailable = () => {
      setPaidAdsUnavailable(true)
      if (slot === 1) setPaidAdCadence(4)
      setPaidAdsBySlot(previous => ({ ...previous, [slot]: null }))
    }

    try {
      const response = await fetch('/api/ads/deliveries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        // No user, cookie, or visitor identifier is included in the payload.
        body: JSON.stringify({}),
      })
      const rawPayload = await response.json().catch(() => null)
      const payload = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? rawPayload as Record<string, unknown>
        : null

      const context = paidAdRequestContextRef.current
      if (context.generation !== generation) return
      if (!response.ok || !payload) {
        markUnavailable()
        return
      }

      const cadence = payload.organicPostsBetweenAds
      if (cadence !== 4 && cadence !== 5) {
        markUnavailable()
        return
      }

      if (slot === 1) {
        context.cadence = cadence
        setPaidAdCadence(cadence)
      } else if (context.cadence !== cadence) {
        // If the admin cadence changes mid-feed, do not risk placing a token at
        // the wrong interval. A refresh will start a new cadence window.
        markUnavailable()
        return
      }

      setPaidAdsBySlot(previous => ({
        ...previous,
        [slot]: isPaidAdDelivery(payload.delivery) ? payload.delivery : null,
      }))
    } catch {
      if (paidAdRequestContextRef.current.generation === generation) markUnavailable()
    }
  }, [])

  // A new feed scope/filter or explicit pull-to-refresh starts a fresh random
  // per-placement token set. Tokens are never derived from visitor identity.
  useEffect(() => {
    const key = `${scope}:${activeFilter}:${paidAdRefreshKey}`
    const previous = paidAdRequestContextRef.current
    if (previous.key === key) return

    paidAdRequestContextRef.current = {
      key,
      generation: previous.generation + 1,
      requestedSlots: new Set<number>(),
      cadence: null,
    }
    setPaidAdCadence(null)
    setPaidAdsBySlot({})
    setPaidAdsUnavailable(false)
  }, [scope, activeFilter, paidAdRefreshKey])

  // Fetch the first delivery only once the existing partner slot is in view of
  // the loaded feed. The public endpoint also supplies the admin-controlled
  // cadence, so subsequent placements can be spaced correctly.
  useEffect(() => {
    if (
      scope !== 'discover'
      || activeFilter !== 'all'
      || loading
      || posts.length < 4
      || paidAdCadence !== null
      || paidAdsUnavailable
    ) return

    const context = paidAdRequestContextRef.current
    if (context.requestedSlots.has(1)) return
    context.requestedSlots.add(1)
    void requestPaidAdSlot(1, context.generation)
  }, [scope, activeFilter, loading, posts.length, paidAdCadence, paidAdsUnavailable, requestPaidAdSlot])

  // Request only the paid slots that can be reached in the organic posts
  // already loaded; later pages extend the same cadence without changing it.
  useEffect(() => {
    if (
      scope !== 'discover'
      || activeFilter !== 'all'
      || loading
      || !paidAdCadence
      || paidAdsUnavailable
    ) return

    const firstPaidPostCount = 4 + paidAdCadence
    if (posts.length < firstPaidPostCount) return
    const lastReachableSlot = Math.floor((posts.length - firstPaidPostCount) / paidAdCadence) + 1
    const context = paidAdRequestContextRef.current

    for (let slot = 1; slot <= lastReachableSlot; slot += 1) {
      if (context.requestedSlots.has(slot)) continue
      context.requestedSlots.add(slot)
      void requestPaidAdSlot(slot, context.generation)
    }
  }, [scope, activeFilter, loading, posts.length, paidAdCadence, paidAdsUnavailable, requestPaidAdSlot])

  // Load current user ID once on mount for delete ownership checks.
  // Do not trust a cached ID before Supabase confirms an active session: a
  // logged-out browser can otherwise keep stale owner/profile UI visible.
  useEffect(() => {
    const supabase = createClient()
    supabase.auth.getUser().then(({ data }) => {
      if (data.user) {
        setCurrentUserId(data.user.id)
        setCanModerateContent(isFreeTrustAdminEmail(data.user.email))
        sessionStorage.setItem('ft_uid', data.user.id)
      } else {
        setCurrentUserId(undefined)
        setCanModerateContent(false)
        sessionStorage.removeItem('ft_uid')
      }
    }).catch(() => {})
  }, [])

  // Re-fetch when scope or filter changes
  useEffect(() => {
    setLoading(true); setPage(1)
    fetchPosts(1, false)
  }, [scope, activeFilter, fetchPosts])

  const loadMore = useCallback(async () => {
    if (loadingMore || loading || !hasMore) return
    setLoadingMore(true)
    const next = page + 1
    setPage(next)
    await fetchPosts(next, true)
  }, [loadingMore, loading, hasMore, page, fetchPosts])

  // ── Infinite scroll via IntersectionObserver ──
  useEffect(() => {
    const node = sentinelRef.current
    if (!node) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) loadMore()
      },
      { rootMargin: '600px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [loadMore])

  // ── Realtime: notify when new posts are inserted ──
  // Only fires for the Discover/All view (not when filtered to a side table).
  useEffect(() => {
    if (activeFilter !== 'all') return
    const supabase = createClient()
    const channel = supabase
      .channel('feed_posts_inserts')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'feed_posts' },
        (payload) => {
          const newCreated = (payload.new as { created_at?: string; user_id?: string })?.created_at
          const newUserId  = (payload.new as { user_id?: string })?.user_id
          if (!newCreated) return
          // Don't toast the user about their own post
          if (newUserId && newUserId === currentUserId) return
          if (!newestSeenAtRef.current || newCreated > newestSeenAtRef.current) {
            setNewPostsAvailable(c => c + 1)
          }
        }
      )
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [activeFilter, currentUserId])

  const refreshFromTop = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    setNewPostsAvailable(0)
    setLoading(true)
    setPage(1)
    setPaidAdRefreshKey(current => current + 1)
    await fetchPosts(1, false)
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' })
    setRefreshing(false)
  }, [fetchPosts, refreshing])

  const handleTouchStart = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    // Android Chrome/WebView can stall native document scrolling when React
    // touch handlers sit on the full feed root. Leave Android scrolling fully
    // native and keep the custom pull-to-refresh only for platforms that do
    // not report the feed getting stuck.
    if (isAndroidRuntime()) return
    if (loading || refreshing || window.scrollY > 2) return
    if (isInteractiveTarget(event.target)) return
    pullStartYRef.current = event.touches[0]?.clientY ?? null
    pullActiveRef.current = false
  }, [loading, refreshing])

  const handleTouchMove = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    if (isAndroidRuntime()) return
    if (pullStartYRef.current === null || loading || refreshing || window.scrollY > 2) return
    const currentY = event.touches[0]?.clientY ?? pullStartYRef.current
    const delta = currentY - pullStartYRef.current
    if (delta <= 0) {
      setPullDistance(0)
      pullActiveRef.current = false
      return
    }
    const eased = Math.min(PULL_REFRESH_MAX, Math.round(Math.pow(delta, 0.82) * 2.25))
    setPullDistance(eased)
    pullActiveRef.current = eased >= PULL_REFRESH_THRESHOLD
  }, [loading, refreshing])

  const handleTouchEnd = useCallback(async () => {
    if (isAndroidRuntime()) return
    const shouldRefresh = pullActiveRef.current && pullDistance >= PULL_REFRESH_THRESHOLD
    pullStartYRef.current = null
    pullActiveRef.current = false
    if (!shouldRefresh) {
      setPullDistance(0)
      return
    }
    setPullDistance(PULL_REFRESH_THRESHOLD)
    await refreshFromTop()
    setPullDistance(0)
  }, [pullDistance, refreshFromTop])

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    // Android styluses/S Pens can arrive as pointerType="pen" rather than
    // regular touch scrolling. Provide a small manual scroll fallback so a
    // pen drag moves the feed just like a finger, while leaving normal touch
    // and mouse wheel behavior untouched.
    if (event.pointerType !== 'pen' || isInteractiveTarget(event.target)) return
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* noop */ }
    penDragRef.current = { active: true, startY: event.clientY, lastY: event.clientY, total: 0 }
    pullStartYRef.current = window.scrollY <= 2 ? event.clientY : null
    pullActiveRef.current = false
  }, [])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = penDragRef.current
    if (!drag.active || event.pointerType !== 'pen') return

    const dy = event.clientY - drag.lastY
    drag.lastY = event.clientY
    drag.total += Math.abs(dy)

    if (window.scrollY <= 2 && event.clientY > drag.startY) {
      const pullDelta = event.clientY - drag.startY
      const eased = Math.min(PULL_REFRESH_MAX, Math.round(Math.pow(pullDelta, 0.82) * 2.25))
      setPullDistance(eased)
      pullActiveRef.current = eased >= PULL_REFRESH_THRESHOLD
      event.preventDefault()
      return
    }

    setPullDistance(0)
    pullActiveRef.current = false
    window.scrollBy({ top: -dy, behavior: 'auto' })
    event.preventDefault()
  }, [])

  const finishPenDrag = useCallback(async (event?: React.PointerEvent<HTMLDivElement>) => {
    const drag = penDragRef.current
    if (!drag.active) return
    const shouldRefresh = pullActiveRef.current && pullDistance >= PULL_REFRESH_THRESHOLD
    penDragRef.current = { active: false, startY: 0, lastY: 0, total: 0 }
    pullStartYRef.current = null
    pullActiveRef.current = false
    if (event && drag.total > 6) event.preventDefault()
    if (!shouldRefresh) {
      setPullDistance(0)
      return
    }
    setPullDistance(PULL_REFRESH_THRESHOLD)
    await refreshFromTop()
    setPullDistance(0)
  }, [pullDistance, refreshFromTop])

  return (
    <div
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={() => { pullStartYRef.current = null; pullActiveRef.current = false; setPullDistance(0) }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPenDrag}
      onPointerCancel={() => { penDragRef.current = { active: false, startY: 0, lastY: 0, total: 0 }; pullStartYRef.current = null; pullActiveRef.current = false; setPullDistance(0) }}
      className="feed-scroll-root"
      style={{ minHeight: '100vh', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontFamily: 'system-ui, sans-serif', overscrollBehaviorY: 'auto', touchAction: 'pan-y', WebkitOverflowScrolling: 'touch' }}
    >
      <style>{`
        html, body { overscroll-behavior-y: auto; }
        .feed-scroll-root { min-height: 100vh; min-height: 100dvh; }
        .feed-grid { display: grid; grid-template-columns: 1fr 272px; gap: 1.5rem; max-width: 1080px; margin: 0 auto; padding: 1.5rem; align-items: start; }
        .feed-main-col { min-width: 0; width: 100%; overflow: hidden; }
        .feed-sidebar-col { position: sticky; top: 110px; display: flex; flex-direction: column; gap: 1rem; }
        .feed-content-ad { margin: 0 0 0.85rem; }
        @media (max-width: 800px) {
          .feed-grid { grid-template-columns: 1fr !important; padding: 0 !important; gap: 0; max-width: none !important; }
          .feed-main-col { overflow: visible !important; }
          .feed-sidebar-col { display: none !important; }
          .feed-main-col > div:not(.feed-filter-pills) { margin-left: 0.75rem; margin-right: 0.75rem; }
          .feed-filter-pills { padding-left: 0.75rem; padding-right: 0.75rem; }
          .ft-post-card { border-left: 0 !important; border-right: 0 !important; border-radius: 0 !important; }
          .ft-post-card .ft-post-media-wrap { padding-left: 0 !important; padding-right: 0 !important; }
          .ft-post-card .ft-photo-carousel-frame { border-left: 0 !important; border-right: 0 !important; border-radius: 0 !important; }
        }
        .feed-filter-pills { display: flex; gap: 0.4rem; overflow-x: auto; -webkit-overflow-scrolling: touch; padding-bottom: 4px; margin-bottom: 1rem; scrollbar-width: none; }
        .feed-filter-pills::-webkit-scrollbar { display: none; }
        .feed-filter-pills button { flex-shrink: 0; }
      `}</style>

      {/* Pull-to-refresh indicator for mobile/PWA users */}
      <div
        aria-live="polite"
        aria-label={refreshing ? 'Refreshing newsfeed' : pullDistance >= PULL_REFRESH_THRESHOLD ? 'Release to refresh newsfeed' : 'Pull down to refresh newsfeed'}
        style={{
          position: 'fixed',
          top: 88,
          left: '50%',
          transform: `translate(-50%, ${Math.max(-46, pullDistance - 72)}px)`,
          opacity: pullDistance > 8 || refreshing ? 1 : 0,
          pointerEvents: 'none',
          zIndex: 120,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 13px',
          borderRadius: 999,
          border: '1px solid rgba(56,189,248,0.32)',
          background: 'rgba(15,23,42,0.94)',
          color: pullDistance >= PULL_REFRESH_THRESHOLD || refreshing ? 'var(--ft-accent)' : 'var(--ft-text-secondary)',
          boxShadow: '0 12px 30px rgba(0,0,0,0.38), 0 0 22px rgba(56,189,248,0.16)',
          fontSize: 12,
          fontWeight: 800,
          transition: refreshing ? 'opacity 160ms ease' : 'opacity 120ms ease, transform 120ms ease',
        }}
      >
        <span style={{ display: 'inline-flex', transform: refreshing ? 'rotate(360deg)' : `rotate(${Math.min(180, pullDistance * 1.8)}deg)`, transition: refreshing ? 'transform 650ms linear' : 'transform 120ms ease' }}>↻</span>
        <span>{refreshing ? 'Refreshing…' : pullDistance >= PULL_REFRESH_THRESHOLD ? 'Release to refresh' : 'Pull to refresh'}</span>
      </div>

      {/* New posts toast */}
      {newPostsAvailable > 0 && (
        <button
          onClick={refreshFromTop}
          style={{
            position: 'fixed', top: 78, left: '50%', transform: 'translateX(-50%)', zIndex: 100,
            background: 'var(--ft-accent)', color: 'var(--ft-bg)', border: 'none', borderRadius: 999,
            padding: '0.55rem 1.2rem', fontSize: '0.83rem', fontWeight: 700, cursor: 'pointer',
            boxShadow: '0 8px 24px rgba(56,189,248,0.4)', fontFamily: 'inherit',
          }}
        >
          ↑ {newPostsAvailable === 1 ? '1 new post' : `${newPostsAvailable} new posts`}
        </button>
      )}

      <div className="feed-grid">
        <main className="feed-main-col">
          <StoriesBar currentUserId={currentUserId} />
          <ComposerCard />

          {/* Discover / Following toggle */}
          <div style={{ display: 'flex', gap: 4, background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 10, padding: 4, marginBottom: '0.85rem' }}>
            {(['discover', 'following'] as const).map(s => {
              const active = scope === s
              return (
                <button
                  key={s}
                  onClick={() => { setScope(s); setActiveFilter('all') }}
                  style={{
                    flex: 1, padding: '0.55rem 1rem', borderRadius: 7, border: 'none', cursor: 'pointer',
                    fontSize: '0.85rem', fontWeight: active ? 700 : 500,
                    background: active ? 'var(--ft-bg)' : 'transparent',
                    color: active ? 'var(--ft-accent)' : 'var(--ft-text-tertiary)',
                    fontFamily: 'inherit', transition: 'all 0.15s',
                  }}
                >
                  {s === 'discover' ? '✨ Discover' : '👥 Following'}
                </button>
              )
            })}
          </div>

          {/* Filter pills */}
          <div className="feed-filter-pills">
            {FILTERS.map(({ key, label }) => {
              const isActive = activeFilter === key
              return (
                <button
                  key={key}
                  onClick={() => setActiveFilter(key)}
                  style={{ padding: '0.28rem 0.85rem', borderRadius: '999px', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', background: isActive ? 'var(--ft-accent)' : 'transparent', color: isActive ? 'var(--ft-bg)' : 'var(--ft-text-tertiary)', border: `1px solid ${isActive ? 'var(--ft-accent)' : 'var(--ft-border-strong)'}`, transition: 'all 0.15s', fontFamily: 'inherit' }}
                >
                  {label}
                </button>
              )
            })}
          </div>

          {loading ? (
            // Skeleton cards
            Array.from({ length: 4 }).map((_, i) => (
              <div key={i} style={{ background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 14, padding: '14px 16px', marginBottom: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                  <div style={{ width: 42, height: 42, borderRadius: '50%', background: 'var(--ft-border-strong)' }} />
                  <div style={{ flex: 1 }}>
                    <div style={{ width: '40%', height: 12, background: 'var(--ft-border-strong)', borderRadius: 6, marginBottom: 6 }} />
                    <div style={{ width: '25%', height: 10, background: 'var(--ft-border-strong)', borderRadius: 6 }} />
                  </div>
                </div>
                <div style={{ height: 14, background: 'var(--ft-border-strong)', borderRadius: 6, marginBottom: 8 }} />
                <div style={{ height: 14, background: 'var(--ft-border-strong)', borderRadius: 6, width: '85%', marginBottom: 8 }} />
                <div style={{ height: 14, background: 'var(--ft-border-strong)', borderRadius: 6, width: '60%' }} />
              </div>
            ))
          ) : posts.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '4rem 2rem', color: 'var(--ft-text-tertiary)', background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 14 }}>
              <div style={{ fontSize: '3rem', marginBottom: '1rem' }}>
                {scope === 'following' && activeFilter === 'all' ? '👥' : EMPTY_META[activeFilter].icon}
              </div>
              <h3 style={{ color: 'var(--ft-text-secondary)', marginBottom: '0.5rem' }}>
                {scope === 'following' && activeFilter === 'all'
                  ? 'No posts from people you follow yet'
                  : EMPTY_META[activeFilter].title}
              </h3>
              <p style={{ marginBottom: '1.5rem' }}>
                {scope === 'following' && activeFilter === 'all'
                  ? 'Find collaborators to follow on the People page, then their posts will appear here.'
                  : signedIn ? EMPTY_META[activeFilter].sub : 'Sign in to create the first post in this view.'}
              </p>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                {scope === 'following' && activeFilter === 'all' ? (
                  <>
                    <Link href="/collab/people" style={{ padding: '0.6rem 1.4rem', borderRadius: '8px', background: 'var(--ft-accent)', color: 'var(--ft-bg)', fontWeight: 700, fontSize: '0.9rem', textDecoration: 'none' }}>Find people</Link>
                    <button onClick={() => setScope('discover')} style={{ padding: '0.6rem 1.4rem', borderRadius: '8px', background: 'transparent', border: '1px solid rgba(56,189,248,0.3)', color: 'var(--ft-accent)', fontWeight: 600, fontSize: '0.9rem', cursor: 'pointer', fontFamily: 'inherit' }}>Browse Discover</button>
                  </>
                ) : (
                  <Link href={signedIn ? '/create' : '/login?redirect=%2Fcreate'} style={{ padding: '0.6rem 1.4rem', borderRadius: '8px', background: 'var(--ft-accent)', color: 'var(--ft-bg)', fontWeight: 700, fontSize: '0.9rem', textDecoration: 'none' }}>{signedIn ? 'Create a post' : 'Sign in to post'}</Link>
                )}
              </div>
            </div>
          ) : (
            <>
              {posts.map((post, index) => {
                const paidAdSlot = scope === 'discover' && activeFilter === 'all'
                  ? paidAdSlotForOrganicPostCount(index + 1, paidAdCadence)
                  : null
                const paidAd = paidAdSlot ? paidAdsBySlot[paidAdSlot] : null

                return (
                  <React.Fragment key={post.id}>
                    <PostCard
                      post={post}
                      currentUserId={currentUserId}
                      canModerateContent={canModerateContent}
                      onDelete={(id) => setPosts(prev => prev.filter(p => p.id !== id))}
                      onBlockAuthor={(blockedAuthorId) => setPosts(prev => prev.filter(p => (p.user_id ?? p.author_id) !== blockedAuthorId))}
                    />
                    {index === 3 && scope === 'discover' && activeFilter === 'all' ? (
                      <div className="feed-content-ad"><SalesAiOneSponsoredCard placement="feed-inline" /></div>
                    ) : null}
                    {paidAd ? (
                      <div className="feed-content-ad"><PaidAdSponsoredCard delivery={paidAd} /></div>
                    ) : null}
                  </React.Fragment>
                )
              })}
              {/* Infinite scroll sentinel */}
              <div ref={sentinelRef} style={{ height: 1 }} />
              {loadingMore && (
                <div style={{ textAlign: 'center', padding: '1rem', color: 'var(--ft-text-tertiary)', fontSize: '0.85rem' }}>Loading more…</div>
              )}
              {!hasMore && posts.length > 0 && (
                <div style={{ textAlign: 'center', padding: '1.25rem', color: 'var(--ft-text-faint)', fontSize: '0.82rem' }}>You&rsquo;re all caught up ✨</div>
              )}
            </>
          )}
        </main>

        <aside className="feed-sidebar-col">
          <div style={{ background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: '12px', padding: '1.25rem' }}>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, marginBottom: '0.75rem', color: 'var(--ft-text)' }}>Trending Topics</div>
            {TRENDING_TAGS.map(tag => (
              <Link key={tag} href={`/search?q=${encodeURIComponent(tag)}`} style={{ display: 'block', padding: '0.4rem 0', fontSize: '0.83rem', color: 'var(--ft-accent)', textDecoration: 'none', borderBottom: '1px solid rgba(56,189,248,0.06)' }}>{tag}</Link>
            ))}
          </div>
          <AdsRightRailPlacement refreshKey={paidAdRefreshKey} />
          <div style={{ background: 'rgba(56,189,248,0.05)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: '12px', padding: '1.25rem' }}>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, marginBottom: '0.5rem', color: 'var(--ft-text)' }}>✨ Discover</div>
            <p style={{ fontSize: '0.82rem', color: 'var(--ft-text-tertiary)', lineHeight: 1.5, marginBottom: '0.75rem' }}>The Discover feed shows the latest real FreeTrust activity, including posts, hosted activities, member services and products, and published articles, in one continuous feed.</p>
            <button onClick={() => { setScope('discover'); setActiveFilter('all') }} style={{ display: 'block', width: '100%', padding: '0.5rem', borderRadius: 7, border: '1px solid rgba(56,189,248,0.2)', background: 'transparent', color: 'var(--ft-accent)', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>Open All</button>
          </div>
        </aside>
      </div>
    </div>
  )
}
