import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  AD_CAMPAIGN_MEDIA_BUCKET,
  AD_IMAGE_MAX_BYTES,
  AD_MEMBER_STAGING_MAX_BYTES,
  AD_MEDIA_MIME_TO_EXTENSION,
  AD_MEDIA_ACCEPT,
  AD_VIDEO_MAX_BYTES,
  adMediaKindFromMime,
  isAdMediaStoragePathForUser,
  makeAdMediaStoragePath,
  resolveAdMediaMime,
  validateAdMediaReservation,
} from '../lib/ads/media.ts'
import {
  createAdCampaignMediaPreviewUrl,
  createAdCampaignMediaPreviewUrlOrNull,
  deleteAdCampaignMediaIfUnreferenced,
  inspectAdCampaignMediaUpload,
  validateAdCampaignMediaUpload,
} from '../lib/ads/media-server.ts'
import { validateAdCampaignCreateBody, validateAdCampaignUpdateBody } from '../lib/ads/api-contracts.ts'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const readProject = path => readFile(join(projectRoot, path), 'utf8')
const ownerId = 'd53572d1-7202-4970-8e2d-8825c0922cf2'
const otherUserId = 'f39219c6-0a52-4d22-86ab-c4b22a7f02ab'
const fileId = '68e8f50e-0461-4dc5-8f79-9bd281bf7564'
const imagePath = makeAdMediaStoragePath(ownerId, 'image/png', fileId)

function fakeAdmin({
  info = { data: { contentType: 'image/png', size: 1024 }, error: null },
  upload = null,
  signed = { data: { signedUrl: 'https://private.example/signed?token=short-lived' }, error: null },
} = {}) {
  const calls = { bucket: [], info: [], signed: [], rpc: [], remove: [] }
  const admin = {
    storage: {
      from(bucket) {
        calls.bucket.push(bucket)
        return {
          info: async path => {
            calls.info.push(path)
            return typeof info === 'function' ? info(path) : info
          },
          createSignedUrl: async (path, seconds) => {
            calls.signed.push({ path, seconds })
            return signed
          },
          remove: async paths => {
            calls.remove.push(paths)
            return { error: null }
          },
        }
      },
    },
    from(table) {
      assert.equal(table, 'ad_campaign_media_uploads')
      return {
        select() { return this },
        eq() { return this },
        maybeSingle: async () => upload ?? {
          data: { storage_path: imagePath, uploaded_by: ownerId, upload_state: 'ready', cleanup_claimed_at: null },
          error: null,
        },
      }
    },
    rpc: async (name, args) => {
      calls.rpc.push({ name, args })
      return { data: true, error: null }
    },
  }
  return { admin, calls }
}

test('campaign media formats map to constrained MIME types, extensions, and private owner paths', () => {
  assert.deepEqual(Object.keys(AD_MEDIA_MIME_TO_EXTENSION), [
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif',
    'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'video/3gpp',
  ])
  assert.equal(resolveAdMediaMime({ name: 'CAMPAIGN.MP4', type: 'application/octet-stream' }), 'video/mp4')
  assert.equal(adMediaKindFromMime('image/heif'), 'image')
  assert.equal(adMediaKindFromMime('video/3gpp'), 'video')
  assert.equal(makeAdMediaStoragePath(ownerId, 'image/png', fileId), `staging/${ownerId}/campaign-media/${fileId}.png`)
  assert.equal(isAdMediaStoragePathForUser(imagePath, ownerId), true)
  assert.equal(isAdMediaStoragePathForUser(imagePath, otherUserId), false)
  assert.equal(makeAdMediaStoragePath(ownerId, 'image/svg+xml', fileId), null)
  assert.equal(AD_IMAGE_MAX_BYTES, 10 * 1024 * 1024)
  assert.equal(AD_VIDEO_MAX_BYTES, 300 * 1024 * 1024)
  assert.equal(AD_MEMBER_STAGING_MAX_BYTES, 600 * 1024 * 1024)
  assert.equal(AD_MEDIA_ACCEPT, 'image/*,video/*')
  assert.deepEqual(validateAdMediaReservation(imagePath, ownerId, 'image/png', AD_IMAGE_MAX_BYTES), {
    ok: true, mediaType: 'image', contentType: 'image/png', sizeBytes: AD_IMAGE_MAX_BYTES,
  })
  assert.equal(validateAdMediaReservation(imagePath, ownerId, 'image/jpeg', 1024).ok, false)
  assert.equal(validateAdMediaReservation(imagePath, ownerId, 'image/png', AD_IMAGE_MAX_BYTES + 1).ok, false)
})

