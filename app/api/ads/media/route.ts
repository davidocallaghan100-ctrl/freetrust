export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  completeAdCampaignMediaUpload,
  deleteAdCampaignMediaIfUnreferenced,
  reserveAdCampaignMediaUpload,
} from '@/lib/ads/media-server'
import { AD_MEMBER_STAGING_MAX_MIB, isAdMediaStoragePathForUser, validateAdMediaReservation } from '@/lib/ads/media'
import { privateJson, readJsonObject } from '@/lib/ads/http'

async function authenticate() {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  return error || !user ? null : user
}

/** List only this member's unreferenced files so abandoned quota can be reclaimed. */
export async function GET() {
  try {
    const user = await authenticate()
    if (!user) return privateJson({ error: 'Unauthorized' }, 401)

    const { data, error } = await createAdminClient().rpc('list_ad_campaign_media_uploads', {
      p_user_id: user.id,
    })
    if (error) {
      console.warn('[GET /api/ads/media] staged media lookup failed:', error.message)
      return privateJson({ error: 'Unused campaign media could not be loaded' }, 503)
    }

    const uploads = (Array.isArray(data) ? data : []).flatMap((row: Record<string, unknown>) => {
      if (typeof row.storage_path !== 'string'
        || typeof row.content_type !== 'string'
        || (row.upload_state !== 'uploading' && row.upload_state !== 'ready')
        || typeof row.created_at !== 'string') return []
      const sizeBytes = Number(row.size_bytes)
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) return []
      return [{
        storagePath: row.storage_path,
        contentType: row.content_type,
        sizeBytes,
        uploadState: row.upload_state,
        createdAt: row.created_at,
      }]
    })
    return privateJson({ uploads })
  } catch (error) {
    console.error('[GET /api/ads/media] unexpected:', error)
    return privateJson({ error: 'Unused campaign media could not be loaded' }, 503)
  }
}

/** Reserve quota before upload, then verify and finalize after upload. */
export async function POST(request: NextRequest) {
  try {
    const user = await authenticate()
    if (!user) return privateJson({ error: 'Unauthorized' }, 401)

    const parsed = await readJsonObject(request)
    if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
    const admin = createAdminClient()

    if (parsed.value.action === 'reserve') {
      if (Object.keys(parsed.value).some(key => !['action', 'storagePath', 'mediaType', 'contentType', 'sizeBytes'].includes(key))) {
        return privateJson({ error: 'Only campaign media reservation details can be submitted' }, 400)
      }
      const validation = validateAdMediaReservation(
        parsed.value.storagePath,
        user.id,
        parsed.value.contentType,
        parsed.value.sizeBytes,
      )
      if (!validation.ok || parsed.value.mediaType !== validation.mediaType) {
        return privateJson({ error: validation.ok ? 'Campaign media type does not match the uploaded file' : validation.error }, 400)
      }
      const result = await reserveAdCampaignMediaUpload(
        admin,
        parsed.value.storagePath,
        user.id,
        validation.contentType,
        validation.sizeBytes,
      )
      if (!result.ok) {
        if (result.kind === 'limit') {
          return privateJson({ error: `Your unattached campaign media is limited to ${AD_MEMBER_STAGING_MAX_MIB} MiB. Remove an unused upload or campaign media, then retry.` }, 413)
        }
        if (result.kind === 'lookup_failed') {
          console.warn('[POST /api/ads/media] reservation unavailable:', result.message)
          return privateJson({ error: 'Campaign media capacity could not be checked; retry in a moment' }, 503)
        }
        return privateJson({ error: result.message }, 400)
      }
      return privateJson({ storagePath: parsed.value.storagePath, reserved: true }, 201)
    }

    if (parsed.value.action === 'complete') {
      if (Object.keys(parsed.value).some(key => !['action', 'storagePath', 'mediaType'].includes(key))) {
        return privateJson({ error: 'Only completed campaign media can be registered' }, 400)
      }
      const storagePath = parsed.value.storagePath
      const mediaType = parsed.value.mediaType
      if (!isAdMediaStoragePathForUser(storagePath, user.id)
        || (mediaType !== 'image' && mediaType !== 'video')) {
        return privateJson({ error: 'Campaign media upload details are invalid' }, 400)
      }
      const completed = await completeAdCampaignMediaUpload(admin, storagePath, user.id, mediaType)
      if (!completed.ok) {
        if (completed.kind === 'lookup_failed') {
          console.warn('[POST /api/ads/media] Storage completion unavailable:', completed.message)
          return privateJson({ error: 'Uploaded media could not be verified; retry in a moment' }, 503)
        }
        return privateJson({ error: completed.message }, 400)
      }
      return privateJson({ storagePath, registered: true })
    }

    return privateJson({ error: 'Choose a supported campaign media action' }, 400)
  } catch (error) {
    console.error('[POST /api/ads/media] unexpected:', error)
    return privateJson({ error: 'Campaign media could not be registered' }, 503)
  }
}

/** Best-effort cleanup for an upload that the advertiser removed or cancelled. */
export async function DELETE(request: NextRequest) {
  try {
    const user = await authenticate()
    if (!user) return privateJson({ error: 'Unauthorized' }, 401)

    const parsed = await readJsonObject(request)
    if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
    if (Object.keys(parsed.value).some(key => key !== 'storagePath')) {
      return privateJson({ error: 'Only a campaign media storage path can be removed' }, 400)
    }
    const storagePath = parsed.value.storagePath
    if (!isAdMediaStoragePathForUser(storagePath, user.id)) {
      return privateJson({ error: 'Campaign media path is invalid' }, 400)
    }

    const result = await deleteAdCampaignMediaIfUnreferenced(createAdminClient(), storagePath, user.id)
    if (result.error) {
      console.error('[DELETE /api/ads/media] cleanup failed:', result.error)
      return privateJson({ error: 'Private media cleanup could not be completed' }, 503)
    }
    if (!result.deleted) return privateJson({ error: 'Media is still attached to a campaign and cannot be removed' }, 409)
    return privateJson({ deleted: true })
  } catch (error) {
    console.error('[DELETE /api/ads/media] unexpected:', error)
    return privateJson({ error: 'Private media cleanup could not be completed' }, 503)
  }
}
