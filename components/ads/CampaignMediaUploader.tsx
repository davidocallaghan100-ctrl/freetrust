'use client'

import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import {
  AD_CAMPAIGN_MEDIA_BUCKET,
  AD_MEDIA_ACCEPT,
  adMediaKindFromMime,
  adMediaMaxBytes,
  makeAdMediaStoragePath,
  resolveAdMediaMime,
} from '@/lib/ads/media'
import {
  formatUploadProgress,
  getVideoUploadTimeoutMs,
  PHOTO_UPLOAD_TIMEOUT_MS,
  RESUMABLE_UPLOAD_THRESHOLD_BYTES,
  uploadToSupabaseStorageDirect,
  uploadVideoResumable,
  type UploadProgressSnapshot,
} from '@/lib/storage/directUpload'
import { createClient } from '@/lib/supabase/client'
import styles from './CampaignMediaUploader.module.css'

export type CampaignMediaUploaderHandle = {
  discardStagedUploads: () => void
  markCommitted: () => void
}

type MediaChange = {
  storagePath: string | null
  mediaType: 'image' | 'video' | null
  clearExisting: boolean
}

type PendingRetry = { file: File; storagePath: string; kind: 'image' | 'video'; mime: string }
type StagedUpload = {
  storagePath: string
  contentType: string
  sizeBytes: number
  uploadState: 'uploading' | 'ready'
  createdAt: string
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

const CampaignMediaUploader = forwardRef<CampaignMediaUploaderHandle, {
  storagePath: string | null
  mediaType: 'image' | 'video' | ''
  previewUrl: string | null
  legacyMediaUrl?: string | null
  disabled?: boolean
  onChange: (media: MediaChange) => void
  onBusyChange?: (busy: boolean) => void
}>(function CampaignMediaUploader({
  storagePath,
  mediaType,
  previewUrl,
  legacyMediaUrl = null,
  disabled = false,
  onChange,
  onBusyChange,
}, ref) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const mediaInputId = useId()
  const stagedPathsRef = useRef(new Set<string>())
  const cleanupInFlightRef = useRef(new Set<string>())
  const activeUploadControllerRef = useRef<AbortController | null>(null)
  const activeUploadPathRef = useRef<string | null>(null)
  const mountedRef = useRef(false)
  const localPreviewRef = useRef<string | null>(null)
  const [localPreviewUrl, setLocalPreviewUrl] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState<UploadProgressSnapshot | null>(null)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [retry, setRetry] = useState<PendingRetry | null>(null)
  const [dragging, setDragging] = useState(false)
  const [stagedUploads, setStagedUploads] = useState<StagedUpload[]>([])
  const [stagedUploadsError, setStagedUploadsError] = useState('')
  const [loadingStagedUploads, setLoadingStagedUploads] = useState(false)
  const controlsDisabled = uploading || disabled

  const refreshStagedUploads = useCallback(async () => {
    setLoadingStagedUploads(true)
    try {
      const response = await fetch('/api/ads/media', { cache: 'no-store' })
      const payload = await response.json().catch(() => ({})) as { error?: unknown; uploads?: unknown }
      if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : 'Unused campaign media could not be loaded.')
      const uploads = Array.isArray(payload.uploads) ? payload.uploads as StagedUpload[] : []
      setStagedUploads(uploads)
      setStagedUploadsError('')
    } catch (caught) {
      setStagedUploadsError(caught instanceof Error ? caught.message : 'Unused campaign media could not be loaded.')
    } finally {
      setLoadingStagedUploads(false)
    }
  }, [])

  const cleanupPath = useCallback(async (path: string) => {
    if (cleanupInFlightRef.current.has(path)) return false
    cleanupInFlightRef.current.add(path)
    try {
      const response = await fetch('/api/ads/media', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        keepalive: true,
        body: JSON.stringify({ storagePath: path }),
      })
      if (response.ok) {
        stagedPathsRef.current.delete(path)
        return true
      }
      return false
    } catch {
      // Keep the reservation tracked for another attempt while the form remains mounted.
      return false
    } finally {
      cleanupInFlightRef.current.delete(path)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void refreshStagedUploads()
    const stagedPaths = stagedPathsRef.current
    return () => {
      mountedRef.current = false
      activeUploadControllerRef.current?.abort()
      if (localPreviewRef.current) URL.revokeObjectURL(localPreviewRef.current)
      // An active upload's rejection handler runs cleanup after its transport aborts.
      if (activeUploadPathRef.current) return
      Array.from(stagedPaths).forEach(path => { void cleanupPath(path) })
    }
  }, [cleanupPath, refreshStagedUploads])

  const changeBusy = (busy: boolean) => {
    if (!mountedRef.current) return
    setUploading(busy)
    onBusyChange?.(busy)
  }

  useImperativeHandle(ref, () => ({
    discardStagedUploads() {
      const paths = Array.from(stagedPathsRef.current)
      paths.forEach(path => { void cleanupPath(path) })
    },
    markCommitted() {
      stagedPathsRef.current.clear()
    },
  }), [cleanupPath])

  const reserveUpload = async (pending: PendingRetry, signal: AbortSignal) => {
    const response = await fetch('/api/ads/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal,
      body: JSON.stringify({
        action: 'reserve',
        storagePath: pending.storagePath,
        mediaType: pending.kind,
        contentType: pending.mime,
        sizeBytes: pending.file.size,
      }),
    })
    const payload = await response.json().catch(() => ({})) as { error?: unknown; reserved?: unknown }
    if (!response.ok || payload.reserved !== true) {
      throw new Error(typeof payload.error === 'string' ? payload.error : 'Campaign media capacity could not be reserved; retry the upload.')
    }
  }

  const completeUpload = async (path: string, kind: 'image' | 'video') => {
    const response = await fetch('/api/ads/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ action: 'complete', storagePath: path, mediaType: kind }),
    })
    const payload = await response.json().catch(() => ({})) as { error?: unknown; registered?: unknown }
    if (!response.ok || payload.registered !== true) {
      throw new Error(typeof payload.error === 'string' ? payload.error : 'Uploaded media could not be verified; retry the upload.')
    }
  }

  const finishUpload = async (pending: PendingRetry, localUrl: string) => {
    const previousPath = storagePath
    if (previousPath && previousPath !== pending.storagePath && stagedPathsRef.current.has(previousPath)) {
      await cleanupPath(previousPath)
    }
    if (localPreviewRef.current && localPreviewRef.current !== localUrl) {
      URL.revokeObjectURL(localPreviewRef.current)
    }
    stagedPathsRef.current.add(pending.storagePath)
    localPreviewRef.current = localUrl
    setLocalPreviewUrl(localUrl)
    onChange({ storagePath: pending.storagePath, mediaType: pending.kind, clearExisting: true })
    setRetry(null)
    setSuccess(`${pending.kind === 'image' ? 'Image' : 'Video'} uploaded and ready. Save your campaign to keep it.`)
    setProgress({ bytesUploaded: pending.file.size, bytesTotal: pending.file.size, percent: 100, etaSeconds: 0 })
  }

  const performUpload = async (pending: PendingRetry) => {
    if (controlsDisabled) return
    const controller = new AbortController()
    activeUploadControllerRef.current = controller
    setError('')
    setSuccess('')
    setProgress({ bytesUploaded: 0, bytesTotal: pending.file.size, percent: 0, etaSeconds: null })
    changeBusy(true)
    let objectUrl: string | null = null
    let uploadAttempt = pending

    try {
      const supabase = createClient()
      const { data: { session }, error: sessionError } = await supabase.auth.getSession()
      if (sessionError || !session?.access_token || !session.user) {
        throw new Error('Your session expired. Sign in again, then retry the upload.')
      }

      const readyPending = pending.storagePath
        ? pending
        : {
            ...pending,
            storagePath: makeAdMediaStoragePath(session.user.id, pending.mime, crypto.randomUUID()) ?? '',
          }
      if (!readyPending.storagePath) throw new Error('Your account session could not be verified. Refresh and try again.')
      uploadAttempt = readyPending

      stagedPathsRef.current.add(readyPending.storagePath)
      activeUploadPathRef.current = readyPending.storagePath
      await reserveUpload(readyPending, controller.signal)

      objectUrl = URL.createObjectURL(readyPending.file)
      let uploadError: unknown = null
      try {
        if (readyPending.kind === 'video' && readyPending.file.size >= RESUMABLE_UPLOAD_THRESHOLD_BYTES) {
          await uploadVideoResumable({
            bucket: AD_CAMPAIGN_MEDIA_BUCKET,
            storagePath: readyPending.storagePath,
            file: readyPending.file,
            contentType: readyPending.mime,
            accessToken: session.access_token,
            timeoutMs: getVideoUploadTimeoutMs(readyPending.file.size),
            signal: controller.signal,
            onProgress: snapshot => { if (mountedRef.current) setProgress(snapshot) },
          })
        } else {
          await uploadToSupabaseStorageDirect({
            bucket: AD_CAMPAIGN_MEDIA_BUCKET,
            storagePath: readyPending.storagePath,
            file: readyPending.file,
            contentType: readyPending.mime,
            accessToken: session.access_token,
            timeoutMs: readyPending.kind === 'video' ? getVideoUploadTimeoutMs(readyPending.file.size) : PHOTO_UPLOAD_TIMEOUT_MS,
            signal: controller.signal,
            onProgress: snapshot => { if (mountedRef.current) setProgress(snapshot) },
          })
        }
      } catch (caught) {
        uploadError = caught
      }
      if (controller.signal.aborted) throw uploadError ?? new Error('Upload cancelled.')
      activeUploadControllerRef.current = null
      activeUploadPathRef.current = null

      try {
        await completeUpload(readyPending.storagePath, readyPending.kind)
      } catch (registrationError) {
        if (uploadError) throw uploadError
        throw registrationError
      }

      if (!mountedRef.current) {
        await cleanupPath(readyPending.storagePath)
        return
      }
      await finishUpload(readyPending, objectUrl)
      objectUrl = null
      await refreshStagedUploads()
    } catch (caught) {
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      if (controller.signal.aborted) {
        if (uploadAttempt.storagePath) void cleanupPath(uploadAttempt.storagePath)
        return
      }
      const message = caught instanceof Error ? caught.message : 'The media upload failed. Check your connection and retry.'
      if (mountedRef.current) {
        setError(message)
        setRetry(uploadAttempt)
        setProgress(null)
        void refreshStagedUploads()
      }
    } finally {
      if (activeUploadControllerRef.current === controller) activeUploadControllerRef.current = null
      if (activeUploadPathRef.current === uploadAttempt.storagePath) activeUploadPathRef.current = null
      changeBusy(false)
    }
  }

  const chooseFile = (file: File | undefined) => {
    if (!file || controlsDisabled) return
    if (retry?.storagePath && stagedPathsRef.current.has(retry.storagePath)) {
      void cleanupPath(retry.storagePath)
    }
    setError('')
    setSuccess('')
    const mime = resolveAdMediaMime(file)
    const kind = mime ? adMediaKindFromMime(mime) : null
    if (!mime || !kind) {
      setError('Choose a JPEG, PNG, GIF, WebP, HEIC, or HEIF image, or an MP4, WebM, QuickTime, M4V, or 3GPP video.')
      return
    }
    if (file.size <= 0 || file.size > adMediaMaxBytes(kind)) {
      const limitMb = Math.round(adMediaMaxBytes(kind) / (1024 * 1024))
      setError(`This ${kind} must be no larger than ${limitMb} MiB.`)
      return
    }
    void performUpload({ file, storagePath: '', kind, mime })
  }

  const removeMedia = () => {
    if (controlsDisabled) return
    if (localPreviewRef.current) URL.revokeObjectURL(localPreviewRef.current)
    localPreviewRef.current = null
    setLocalPreviewUrl(null)
    setProgress(null)
    setError('')
    setSuccess('')
    setRetry(null)
    if (storagePath && stagedPathsRef.current.has(storagePath)) void cleanupPath(storagePath)
    onChange({ storagePath: null, mediaType: null, clearExisting: Boolean(storagePath || legacyMediaUrl) })
  }

  const displayUrl = localPreviewUrl ?? (storagePath ? previewUrl : legacyMediaUrl)
  const displayType = localPreviewUrl ? mediaType : mediaType || ''
  return (
    <div className={styles.uploader}>
      <div className={styles.heading}>
        <div>
          <strong>Campaign media <span>Optional</span></strong>
          <p>Private until FreeTrust approves the campaign.</p>
        </div>
        {displayUrl ? <button type="button" className={styles.remove} onClick={removeMedia} disabled={controlsDisabled}>Remove media</button> : null}
      </div>

      {displayUrl ? (
        <div className={styles.preview}>
          {displayType === 'video' ? (
            <video src={displayUrl} controls muted playsInline preload="metadata" aria-label="Campaign media preview" />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={displayUrl} alt="Campaign media preview" />
          )}
          {!localPreviewUrl && legacyMediaUrl && !storagePath ? <span className={styles.legacy}>Existing campaign media</span> : null}
        </div>
      ) : null}

      <div
        className={`${styles.dropzone} ${dragging ? styles.dragging : ''} ${uploading ? styles.busy : ''}`}
        onDragEnter={event => { event.preventDefault(); if (!controlsDisabled) setDragging(true) }}
        onDragOver={event => event.preventDefault()}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
        }}
        onDrop={event => {
          event.preventDefault()
          setDragging(false)
          chooseFile(event.dataTransfer.files[0])
        }}
      >
        <input
          ref={inputRef}
          id={mediaInputId}
          className={styles.fileInput}
          type="file"
          accept={AD_MEDIA_ACCEPT}
          disabled={controlsDisabled}
          aria-label="Choose campaign image or video"
          aria-hidden="true"
          tabIndex={-1}
          onChange={event => {
            chooseFile(event.currentTarget.files?.[0])
            event.currentTarget.value = ''
          }}
        />
        <span className={styles.uploadIcon} aria-hidden="true">↑</span>
        <strong>{uploading ? 'Uploading privately…' : displayUrl ? 'Replace campaign media' : 'Add an image or video'}</strong>
        <span>Drop a file here or choose one from this device.</span>
        <label
          htmlFor={mediaInputId}
          className={styles.chooseButton}
          role="button"
          tabIndex={controlsDisabled ? -1 : 0}
          aria-disabled={controlsDisabled}
          onClick={event => { if (controlsDisabled) event.preventDefault() }}
          onKeyDown={event => {
            if (!controlsDisabled && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
              inputRef.current?.click()
            }
          }}
        >
          {uploading ? 'Uploading…' : 'Choose media'}
        </label>
        <small>JPEG, PNG, GIF, WebP, HEIC, HEIF · MP4, WebM, QuickTime, M4V, 3GPP · images ≤10 MiB, videos ≤300 MiB</small>
      </div>

      {uploading && progress ? (
        <div className={styles.progress} role="status" aria-live="polite">
          <div className={styles.progressHeader}><span>Uploading to private storage</span><strong>{formatUploadProgress(progress)}</strong></div>
          <div className={styles.track}><span style={{ width: `${progress.percent}%` }} /></div>
        </div>
      ) : null}
      {success ? <div className={styles.success} role="status" aria-live="polite">{success}</div> : null}
      {error ? (
        <div className={styles.error} role="alert">
          <span>{error}</span>
          {retry ? (
            <div className={styles.errorActions}>
              <button type="button" onClick={() => void performUpload(retry)} disabled={controlsDisabled}>Retry upload</button>
              <button
                type="button"
                onClick={() => {
                  const path = retry.storagePath
                  if (!path) { setRetry(null); setError(''); return }
                  void cleanupPath(path).then(cleaned => {
                    if (cleaned) { setRetry(null); setError('') }
                    else setError('This staged upload could not be removed yet. Retry cleanup or keep the upload and try again.')
                  })
                }}
                disabled={controlsDisabled}
              >Discard upload</button>
            </div>
          ) : null}
        </div>
      ) : null}

      {stagedUploads.length > 0 || stagedUploadsError ? (
        <section className={styles.staged} aria-label="Unused campaign media">
          <div className={styles.stagedHeader}>
            <div>
              <strong>Unused uploads</strong>
              <span>These files count toward your 600 MiB staging limit.</span>
            </div>
            <button type="button" onClick={() => void refreshStagedUploads()} disabled={loadingStagedUploads}>
              {loadingStagedUploads ? 'Checking…' : 'Refresh'}
            </button>
          </div>
          {stagedUploadsError ? <p className={styles.stagedError} role="alert">{stagedUploadsError}</p> : null}
          {stagedUploads.length > 0 ? (
            <ul className={styles.stagedList}>
              {stagedUploads.filter(upload => upload.storagePath !== storagePath).map(upload => (
                <li key={upload.storagePath}>
                  <span>
                    <strong>{upload.contentType} · {formatMiB(upload.sizeBytes)}</strong>
                    <small>{upload.uploadState === 'ready' ? 'Ready to attach' : 'Incomplete upload'} · counts toward limit</small>
                  </span>
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={() => {
                      if (!window.confirm(`Delete this unused ${formatMiB(upload.sizeBytes)} campaign-media upload?`)) return
                      void cleanupPath(upload.storagePath).then(async cleaned => {
                        if (cleaned) await refreshStagedUploads()
                        else setStagedUploadsError('This upload could not be removed. It may be attached to a campaign or cleanup is still in progress.')
                      })
                    }}
                  >Delete unused</button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  )
})

export default CampaignMediaUploader
