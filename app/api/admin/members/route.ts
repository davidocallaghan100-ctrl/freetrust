export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import {
  parseMemberListFilters,
  shapeMemberSummary,
  type MemberProfileRecord,
} from '@/lib/admin/member-crm'

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }
const PROFILE_COLUMNS = [
  'id', 'email', 'full_name', 'first_name', 'last_name', 'username', 'account_type',
  'country', 'region', 'city', 'location', 'avatar_url', 'bio', 'created_at',
  'last_seen_at', 'onboarding_complete', 'hobbies', 'deleted_at', 'is_verified',
  'verification_status', 'referral_code', 'referred_by',
].join(',')

export async function GET(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) {
    auth.response.headers.set('Cache-Control', NO_STORE['Cache-Control'])
    return auth.response
  }

  const parsed = parseMemberListFilters(request.nextUrl.searchParams)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE })

  const { filters } = parsed
  const offset = (filters.page - 1) * filters.pageSize
  try {
    const admin = createAdminClient()
    let query = admin.from('profiles')
      .select(PROFILE_COLUMNS, { count: 'exact' })
      .order('created_at', { ascending: false, nullsFirst: false })
      .order('id', { ascending: false })
      .range(offset, offset + filters.pageSize - 1)

    if (filters.status === 'active') query = query.is('deleted_at', null)
    if (filters.status === 'deleted') query = query.not('deleted_at', 'is', null)
    if (filters.accountType !== 'all') query = query.eq('account_type', filters.accountType)

    if (filters.verification === 'verified') {
      query = query.or('is_verified.eq.true,verification_status.eq.verified')
    } else if (filters.verification === 'unverified') {
      query = query
        .not('is_verified', 'is', true)
        .or('verification_status.not.in.(verified,submitted,rejected),verification_status.is.null')
    } else if (filters.verification !== 'all') {
      query = query.eq('verification_status', filters.verification)
    }

    if (filters.search) {
      const search = filters.search.replace(/[%_*\\]/g, '')
      if (search) {
        query = query.or([
          `full_name.ilike.%${search}%`,
          `first_name.ilike.%${search}%`,
          `last_name.ilike.%${search}%`,
          `username.ilike.%${search}%`,
          `email.ilike.%${search}%`,
        ].join(','))
      }
    }

    const { data, error, count } = await query
    if (error) {
      console.error('[admin/members] list query failed:', error.message)
      return NextResponse.json({ error: 'Could not load member records' }, { status: 503, headers: NO_STORE })
    }

    const profiles = (data ?? []) as unknown as MemberProfileRecord[]
    const ids = profiles.map(profile => profile.id)
    const warnings: string[] = []
    const trustCoinByMember = new Map<string, number>()

    if (ids.length) {
      const { data: balances, error: balanceError } = await admin.from('trust_balances')
        .select('user_id,balance')
        .in('user_id', ids)
        .limit(ids.length)

      if (balanceError) {
        console.error('[admin/members] TrustCoin balance query failed:', balanceError.message)
        warnings.push('TrustCoin balances are temporarily unavailable.')
      } else {
        for (const row of balances ?? []) {
          const balance = Number(row.balance)
          if (Number.isFinite(balance)) trustCoinByMember.set(row.user_id, balance)
        }
      }
    }

    const members = profiles.map(profile => ({
      ...shapeMemberSummary(profile),
      trustCoinBalance: trustCoinByMember.get(profile.id) ?? null,
    }))
    const total = count ?? 0

    return NextResponse.json({
      members,
      pagination: {
        page: filters.page,
        pageSize: filters.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / filters.pageSize)),
      },
      warnings,
      notes: [
        'Account status reflects profiles.deleted_at only; suspension or restriction status is not represented by this source.',
        'Profile setup follows the shared FreeTrust signup rules. Legacy profiles are unmeasured rather than scored as complete.',
        'Last seen is profiles.last_seen_at, not verified authentication login history.',
        'A missing TrustCoin balance row is shown as unavailable, not as a confirmed zero balance.',
      ],
    }, { headers: NO_STORE })
  } catch (error) {
    console.error('[admin/members] list failed:', error)
    return NextResponse.json({ error: 'Could not load member records' }, { status: 500, headers: NO_STORE })
  }
}
