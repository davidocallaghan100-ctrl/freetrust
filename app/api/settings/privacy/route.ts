export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { ANALYTICS_CONSENT_VERSION } from '@/lib/analytics-consent'

export async function GET() {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { data, error } = await supabase
      .from('profiles')
      .select('privacy_settings')
      .eq('id', user.id)
      .maybeSingle()

    if (error || !data) {
      console.error('[GET /api/settings/privacy] settings unavailable')
      return NextResponse.json({ error: 'Privacy settings are temporarily unavailable' }, { status: 503 })
    }

    return NextResponse.json(
      { privacy_settings: data.privacy_settings ?? {} },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  } catch {
    return NextResponse.json({ error: 'Privacy settings are temporarily unavailable' }, { status: 503 })
  }
}

// PATCH /api/settings/privacy — update privacy_settings JSONB column
export async function PATCH(request: NextRequest) {
  try {
    const supabase = await createClient()

    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await request.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
    }

    // Only allow known privacy keys
    const allowed = [
      'profile_visibility',
      'show_trust_score',
      'show_online_status',
      'show_on_map',
      'anonymous_profile_views',
      'analytics_consent',
    ] as const
    type AllowedKey = typeof allowed[number]
    const privacy: Partial<Record<AllowedKey, unknown>> = {}
    for (const key of allowed) {
      if (!(key in body)) continue
      const value = body[key]
      if (key === 'profile_visibility') {
        if (value !== 'public' && value !== 'connections' && value !== 'private') {
          return NextResponse.json({ error: 'Invalid profile visibility setting' }, { status: 400 })
        }
      } else if (typeof value !== 'boolean') {
        return NextResponse.json({ error: `Invalid ${key} setting` }, { status: 400 })
      }
      privacy[key] = value
    }

    // Fetch existing privacy_settings so we can merge (not replace) them
    const { data: existing, error: existingError } = await supabase
      .from('profiles')
      .select('privacy_settings')
      .eq('id', user.id)
      .maybeSingle()

    if (existingError || !existing) {
      console.error('[PATCH /api/settings/privacy] existing settings unavailable')
      return NextResponse.json({ error: 'Privacy settings are temporarily unavailable' }, { status: 503 })
    }

    const existingSettings = existing.privacy_settings && typeof existing.privacy_settings === 'object' && !Array.isArray(existing.privacy_settings)
      ? existing.privacy_settings as Record<string, unknown>
      : {}
    const merged: Record<string, unknown> = { ...existingSettings, ...privacy }
    if (Object.prototype.hasOwnProperty.call(privacy, 'analytics_consent')) {
      merged.analytics_consent_version = ANALYTICS_CONSENT_VERSION
      merged.analytics_consent_at = new Date().toISOString()
    }

    const { data: profile, error } = await supabase
      .from('profiles')
      .update({
        privacy_settings: merged,
        updated_at: new Date().toISOString(),
      })
      .eq('id', user.id)
      .select('privacy_settings')
      .single()

    if (error) {
      console.error('[PATCH /api/settings/privacy] update failed')
      return NextResponse.json({ error: 'Could not save privacy settings' }, { status: 500 })
    }

    return NextResponse.json(
      { privacy_settings: profile.privacy_settings },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  } catch (err) {
    console.error('[PATCH /api/settings/privacy] Unexpected error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
