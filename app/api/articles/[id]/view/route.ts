export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { getAnalyticsRequestConsent } from '@/lib/analytics-consent-server'
import { createAdminClient } from '@/lib/supabase/admin'

type RouteContext = { params: Promise<{ id: string }> }

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// POST /api/articles/[id]/view — count one public article view
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { id: articleId } = await context.params
    if (!UUID_PATTERN.test(articleId)) {
      return NextResponse.json({ error: 'Invalid article id' }, { status: 400 })
    }

    const consent = await getAnalyticsRequestConsent(request)
    if (consent.status === 'denied') {
      return NextResponse.json({ recorded: false }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
    }
    if (consent.status === 'unavailable') {
      return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503, headers: { 'Cache-Control': 'private, no-store' } })
    }

    const admin = createAdminClient()
    const { data: viewCount, error } = await admin.rpc('increment_article_view_count', {
      p_article_id: articleId,
    })

    if (error) {
      console.error('[POST /api/articles/[id]/view]', error)
      return NextResponse.json({ error: 'Unable to record article view' }, { status: 503, headers: { 'Cache-Control': 'private, no-store' } })
    }

    return NextResponse.json({ view_count: Number(viewCount ?? 0), recorded: Number(viewCount ?? 0) > 0 }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (err) {
    console.error('[POST /api/articles/[id]/view] Unexpected error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 503, headers: { 'Cache-Control': 'private, no-store' } })
  }
}
