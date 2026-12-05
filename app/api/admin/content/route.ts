export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'

export async function GET(req: NextRequest) {
  try {
    const auth = await requireFreeTrustAdmin()
    if (!auth.ok) return auth.response

    const admin = createAdminClient()

    const { searchParams } = new URL(req.url)
    const type = searchParams.get('type') ?? 'all' // 'posts' | 'products' | 'services' | 'rent-share' | 'all'
    if (!['all', 'posts', 'products', 'services', 'rent-share'].includes(type)) {
      return NextResponse.json({ error: 'Unsupported content type' }, { status: 400 })
    }
    const search = (searchParams.get('search') ?? '').trim().slice(0, 120).replace(/[(),%_*\\]/g, '')
    const parsedLimit = Number.parseInt(searchParams.get('limit') ?? '100', 10)
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 200)) : 100

    const results: {
      listings: unknown[]
      services: unknown[]
      rentShare: unknown[]
      posts: unknown[]
      items: Array<{
        id: string
        kind: 'post' | 'product' | 'service'
        title: string
        preview: string
        createdAt: string
        ownerId: string
        ownerName: string
        ownerAvatar: string | null
        imageUrl: string | null
        status: string | null
      }>
    } = { listings: [], services: [], rentShare: [], posts: [], items: [] }

    if (type === 'all' || type === 'products') {
      let q = admin
        .from('listings')
        .select('id, title, description, price, status, product_type, images, created_at, seller_id, profiles!seller_id(full_name, email, avatar_url)')
        .neq('product_type', 'service')
        .order('created_at', { ascending: false })
        .limit(limit)
      if (search) q = q.ilike('title', `%${search}%`)
      const { data, error } = await q
      if (error) {
        console.error('[GET /api/admin/content] product query failed:', error.message)
        return NextResponse.json({ error: 'Could not load products for review' }, { status: 500 })
      }
      results.listings = data ?? []
    }

    if (type === 'all' || type === 'services') {
      let q = admin
        .from('listings')
        .select('id, title, description, price, status, product_type, images, created_at, seller_id, profiles!seller_id(full_name, email, avatar_url)')
        .eq('product_type', 'service')
        .order('created_at', { ascending: false })
        .limit(limit)
      if (search) q = q.ilike('title', `%${search}%`)
      const { data, error } = await q
      if (error) {
        console.error('[GET /api/admin/content] service query failed:', error.message)
        return NextResponse.json({ error: 'Could not load services for review' }, { status: 500 })
      }
      results.services = data ?? []
    }

    if (type === 'all' || type === 'rent-share') {
      let q = admin
        .from('rent_share_listings')
        .select('id, title, description, category, price_per_day, price_per_week, status, images, created_at, user_id, profiles!user_id(full_name, email)')
        .order('created_at', { ascending: false })
        .limit(limit)
      if (search) q = q.ilike('title', `%${search}%`)
      const { data, error } = await q
      // Table may not exist yet — return empty rather than crashing
      if (!error) results.rentShare = data ?? []
    }

    if (type === 'all' || type === 'posts') {
      let q = admin
        .from('feed_posts')
        .select('id, title, content, type, media_url, created_at, user_id')
        .order('created_at', { ascending: false })
        .limit(limit)
      if (search) q = q.or(`title.ilike.%${search}%,content.ilike.%${search}%`)
      const { data, error } = await q
      if (error) {
        console.error('[GET /api/admin/content] feed post query failed:', error.message)
        return NextResponse.json({ error: 'Could not load posts for review' }, { status: 500 })
      }
      const postRows = data ?? []
      const ownerIds = Array.from(new Set(postRows.map(row => row.user_id).filter(Boolean)))
      const { data: profiles, error: profilesError } = ownerIds.length > 0
        ? await admin.from('profiles').select('id, full_name, avatar_url').in('id', ownerIds)
        : { data: [], error: null }
      if (profilesError) {
        console.error('[GET /api/admin/content] post-owner query failed:', profilesError.message)
        return NextResponse.json({ error: 'Could not load post owners' }, { status: 500 })
      }
      const ownerById = new Map((profiles ?? []).map(profile => [profile.id, profile]))
      results.posts = postRows.map(row => {
        const owner = ownerById.get(row.user_id)
        const preview = (row.content ?? '').replace(/\s+/g, ' ').trim()
        return {
          id: row.id,
          kind: 'post' as const,
          title: (row.title?.trim() || preview || 'Untitled post').slice(0, 180),
          preview: preview.slice(0, 220),
          createdAt: row.created_at,
          ownerId: row.user_id,
          ownerName: owner?.full_name ?? 'Unknown member',
          ownerAvatar: owner?.avatar_url ?? null,
          imageUrl: row.media_url ?? null,
          status: null,
          postType: row.type,
        }
      })
    }

    const listingItem = (raw: unknown, kind: 'product' | 'service') => {
      const row = raw as {
        id: string; title?: string | null; description?: string | null; created_at: string
        seller_id: string; status?: string | null; images?: string[] | null
        profiles?: { full_name?: string | null; avatar_url?: string | null } | Array<{ full_name?: string | null; avatar_url?: string | null }> | null
      }
      const owner = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles
      return {
        id: row.id,
        kind,
        title: (row.title?.trim() || row.description?.trim() || `Untitled ${kind}`).replace(/\s+/g, ' ').slice(0, 180),
        preview: (row.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 220),
        createdAt: row.created_at,
        ownerId: row.seller_id,
        ownerName: owner?.full_name ?? 'Unknown member',
        ownerAvatar: owner?.avatar_url ?? null,
        imageUrl: row.images?.[0] ?? null,
        status: row.status ?? null,
      }
    }
    results.items = [
      ...(results.listings as unknown[]).map(row => listingItem(row, 'product')),
      ...(results.services as unknown[]).map(row => listingItem(row, 'service')),
      ...(results.posts as Array<{ id: string; kind: 'post'; title: string; preview: string; createdAt: string; ownerId: string; ownerName: string; ownerAvatar: string | null; imageUrl: string | null; status: null }>),
    ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())

    return NextResponse.json(results)
  } catch (err) {
    console.error('[GET /api/admin/content]', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
