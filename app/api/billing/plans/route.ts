import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('monetization_plan_catalog')
      .select('plan_key, display_name, monthly_price_cents, annual_price_cents, currency, enabled, features')
      .eq('enabled', true)
      .order('monthly_price_cents')
    if (error) throw error

    return NextResponse.json({
      plans: [
        {
          plan_key: 'free', display_name: 'Free', monthly_price_cents: 0,
          annual_price_cents: 0, currency: 'eur', enabled: true,
          features: ['standard_profile', 'standard_marketplace', 'standard_newsfeed', 'basic_analytics', 'messaging', 'community'],
        },
        ...(data ?? []).map(plan => ({
          ...plan,
          supported_owner_types: plan.plan_key === 'professional'
            ? ['personal', 'business', 'organisation']
            : ['business', 'organisation'],
        })),
      ],
    }, { headers: { 'Cache-Control': 'public, max-age=60, stale-while-revalidate=300' } })
  } catch (error) {
    console.error('[GET /api/billing/plans]', error)
    return NextResponse.json({ error: 'Plan prices are temporarily unavailable' }, { status: 503 })
  }
}
