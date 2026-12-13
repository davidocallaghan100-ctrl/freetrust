export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

const GRADS = [
  'linear-gradient(135deg,#f472b6,#db2777)',
  'linear-gradient(135deg,#38bdf8,#0284c7)',
  'linear-gradient(135deg,#34d399,#059669)',
  'linear-gradient(135deg,#a78bfa,#7c3aed)',
  'linear-gradient(135deg,#fbbf24,#d97706)',
  'linear-gradient(135deg,#fb923c,#ea580c)',
]
const DEFAULT_FEATURED_LIMIT = 8
const MAX_FEATURED_LIMIT = 12

function gradForTitle(title: string): string {
  const idx = title.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % GRADS.length
  return GRADS[idx]
}

export async function GET(request: Request) {
  try {
    const requestedLimit = Number(new URL(request.url).searchParams.get('limit'))
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, MAX_FEATURED_LIMIT)
      : DEFAULT_FEATURED_LIMIT
    const supabase = await createClient()
    const { data, error } = await supabase
      .from('listings')
      .select('id, title, price, currency, avg_rating, review_count, cover_image, seller:profiles!seller_id(full_name, avatar_url)')
      .eq('product_type', 'service')
      .eq('status', 'active')
      .order('review_count', { ascending: false })
      .limit(limit)

    if (error || !data) {
      return NextResponse.json([], { status: 200 })
    }

    const result = data.map((s: Record<string, unknown>) => {
      const seller = s.seller as { full_name?: string | null; avatar_url?: string | null } | null
      return {
        id: s.id,
        title: s.title,
        price: s.price,
        currency: (s.currency as string) || 'GBP',
        rating: Number(s.avg_rating ?? 0),
        reviews: Number(s.review_count ?? 0),
        provider: seller?.full_name ?? 'FreeTrust Member',
        avatarUrl: seller?.avatar_url ?? null,
        coverImage: (s.cover_image as string | null) ?? null,
        grad: gradForTitle(String(s.title)),
        tags: [],
      }
    })

    return NextResponse.json(result)
  } catch {
    return NextResponse.json([], { status: 200 })
  }
}