test('campaign media picker supports native mobile selection and announces upload completion', async () => {
  const [uploader, styles] = await Promise.all([
    readProject('components/ads/CampaignMediaUploader.tsx'),
    readProject('components/ads/CampaignMediaUploader.module.css'),
  ])
  assert.match(uploader, /const mediaInputId = useId\(\)/)
  assert.match(uploader, /id={mediaInputId}[\s\S]*?accept={AD_MEDIA_ACCEPT}/)
  assert.match(uploader, /<label[\s\S]*?htmlFor={mediaInputId}[\s\S]*?role="button"/)
  assert.doesNotMatch(uploader, /onClick=\{\(\) => inputRef\.current\?\.click\(\)\}/)
  assert.match(uploader, /uploaded and ready\. Save your campaign to keep it\./)
  assert.match(uploader, /className={styles\.success} role="status" aria-live="polite"/)
  assert.match(styles, /\.success\s*\{/)
})

test('campaign editor uses private upload storage rather than hosted creative URL inputs', async () => {
  const editor = await readProject('app/ads/AdsManagerClient.tsx')
  assert.match(editor, /import CampaignMediaUploader, \{ type CampaignMediaUploaderHandle \}/)
  assert.match(editor, /storagePath=\{form\.mediaStoragePath \|\| null\}/)
  assert.match(editor, /ad_media_preview_url/)
  assert.match(editor, /onBusyChange=\{setMediaBusy\}/)
  assert.doesNotMatch(editor, /form\.mediaUrl/)
  assert.match(editor, /campaign\.billing_mode === 'prepaid'[\s\S]*?Boolean\(campaign\.approved_at\)/)
})

test('feed ad delivery keeps admin-free eligibility and both routes sign private campaign media', async () => {
  const [splitRoute, legacyRoute] = await Promise.all([
    readProject('app/api/ads/deliveries/route.ts'),
    readProject('app/api/ads/delivery/route.ts'),
  ])

  assert.match(splitRoute, /\.or\('billing_mode\.eq\.admin_free,funded_balance_cents\.gt\.0'\)/)
  assert.match(splitRoute, /\.or\('billing_mode\.eq\.admin_free,cost_per_click_cents\.not\.is\.null'\)/)
  assert.match(splitRoute, /ad_media_storage_path/)
  assert.match(splitRoute, /createAdCampaignMediaPreviewUrl\(admin, campaign\.ad_media_storage_path, campaign\.created_by\)/)
  assert.match(splitRoute, /mediaUrl,/)

  assert.match(legacyRoute, /ad_media_storage_path/)
  assert.match(legacyRoute, /createAdCampaignMediaPreviewUrl\(admin, campaign\.ad_media_storage_path, campaign\.created_by\)/)
  assert.match(legacyRoute, /mediaUrl,/)
})

test('shared direct and resumable uploads accept abort signals for explicit cancellation', async () => {
  const uploader = await readProject('lib/storage/directUpload.ts')
  assert.equal((uploader.match(/signal\?: AbortSignal/g) ?? []).length, 2)
  assert.match(uploader, /params\.signal\?\.addEventListener\('abort', abort/)
  assert.match(uploader, /removeAbortListener\?\.\(\)/)
  assert.match(uploader, /params\.signal\?\.aborted/)
})

test('campaign media upload bounds mobile auth and reservation waits before showing byte progress', async () => {
  const uploader = await readProject('components/ads/CampaignMediaUploader.tsx')
  assert.match(uploader, /getStoredSessionCredentials\(\)/)
  assert.match(uploader, /Session lookup timed out\. Please refresh and try again\./)
  assert.match(uploader, /RESERVE_UPLOAD_TIMEOUT_MS = 20_000/)
  assert.match(uploader, /Preparing private storage timed out\. Check your connection and retry the upload\./)
  assert.match(uploader, /const requestController = new AbortController\(\)/)
  assert.match(uploader, /if \(signal\.aborted\) throw caught/)

  const authPending = uploader.indexOf("setUploadStage('Checking your session…')")
  const reservationPending = uploader.indexOf("setUploadStage('Preparing private storage…')")
  const storageUploadStarted = uploader.indexOf("setUploadStage('Uploading to private storage…')")
  const byteProgressStarted = uploader.indexOf('setProgress({ bytesUploaded: 0, bytesTotal: readyPending.file.size')
  assert.ok(authPending >= 0 && authPending < reservationPending)
  assert.ok(reservationPending < storageUploadStarted && storageUploadStarted < byteProgressStarted)
  assert.match(uploader, /uploading \? \([\s\S]*?uploadStage[\s\S]*?progress \? <div className={styles\.track}/)
})

test('server-side Storage metadata checks owner path, allowed MIME, image/video kind, and size', async () => {
  const { admin, calls } = fakeAdmin()
  assert.deepEqual(await inspectAdCampaignMediaUpload(admin, imagePath, ownerId, 'image'), {
    ok: true,
    contentType: 'image/png',
    sizeBytes: 1024,
  })
  assert.deepEqual(calls.bucket, [AD_CAMPAIGN_MEDIA_BUCKET])

  const wrongOwner = await inspectAdCampaignMediaUpload(admin, imagePath, otherUserId, 'image')
  assert.equal(wrongOwner.ok, false)
  assert.equal(calls.info.length, 1)

  const oversized = fakeAdmin({ info: { data: { contentType: 'image/png', size: AD_IMAGE_MAX_BYTES + 1 }, error: null } })
  assert.equal((await inspectAdCampaignMediaUpload(oversized.admin, imagePath, ownerId, 'image')).ok, false)

  const wrongKind = fakeAdmin({ info: { data: { contentType: 'video/mp4', size: 1024 }, error: null } })
  assert.equal((await inspectAdCampaignMediaUpload(wrongKind.admin, imagePath, ownerId, 'image')).ok, false)
})

test('campaign media must be registered by its creator and cannot be attached during cleanup', async () => {
  const registered = fakeAdmin()
  assert.equal((await validateAdCampaignMediaUpload(registered.admin, imagePath, ownerId, 'image')).ok, true)

  const wrongCreator = fakeAdmin({ upload: {
    data: { storage_path: imagePath, uploaded_by: otherUserId, upload_state: 'ready', cleanup_claimed_at: null }, error: null,
  } })
  assert.equal((await validateAdCampaignMediaUpload(wrongCreator.admin, imagePath, ownerId, 'image')).ok, false)

  const cleanupClaimed = fakeAdmin({ upload: {
    data: { storage_path: imagePath, uploaded_by: ownerId, upload_state: 'ready', cleanup_claimed_at: '2026-11-28T12:00:00.000Z' }, error: null,
  } })
  assert.equal((await validateAdCampaignMediaUpload(cleanupClaimed.admin, imagePath, ownerId, 'image')).ok, false)
})

test('signed previews enforce creator path and use a five-minute lifetime', async () => {
  const { admin, calls } = fakeAdmin()
  const url = await createAdCampaignMediaPreviewUrl(admin, imagePath, ownerId)
  assert.equal(url, 'https://private.example/signed?token=short-lived')
  assert.deepEqual(calls.signed, [{ path: imagePath, seconds: 300 }])
  assert.equal(await createAdCampaignMediaPreviewUrl(admin, null, ownerId), null)
  await assert.rejects(() => createAdCampaignMediaPreviewUrl(admin, imagePath, otherUserId), /does not belong/)
  await assert.rejects(() => createAdCampaignMediaPreviewUrl(admin, imagePath, undefined), /does not belong/)
})

test('a failed optional preview signing does not fail the campaign list response', async () => {
  const { admin } = fakeAdmin({ signed: { data: null, error: { message: 'Storage signer unavailable' } } })
  assert.equal(await createAdCampaignMediaPreviewUrlOrNull(admin, imagePath, ownerId), null)
})

test('cleanup claims before deleting and never removes an attached or unclaimed object', async () => {
  const { admin, calls } = fakeAdmin()
  const result = await deleteAdCampaignMediaIfUnreferenced(admin, imagePath, ownerId)
  assert.deepEqual(result, { deleted: true })
  assert.deepEqual(calls.rpc.map(call => call.name), [
    'claim_ad_campaign_media_cleanup',
    'finalize_ad_campaign_media_cleanup',
  ])
  assert.deepEqual(calls.remove, [[imagePath]])

  const attached = fakeAdmin()
  attached.admin.rpc = async () => ({ data: false, error: null })
  assert.deepEqual(await deleteAdCampaignMediaIfUnreferenced(attached.admin, imagePath, ownerId), { deleted: false })
  assert.deepEqual(attached.calls.remove, [])

  const denied = fakeAdmin()
  assert.equal((await deleteAdCampaignMediaIfUnreferenced(denied.admin, imagePath, otherUserId)).deleted, false)
  assert.deepEqual(denied.calls.rpc, [])
})

test('campaign contracts support private media and explicit removal without exposing URL-only creation', async () => {
  const valid = {
    ownerType: 'personal', ownerId,
    campaignName: 'Community launch', objective: 'brand_awareness',
    headline: 'Discover FreeTrust', description: 'A real community marketplace.',
    mediaStoragePath: imagePath, mediaType: 'image', destinationUrl: '/feed',
    startAt: '2026-11-28T14:00:00.000Z', endAt: '2026-12-28T14:00:00.000Z',
    dailyBudgetCents: 1000, lifetimeBudgetCents: 5000,
  }
  const created = validateAdCampaignCreateBody(valid)
  assert.equal(created.ok, true)
  if (created.ok) {
    assert.equal(created.value.mediaStoragePath, imagePath)
    assert.equal(created.value.mediaUrl, null)
  }
  assert.equal(validateAdCampaignCreateBody({
    ...valid,
    mediaStoragePath: null,
    mediaType: 'image',
    mediaUrl: 'https://example.com/creative.jpg',
  }).ok, true)
  const memberCampaignRoute = await readProject('app/api/ads/campaigns/route.ts')
  assert.match(memberCampaignRoute, /hosted creative URLs are no longer accepted for new campaigns/)

  const current = {
    id: '2fc84ed9-33a0-4a48-8c29-e703a3cd52d8', created_by: ownerId,
    owner_type: 'personal', owner_id: ownerId, billing_mode: 'prepaid',
    campaign_name: 'Community launch', objective: 'brand_awareness',
    headline: 'Discover FreeTrust', description: 'A real community marketplace.',
    media_url: null, ad_media_storage_path: imagePath, media_type: 'image',
    destination_url: '/feed', listing_id: null, targeting: {},
    start_at: '2026-11-28T14:00:00.000Z', end_at: '2026-12-28T14:00:00.000Z',
    daily_budget_cents: 1000, lifetime_budget_cents: 5000, status: 'draft',
  }
  const cleared = validateAdCampaignUpdateBody({ mediaUrl: null, mediaStoragePath: null, mediaType: null }, current)
  assert.equal(cleared.ok, true)
  if (cleared.ok) {
    assert.equal(cleared.value.draft.mediaUrl, null)
    assert.equal(cleared.value.draft.mediaStoragePath, null)
    assert.equal(cleared.value.draft.mediaType, null)
  }

  const migration = await readProject('supabase/migrations/20261128190000_ad_campaign_private_media.sql')
  assert.match(migration, /create policy ad_campaign_media_insert_own[\s\S]*?to authenticated[\s\S]*?auth\.uid\(\)::text/)
  assert.match(migration, /on storage\.objects for select to authenticated/)
  assert.doesNotMatch(migration, /on storage\.objects for (?:update|delete)/i)
  assert.match(migration, /grant execute on function public\.claim_ad_campaign_media_cleanup\(text, uuid\) to service_role/)
  assert.match(migration, /on conflict \(id\) do nothing/)
  assert.match(migration, /Existing ad-campaign-media bucket does not match the required private media configuration/)
  assert.doesNotMatch(migration, /on conflict \(id\) do update/i)
  assert.match(migration, /ad_campaign_media_upload_is_reserved\([\s\S]*?language plpgsql[\s\S]*?for update;/)
  assert.match(migration, /c\.billing_mode = 'admin_free'[\s\S]*?c\.daily_budget_cents = 0[\s\S]*?c\.lifetime_budget_cents = 0/)
  assert.match(migration, /c\.billing_mode = 'prepaid'[\s\S]*?c\.funded_balance_cents > 0[\s\S]*?c\.spent_cents < c\.lifetime_budget_cents/)
  assert.match(migration, /c\.ad_media_storage_path is null[\s\S]*?u\.upload_state = 'ready'/)
  assert.match(migration, /function public\.list_ad_campaign_media_uploads\(p_user_id uuid\)[\s\S]*?u\.uploaded_by = p_user_id[\s\S]*?not exists \([\s\S]*?c\.ad_media_storage_path = u\.storage_path[\s\S]*?limit 200/)
  assert.match(migration, /No automatic expiry is applied/)
})

test('admin-free approval query selects private media so the route can validate it', async () => {
  const route = await readProject('app/api/admin/ads/placements/[id]/route.ts')
  assert.match(route, /media_url, ad_media_storage_path, media_type, destination_url/)
  assert.match(route, /validateAdCampaignMediaUpload\([\s\S]*?readiness\.value\.mediaStoragePath/)
})

test('members can list only their own unused uploads and explicitly reclaim quota', async () => {
  const [route, uploader] = await Promise.all([
    readProject('app/api/ads/media/route.ts'),
    readProject('components/ads/CampaignMediaUploader.tsx'),
  ])
  assert.match(route, /export async function GET\(\)/)
  assert.match(route, /list_ad_campaign_media_uploads/)
  assert.match(route, /p_user_id: user\.id/)
  assert.match(uploader, /Unused uploads/)
  assert.match(uploader, /Delete unused/)
  assert.match(uploader, /window\.confirm/)
})

test('campaign writes sign previews before commit and preserve creator-scoped media ownership', async () => {
  const [createRoute, updateRoute, adminCreateRoute] = await Promise.all([
    readProject('app/api/ads/campaigns/route.ts'),
    readProject('app/api/ads/campaigns/[id]/route.ts'),
    readProject('app/api/admin/ads/placements/route.ts'),
  ])
  const campaignCreate = createRoute.split('export async function POST')[1]
  const adminCreate = adminCreateRoute.split('export async function POST')[1]
  assert.ok(campaignCreate.indexOf('createAdCampaignMediaPreviewUrl(') < campaignCreate.indexOf(".from('ad_campaigns')\n      .insert"))
  assert.ok(adminCreate.indexOf('createAdCampaignMediaPreviewUrl(') < adminCreate.indexOf(".from('ad_campaigns')\n      .insert"))
  assert.match(updateRoute, /Only the campaign creator can replace its media file/)
  assert.match(updateRoute, /draft\.mediaStoragePath !== currentMediaPath/)
  assert.match(updateRoute, /deleteAdCampaignMediaIfUnreferenced\(admin, oldStoragePath, campaign\.created_by\)/)
  const patchRoute = updateRoute.split('export async function PATCH')[1]
  assert.ok(patchRoute.indexOf('createAdCampaignMediaPreviewUrl(') < patchRoute.indexOf(".from('ad_campaigns')\n      .update"))
})
