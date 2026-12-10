export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hasAnalyticsConsentCookieValue, hasMemberAnalyticsConsent } from '@/lib/analytics-consent'

type RouteContext = { params: Promise<{ id: string }> }

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// POST /api/articles/[id]/view — count one public article view
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { id: articleId } = await context.params
    if (!UUID_PATTERN.test(articleId)) {
      return NextResponse.json({ error: 'Invalid article id' }, { status: 400 })
    }

    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError) return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503 })

    if (user) {
      const { data: profile, error: profileError } = await supabase
        .from('profiles')
        .select('privacy_settings, deleted_at')
        .eq('id', user.id)
        .maybeSingle()
      if (profileError) return NextResponse.json({ error: 'Analytics is temporarily unavailable' }, { status: 503 })
      if (!profile || profile.deleted_at || !hasMemberAnalyticsConsent(profile.privacy_settings)) {
        return NextResponse.json({ recorded: false }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
      }
    } else if (!hasAnalyticsConsentCookieValue(request.cookies.get('ft_consent_v2')?.value)) {
      return NextResponse.json({ recorded: false }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
    }

    const admin = createAdminClient()
    const { data: viewCount, error } = await admin.rpc('increment_article_view_count', {
      p_article_id: articleId,
    })

    if (error) {
      console.error('[POST /api/articles/[id]/view]', error)
      return NextResponse.json({ error: 'Unable to record article view' }, { status: 500 })
    }

    return NextResponse.json({ view_count: Number(viewCount ?? 0) })
  } catch (err) {
    console.error('[POST /api/articles/[id]/view] Unexpected error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
