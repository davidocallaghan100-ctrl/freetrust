import {
  AD_CAMPAIGN_MEDIA_BUCKET,
  AD_MEMBER_STAGING_MAX_MIB,
  AD_MEDIA_MIME_TO_EXTENSION,
  adMediaKindFromMime,
  adMediaMaxBytes,
  isAdMediaStoragePathForUser,
  validateAdMediaReservation,
} from './media.ts'

type StorageAdmin = ReturnType<typeof import('../supabase/admin').createAdminClient>

export type AdMediaValidation =
  | { ok: true; contentType: string; sizeBytes: number }
  | { ok: false; kind: 'invalid' | 'lookup_failed'; message: string }

export type AdMediaReservationResult =
  | { ok: true }
  | { ok: false; kind: 'invalid' | 'limit' | 'lookup_failed'; message: string }

/** Atomically reserve this upload's bytes before any Storage write is allowed. */
export async function reserveAdCampaignMediaUpload(
  admin: StorageAdmin,
  storagePath: unknown,
  userId: string,
  contentType: unknown,
  sizeBytes: unknown,
): Promise<AdMediaReservationResult> {
  const validation = validateAdMediaReservation(storagePath, userId, contentType, sizeBytes)
  if (!validation.ok) return { ok: false, kind: 'invalid', message: validation.error }

  const { data, error } = await admin.rpc('reserve_ad_campaign_media_upload', {
    p_storage_path: storagePath,
    p_user_id: userId,
    p_content_type: validation.contentType,
    p_size_bytes: validation.sizeBytes,
  })
  if (error) {
    const message = error.message ?? 'Campaign media reservation could not be created'
    if (message.includes('AD_MEDIA_STAGING_LIMIT_REACHED')) {
      return { ok: false, kind: 'limit', message: `Your unattached campaign media is limited to ${AD_MEMBER_STAGING_MAX_MIB} MiB. Remove an unused upload or campaign media, then retry.` }
    }
    return { ok: false, kind: 'lookup_failed', message }
  }
  if (data !== true) return { ok: false, kind: 'invalid', message: 'This campaign media path cannot be reserved; choose the file again.' }
  return { ok: true }
}

/** Mark a reservation ready only after authoritative Storage metadata matches it. */
export async function completeAdCampaignMediaUpload(
  admin: StorageAdmin,
  storagePath: string | null,
  userId: string,
  expectedKind: 'image' | 'video' | null,
): Promise<AdMediaValidation> {
  const inspected = await inspectAdCampaignMediaUpload(admin, storagePath, userId, expectedKind)
  if (!inspected.ok) return inspected
  const { data, error } = await admin.rpc('complete_ad_campaign_media_upload', {
    p_storage_path: storagePath,
    p_user_id: userId,
    p_content_type: inspected.contentType,
    p_size_bytes: inspected.sizeBytes,
  })
  if (error) {
    return { ok: false, kind: 'lookup_failed', message: error.message ?? 'Campaign media completion could not be recorded.' }
  }
  if (data !== true) {
    return { ok: false, kind: 'invalid', message: 'Campaign media reservation is missing or no longer available; upload the file again.' }
  }
  return inspected
}

/** Inspect an uploaded object's path and authoritative Storage metadata. */
export async function inspectAdCampaignMediaUpload(
  admin: StorageAdmin,
  storagePath: string | null,
  userId: string,
  expectedKind: 'image' | 'video' | null,
): Promise<AdMediaValidation> {
  if (!storagePath) return { ok: false, kind: 'invalid', message: 'Choose a campaign media file to upload.' }
  if (!expectedKind || !isAdMediaStoragePathForUser(storagePath, userId)) {
    return { ok: false, kind: 'invalid', message: 'Choose a campaign upload belonging to your account.' }
  }

  const { data, error } = await admin.storage.from(AD_CAMPAIGN_MEDIA_BUCKET).info(storagePath)
  if (error || !data) {
    return { ok: false, kind: error ? 'lookup_failed' : 'invalid', message: error?.message ?? 'Uploaded media was not found.' }
  }

  const mime = typeof data.contentType === 'string' ? data.contentType.toLowerCase() : ''
  const kind = adMediaKindFromMime(mime)
  const size = Number(data.size)
  if (
    !Object.hasOwn(AD_MEDIA_MIME_TO_EXTENSION, mime)
    || kind !== expectedKind
    || !Number.isSafeInteger(size)
    || size < 1
    || size > adMediaMaxBytes(expectedKind)
  ) {
    return { ok: false, kind: 'invalid', message: 'The uploaded file type or size is not allowed for campaign media.' }
  }

  return { ok: true, contentType: mime, sizeBytes: size }
}

