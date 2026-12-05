export const AD_CAMPAIGN_MEDIA_BUCKET = 'ad-campaign-media'

export const AD_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const AD_VIDEO_MAX_BYTES = 300 * 1024 * 1024
// Allows two maximum-size videos (or an equivalent mix) in a member's
// unattached staging area, while keeping abandoned uploads bounded.
export const AD_MEMBER_STAGING_MAX_BYTES = 600 * 1024 * 1024
export const AD_MEMBER_STAGING_MAX_MIB = 600

export const AD_MEDIA_MIME_TO_EXTENSION: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/3gpp': '3gp',
}

export const AD_IMAGE_MIME_TYPES = Object.keys(AD_MEDIA_MIME_TO_EXTENSION).filter(type => type.startsWith('image/'))
export const AD_VIDEO_MIME_TYPES = Object.keys(AD_MEDIA_MIME_TO_EXTENSION).filter(type => type.startsWith('video/'))
export const AD_MEDIA_MIME_TYPES = [...AD_IMAGE_MIME_TYPES, ...AD_VIDEO_MIME_TYPES]
// Wildcards let mobile browsers open their native photo/video library; the
// resolver and server reservation still enforce the supported MIME formats.
export const AD_MEDIA_ACCEPT = 'image/*,video/*'

const MIME_BY_EXTENSION = Object.fromEntries(
  Object.entries(AD_MEDIA_MIME_TO_EXTENSION).map(([mime, extension]) => [extension, mime]),
)

export function resolveAdMediaMime(file: Pick<File, 'name' | 'type'>): string | null {
  const reported = file.type.trim().toLowerCase()
  if (reported && Object.hasOwn(AD_MEDIA_MIME_TO_EXTENSION, reported)) return reported
  const extension = file.name.split('.').pop()?.toLowerCase() ?? ''
  return MIME_BY_EXTENSION[extension] ?? null
}

export function adMediaKindFromMime(mime: string): 'image' | 'video' | null {
  if (AD_IMAGE_MIME_TYPES.includes(mime)) return 'image'
  if (AD_VIDEO_MIME_TYPES.includes(mime)) return 'video'
  return null
}

export function adMediaMaxBytes(kind: 'image' | 'video'): number {
  return kind === 'video' ? AD_VIDEO_MAX_BYTES : AD_IMAGE_MAX_BYTES
}

export function makeAdMediaStoragePath(userId: string, mime: string, fileId: string): string | null {
  const extension = AD_MEDIA_MIME_TO_EXTENSION[mime]
  if (!extension || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) return null
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(fileId)) return null
  return `staging/${userId.toLowerCase()}/campaign-media/${fileId.toLowerCase()}.${extension}`
}

export function isAdMediaStoragePathForUser(value: unknown, userId: string): value is string {
  if (typeof value !== 'string') return false
  const escapedUserId = userId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^staging/${escapedUserId}/campaign-media/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(?:jpg|jpeg|png|gif|webp|heic|heif|mp4|webm|mov|m4v|3gp)$`, 'i').test(value)
}

export function adMediaKindFromStoragePath(value: string): 'image' | 'video' | null {
  const extension = value.split('.').pop()?.toLowerCase() ?? ''
  const mime = MIME_BY_EXTENSION[extension]
  return mime ? adMediaKindFromMime(mime) : null
}

export function adMediaStoragePathMatchesMime(value: unknown, mime: unknown): boolean {
  if (typeof value !== 'string' || typeof mime !== 'string') return false
  const extension = AD_MEDIA_MIME_TO_EXTENSION[mime.toLowerCase()]
  return Boolean(extension && value.toLowerCase().endsWith(`.${extension}`))
}

export function validateAdMediaReservation(
  storagePath: unknown,
  userId: string,
  contentType: unknown,
  sizeBytes: unknown,
): { ok: true; mediaType: 'image' | 'video'; contentType: string; sizeBytes: number } | { ok: false; error: string } {
  const mime = typeof contentType === 'string' ? contentType.trim().toLowerCase() : ''
  const mediaType = adMediaKindFromMime(mime)
  if (!isAdMediaStoragePathForUser(storagePath, userId) || !mediaType || !adMediaStoragePathMatchesMime(storagePath, mime)) {
    return { ok: false, error: 'Campaign media upload details are invalid' }
  }
  if (!Number.isSafeInteger(sizeBytes) || (sizeBytes as number) <= 0 || (sizeBytes as number) > adMediaMaxBytes(mediaType)) {
    return { ok: false, error: `Campaign ${mediaType} must be no larger than ${Math.round(adMediaMaxBytes(mediaType) / (1024 * 1024))} MiB` }
  }
  return { ok: true, mediaType, contentType: mime, sizeBytes: sizeBytes as number }
}
