export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import {
  isMemberUuid,
  shapeCommunicationPreferences,
  shapeMemberSummary,
  type MemberProfileRecord,
} from '@/lib/admin/member-crm'

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }
const PROFILE_COLUMNS = [
  'id', 'email', 'full_name', 'first_name', 'last_name', 'username', 'account_type',
  'country', 'region', 'city', 'location', 'avatar_url', 'bio', 'created_at',
  'last_seen_at', 'onboarding_complete', 'hobbies', 'deleted_at', 'is_verified',
  'verification_status', 'referral_code', 'referred_by', 'notification_prefs',
].join(',')

type CountResult = { count: number | null; error: { message: string } | null }
type CountValue = { source: string; count: number | null; failed: boolean }

async function exactCount(source: string, query: PromiseLike<CountResult>): Promise<CountValue> {
  try {
    const result = await query
    if (result.error) {
      console.error(`[admin/members] ${source} count failed:`, result.error.message)
      return { source, count: null, failed: true }
    }
    return { source, count: result.count ?? 0, failed: false }
  } catch (error) {
    console.error(`[admin/members] ${source} count failed:`, error)
    return { source, count: null, failed: true }
  }
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) {
    auth.response.headers.set('Cache-Control', NO_STORE['Cache-Control'])
    return auth.response
  }

  const { id } = await params
  if (!isMemberUuid(id)) return NextResponse.json({ error: 'Invalid member ID' }, { status: 400, headers: NO_STORE })

  try {
    const admin = createAdminClient()
    const { data: rawProfile, error: profileError } = await admin.from('profiles')
      .select(PROFILE_COLUMNS)
      .eq('id', id)
      .maybeSingle()

    if (profileError) {
      console.error('[admin/members] profile query failed:', profileError.message)
      return NextResponse.json({ error: 'Could not load member profile' }, { status: 503, headers: NO_STORE })
    }
    if (!rawProfile) return NextResponse.json({ error: 'Member not found' }, { status: 404, headers: NO_STORE })

    const profile = rawProfile as unknown as MemberProfileRecord
    const counts = await Promise.all([
      exactCount('product listings', admin.from('listings').select('id', { count: 'exact', head: true }).eq('seller_id', id).eq('product_type', 'product')),
      exactCount('active product listings', admin.from('listings').select('id', { count: 'exact', head: true }).eq('seller_id', id).eq('product_type', 'product').eq('status', 'active')),
      exactCount('service listings', admin.from('listings').select('id', { count: 'exact', head: true }).eq('seller_id', id).eq('product_type', 'service')),
      exactCount('active service listings', admin.from('listings').select('id', { count: 'exact', head: true }).eq('seller_id', id).eq('product_type', 'service').eq('status', 'active')),
      exactCount('buyer orders', admin.from('orders').select('id', { count: 'exact', head: true }).eq('buyer_id', id)),
      exactCount('direct seller orders', admin.from('orders').select('id', { count: 'exact', head: true }).eq('seller_id', id)),
      exactCount('seller basket items', admin.from('order_items').select('id', { count: 'exact', head: true }).eq('seller_id', id)),
      exactCount('reviews given', admin.from('reviews').select('id', { count: 'exact', head: true }).eq('reviewer_id', id)),
      exactCount('reviews received', admin.from('reviews').select('id', { count: 'exact', head: true }).eq('reviewee_id', id)),
      exactCount('feed posts', admin.from('feed_posts').select('id', { count: 'exact', head: true }).eq('user_id', id)),
      exactCount('feed comments', admin.from('feed_comments').select('id', { count: 'exact', head: true }).eq('user_id', id)),
      exactCount('referrals', admin.from('referrals').select('id', { count: 'exact', head: true }).eq('referrer_id', id)),
      exactCount('completed referrals', admin.from('referrals').select('id', { count: 'exact', head: true }).eq('referrer_id', id).eq('status', 'completed')),
    ])

    const countBySource = new Map(counts.map(row => [row.source, row.count]))
    const warnings = counts.filter(row => row.failed).map(row => `${row.source} count is temporarily unavailable.`)
    const [balanceResult, activityResult, referrerResult] = await Promise.all([
      admin.from('trust_balances').select('balance,lifetime').eq('user_id', id).maybeSingle(),
      admin.from('analytics_events').select('event_type,entity_type,created_at').eq('actor_id', id).order('created_at', { ascending: false }).limit(50),
      profile.referred_by
        ? admin.from('profiles').select('id,full_name,first_name,last_name,username').eq('id', profile.referred_by).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ])

    if (balanceResult.error) {
      console.error('[admin/members] TrustCoin balance query failed:', balanceResult.error.message)
      warnings.push('TrustCoin balance is temporarily unavailable.')
    }
    if (activityResult.error) {
      console.error('[admin/members] tracked activity query failed:', activityResult.error.message)
      warnings.push('Tracked activity history is temporarily unavailable.')
    }
    if (referrerResult.error) {
      console.error('[admin/members] referrer lookup failed:', referrerResult.error.message)
      warnings.push('Referring member details are temporarily unavailable.')
    }

    const referrer = referrerResult.data as {
      id: string
      full_name?: string | null
      first_name?: string | null
      last_name?: string | null
      username?: string | null
    } | null
    const referrerName = referrer
      ? [referrer.first_name, referrer.last_name].filter(Boolean).join(' ') || referrer.full_name || referrer.username || 'Unnamed member'
      : null
    const balance = balanceResult.data
      && Number.isFinite(Number(balanceResult.data.balance))
      && Number.isFinite(Number(balanceResult.data.lifetime))
      ? { balance: Number(balanceResult.data.balance), lifetime: Number(balanceResult.data.lifetime) }
      : null

    return NextResponse.json({
      member: {
        ...shapeMemberSummary(profile),
        bio: profile.bio ?? null,
        location: profile.location ?? null,
        avatarUrl: profile.avatar_url ?? null,
        hobbies: Array.isArray(profile.hobbies) ? profile.hobbies.filter((item): item is string => typeof item === 'string') : [],
        communicationPreferences: shapeCommunicationPreferences(profile.notification_prefs),
        referringMember: referrer ? { id: referrer.id, name: referrerName, username: referrer.username ?? null } : null,
        trustCoins: balance,
      },
      activity: {
        products: countBySource.get('product listings'),
        activeProducts: countBySource.get('active product listings'),
        services: countBySource.get('service listings'),
        activeServices: countBySource.get('active service listings'),
        buyerOrders: countBySource.get('buyer orders'),
        directSellerOrders: countBySource.get('direct seller orders'),
        sellerBasketItems: countBySource.get('seller basket items'),
        reviewsGiven: countBySource.get('reviews given'),
        reviewsReceived: countBySource.get('reviews received'),
        feedPosts: countBySource.get('feed posts'),
        feedComments: countBySource.get('feed comments'),
        referrals: countBySource.get('referrals'),
        completedReferrals: countBySource.get('completed referrals'),
      },
      trackedEvents: activityResult.data ?? [],
      coverage: {
        trackedEvents: 'Up to 50 recent analytics_events rows where this member is the recorded actor; this is not a complete login or activity audit.',
        lastSeen: 'profiles.last_seen_at is shown as last seen, not verified authentication login history.',
        transactionValue: 'Not aggregated: orders have multiple settlement paths, currencies, and amount semantics.',
        accountStatus: 'Only profiles.deleted_at is available here; no suspension or ban state is inferred.',
        communication: 'Only explicit boolean fields in profiles.notification_prefs are shown. This screen does not send messages or emails.',
        trustScore: 'No dedicated Trust Score source is available. TrustCoin balance is displayed separately.',
        emailHistory: 'No dedicated per-member email delivery history source is available.',
        trustCoin: 'A missing balance row is unavailable, not evidence of a zero balance.',
      },
      warnings,
    }, { headers: NO_STORE })
  } catch (error) {
    console.error('[admin/members] detail failed:', error)
    return NextResponse.json({ error: 'Could not load member profile' }, { status: 500, headers: NO_STORE })
  }
}