/** Ensure the private object has been registered and is not being cleaned up. */
export async function validateAdCampaignMediaUpload(
  admin: StorageAdmin,
  storagePath: string | null,
  userId: string,
  expectedKind: 'image' | 'video' | null,
): Promise<AdMediaValidation> {
  if (!storagePath) return { ok: true, contentType: '', sizeBytes: 0 }
  const inspected = await inspectAdCampaignMediaUpload(admin, storagePath, userId, expectedKind)
  if (!inspected.ok) return inspected

  const { data, error } = await admin
    .from('ad_campaign_media_uploads')
    .select('storage_path, uploaded_by, upload_state, cleanup_claimed_at')
    .eq('storage_path', storagePath)
    .maybeSingle()
  if (error) {
    return { ok: false, kind: 'lookup_failed', message: error.message ?? 'Campaign media registration could not be checked.' }
  }
  if (!data || data.uploaded_by !== userId || data.upload_state !== 'ready' || data.cleanup_claimed_at) {
    return { ok: false, kind: 'invalid', message: 'Upload the campaign media again before attaching it.' }
  }
  return inspected
}

/** Mint a brief-lived preview URL only from a trusted, server-selected path. */
export async function createAdCampaignMediaPreviewUrl(
  admin: StorageAdmin,
  storagePath: string | null,
  ownerId: string,
): Promise<string | null> {
  if (!storagePath) return null
  if (!ownerId || !isAdMediaStoragePathForUser(storagePath, ownerId)) {
    throw new Error('Campaign media path does not belong to its creator')
  }
  const { data, error } = await admin.storage
    .from(AD_CAMPAIGN_MEDIA_BUCKET)
    .createSignedUrl(storagePath, 300)
  if (error || !data?.signedUrl) {
    throw new Error(error?.message ?? 'Unable to prepare a private campaign media preview')
  }
  return data.signedUrl
}

/** Keep an otherwise valid campaign list usable if one private preview fails. */
export async function createAdCampaignMediaPreviewUrlOrNull(
  admin: StorageAdmin,
  storagePath: string | null,
  ownerId: string,
): Promise<string | null> {
  try {
    return await createAdCampaignMediaPreviewUrl(admin, storagePath, ownerId)
  } catch (error) {
    console.warn(
      '[ads] private media preview unavailable:',
      error instanceof Error ? error.message : 'unknown',
    )
    return null
  }
}

/** Remove a private upload only when no campaign row currently references it. */
export async function deleteAdCampaignMediaIfUnreferenced(
  admin: StorageAdmin,
  storagePath: string,
  userId: string,
): Promise<{ deleted: boolean; error?: string }> {
  if (!isAdMediaStoragePathForUser(storagePath, userId)) return { deleted: false, error: 'Campaign media path is invalid' }

  // A transactional DB claim serializes cleanup against campaign attachment.
  // Campaign writes lock the same upload row before attaching a private path.
  const { data: claimed, error: claimError } = await admin.rpc('claim_ad_campaign_media_cleanup', {
    p_storage_path: storagePath,
    p_user_id: userId,
  })
  if (claimError) return { deleted: false, error: claimError.message ?? 'Campaign media cleanup claim failed' }
  if (claimed !== true) return { deleted: false }

  const { error } = await admin.storage.from(AD_CAMPAIGN_MEDIA_BUCKET).remove([storagePath])
  if (error) {
    const { error: releaseError } = await admin.rpc('release_ad_campaign_media_cleanup', {
      p_storage_path: storagePath,
      p_user_id: userId,
    })
    return {
      deleted: false,
      error: [error.message ?? 'Campaign media cleanup failed', releaseError?.message].filter(Boolean).join('; '),
    }
  }

  const { data: finalized, error: finalizeError } = await admin.rpc('finalize_ad_campaign_media_cleanup', {
    p_storage_path: storagePath,
    p_user_id: userId,
  })
  if (finalizeError || finalized !== true) {
    return { deleted: false, error: finalizeError?.message ?? 'Campaign media cleanup finalization failed' }
  }
  return { deleted: true }
}
