export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { validateAdDeliveryTokenBody } from '@/lib/ads/api-contracts'
import { privateJson, readJsonObject } from '@/lib/ads/http'

export async function POST(request: NextRequest) {
  const parsed = await readJsonObject(request)
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
  const validation = validateAdDeliveryTokenBody(parsed.value)
  if (!validation.ok) return privateJson({ error: validation.error }, 400)

  try {
    // A delivery token authorizes one anonymous or authenticated impression;
    // the service-role RPC records no visitor identity and deduplicates it.
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('record_ad_impression', {
      p_delivery_token: validation.value,
    })
    if (error) {
      console.error('[POST /api/ads/impressions] recording failed:', error.message)
      return privateJson({ error: 'Impression recording is temporarily unavailable' }, 503)
    }
    return privateJson({ recorded: data === true })
  } catch (error) {
    console.error('[POST /api/ads/impressions] unexpected:', error)
    return privateJson({ error: 'Impression recording is temporarily unavailable' }, 503)
  }
}
