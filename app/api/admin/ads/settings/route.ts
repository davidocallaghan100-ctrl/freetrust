export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { createAdminClient } from '@/lib/supabase/admin'

export async function GET() {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)
  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('monetization_ad_settings')
      .select('organic_posts_between_ads, updated_by, updated_at')
      .eq('singleton_id', 1)
      .maybeSingle()
    if (error || !data || ![4, 5, 10].includes(Number(data.organic_posts_between_ads))) {
      console.error('[GET /api/admin/ads/settings] setting lookup failed:', error?.message ?? 'invalid/missing cadence')
      return privateJson({ error: 'Ad settings are temporarily unavailable' }, 503)
    }
    return privateJson({ settings: data })
  } catch (error) {
    console.error('[GET /api/admin/ads/settings] unexpected:', error)
    return privateJson({ error: 'Ad settings are temporarily unavailable' }, 503)
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return privateJson({ error: 'Forbidden' }, 403)
  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
  const cadence = parsed.value.organicPostsBetweenAds
  if (
    Object.keys(parsed.value).length !== 1
    || typeof cadence !== 'number'
    || !Number.isInteger(cadence)
    || ![4, 5, 10].includes(cadence)
  ) {
    return privateJson({ error: 'organicPostsBetweenAds must be 4, 5, or 10' }, 400)
  }

  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('monetization_ad_settings')
      .update({
        organic_posts_between_ads: cadence,
        updated_by: auth.user.id,
        updated_at: new Date().toISOString(),
      })
      .eq('singleton_id', 1)
      .select('organic_posts_between_ads, updated_by, updated_at')
      .maybeSingle()
    if (error) {
      console.error('[PATCH /api/admin/ads/settings] update failed:', error.message)
      return privateJson({ error: 'Ad settings could not be saved' }, 503)
    }
    if (!data) return privateJson({ error: 'Ad settings are not initialized' }, 503)
    return privateJson({ settings: data })
  } catch (error) {
    console.error('[PATCH /api/admin/ads/settings] unexpected:', error)
    return privateJson({ error: 'Ad settings could not be saved' }, 503)
  }
}
