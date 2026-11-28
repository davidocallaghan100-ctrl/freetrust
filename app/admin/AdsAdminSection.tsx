'use client'

import { type FormEvent, useCallback, useEffect, useState } from 'react'
import styles from './AdsAdminSection.module.css'
import { useRef } from 'react'
import CampaignMediaUploader, { type CampaignMediaUploaderHandle } from '@/components/ads/CampaignMediaUploader'

type Metrics = { impressions: number; clicks: number; spendCents: number }
type StaticPlacement = {
  id: string
  name: string
  headline: string
  description: string
  placement: string
  href: string
  performanceTracked: boolean
}
type AdminPlacement = {
  id: string
  campaign_name: string
  headline: string
  description: string
  media_url: string | null
  ad_media_storage_path: string | null
  ad_media_preview_url?: string | null
  destination_url: string | null
  listing_id: string | null
  media_type: 'image' | 'video' | null
  start_at: string
  end_at: string | null
  status: string
  pause_reason: string | null
  rejection_reason: string | null
  metrics: Metrics
}
type ReviewCampaign = {
  id: string
  campaign_name: string
  headline: string
  daily_budget_cents: number
  lifetime_budget_cents: number
  funded_balance_cents: number
  media_url: string | null
  ad_media_storage_path: string | null
  ad_media_preview_url?: string | null
  media_type: 'image' | 'video' | null
  description: string
}
type PlacementPayload = { staticPlacements?: StaticPlacement[]; campaigns?: AdminPlacement[] }
type CampaignPayload = { campaigns?: ReviewCampaign[] }
type FormState = {
  campaignName: string
  objective: string
  headline: string
  description: string
  destinationUrl: string
  mediaStoragePath: string
  mediaType: '' | 'image' | 'video'
  clearExistingMedia: boolean
  startAt: string
  endAt: string
}

const OBJECTIVES = [
  ['brand_awareness', 'Build brand awareness'],
  ['promote_business', 'Promote a business'],
  ['promote_service', 'Promote a service'],
  ['promote_product', 'Promote a product'],
  ['generate_enquiries', 'Generate enquiries'],
  ['marketplace_transactions', 'Grow marketplace sales'],
  ['profile_visits', 'Get profile visits'],
]

function localDateTime(value: Date): string {
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}`
}

function defaultForm(): FormState {
  const start = new Date(Date.now() + 60 * 60 * 1000)
  start.setSeconds(0, 0)
  const end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000)
  return {
    campaignName: '',
    objective: 'brand_awareness',
    headline: '',
    description: '',
    destinationUrl: '',
    mediaStoragePath: '',
    mediaType: '',
    clearExistingMedia: false,
    startAt: localDateTime(start),
    endAt: localDateTime(end),
  }
}

function dateLabel(value: string | null): string {
  if (value === null) return 'No end date'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'short' })
}

function count(value: number): string {
  return new Intl.NumberFormat('en-IE').format(value)
}

function euro(cents: number): string {
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(cents / 100)
}

function statusLabel(value: string): string {
  const labels: Record<string, string> = {
    pending_approval: 'Needs approval',
    active: 'Live',
    paused: 'Paused',
    completed: 'Ended',
    rejected: 'Rejected',
    draft: 'Draft',
  }
  return labels[value] ?? value.replaceAll('_', ' ')
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return response.json().catch(() => ({})) as Promise<Record<string, unknown>>
}

function errorMessage(payload: Record<string, unknown>, fallback: string): string {
  return typeof payload.error === 'string' ? payload.error : fallback
}

export default function AdsAdminSection() {
  const [staticPlacements, setStaticPlacements] = useState<StaticPlacement[]>([])
  const [placements, setPlacements] = useState<AdminPlacement[]>([])
  const [reviewQueue, setReviewQueue] = useState<ReviewCampaign[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [form, setForm] = useState<FormState | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [mediaBusy, setMediaBusy] = useState(false)
  const mediaUploaderRef = useRef<CampaignMediaUploaderHandle | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [placementResponse, reviewResponse] = await Promise.all([
        fetch('/api/admin/ads/placements', { cache: 'no-store' }),
        fetch('/api/admin/ads/campaigns?status=pending_approval&limit=100', { cache: 'no-store' }),
      ])
      const [placementPayload, reviewPayload] = await Promise.all([json(placementResponse), json(reviewResponse)])
      if (!placementResponse.ok) throw new Error(errorMessage(placementPayload, 'Admin placements could not be loaded'))
      if (!reviewResponse.ok) throw new Error(errorMessage(reviewPayload, 'Member campaign review queue could not be loaded'))
      const placementsData = placementPayload as PlacementPayload
      const reviewData = reviewPayload as CampaignPayload
      setStaticPlacements(Array.isArray(placementsData.staticPlacements) ? placementsData.staticPlacements : [])
      setPlacements(Array.isArray(placementsData.campaigns) ? placementsData.campaigns : [])
      setReviewQueue(Array.isArray(reviewData.campaigns) ? reviewData.campaigns : [])
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Ads administration could not be loaded')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const updateForm = (key: keyof FormState, value: string) => {
    setForm(current => current ? { ...current, [key]: value } : current)
  }

  const savePlacement = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!form || saving || mediaBusy) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch('/api/admin/ads/placements', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaignName: form.campaignName.trim(),
          objective: form.objective,
          headline: form.headline.trim(),
          description: form.description.trim(),
          destinationUrl: form.destinationUrl.trim(),
          mediaStoragePath: form.mediaStoragePath.trim() || null,
          mediaType: form.mediaStoragePath.trim() ? form.mediaType : null,
          startAt: new Date(form.startAt).toISOString(),
          endAt: new Date(form.endAt).toISOString(),
          targeting: {},
        }),
      })
      const payload = await json(response)
      if (!response.ok) throw new Error(errorMessage(payload, 'Free admin placement could not be created'))
      mediaUploaderRef.current?.markCommitted()
      setForm(null)
      setNotice('Placement submitted for admin review. It will be free to advertise and will not use a prepaid balance.')
      await load()
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Free admin placement could not be created')
    } finally {
      setSaving(false)
    }
  }

  const placementAction = async (campaign: AdminPlacement, action: 'approve' | 'pause' | 'resume' | 'reject') => {
    if (busyId) return
    const reason = action === 'reject' ? window.prompt('Reason for rejecting this placement', '') : null
    if (action === 'reject' && reason === null) return
    setBusyId(campaign.id)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/admin/ads/placements/${encodeURIComponent(campaign.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'reject' ? { action, reason } : { action }),
      })
      const payload = await json(response)
      if (!response.ok) throw new Error(errorMessage(payload, 'Admin placement could not be updated'))
      setNotice(action === 'approve' ? 'Free placement approved.' : action === 'pause' ? 'Placement paused.' : action === 'resume' ? 'Placement resumed.' : 'Placement rejected.')
      await load()
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'Admin placement could not be updated')
    } finally {
      setBusyId('')
    }
  }

  const reviewAction = async (campaign: ReviewCampaign, action: 'approve' | 'reject') => {
    if (busyId) return
    let body: Record<string, unknown>
    if (action === 'approve') {
      const input = window.prompt('Set the member campaign click price in EUR (for example, 0.20)', '0.20')
      if (input === null) return
      const cents = Math.round(Number(input) * 100)
      if (!Number.isFinite(cents) || cents < 1 || cents > 2_000_000_000) {
        setError('Enter a valid positive EUR click price.')
        return
      }
      body = { action, costPerClickCents: cents }
    } else {
      const reason = window.prompt('Reason for rejecting this member campaign', '')
      if (reason === null) return
      body = { action, reason }
    }
    setBusyId(campaign.id)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/admin/ads/campaigns/${encodeURIComponent(campaign.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await json(response)
      if (!response.ok) throw new Error(errorMessage(payload, 'Member campaign could not be updated'))
      setNotice(action === 'approve' ? 'Member campaign approved. It still requires prepaid funds before delivery.' : 'Member campaign rejected.')
      await load()
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'Member campaign could not be updated')
    } finally {
      setBusyId('')
    }
  }

  const closeCreateForm = () => {
    mediaUploaderRef.current?.discardStagedUploads()
    setForm(null)
  }

  return (
    <section id="ads" className={styles.section} aria-labelledby="ads-heading">
      <div className={styles.sectionHeader}>
        <div>
          <p className={styles.eyebrow}>Administered placements</p>
          <h2 id="ads-heading">Ads &amp; placements</h2>
          <p className={styles.subheading}>Manage the existing feed promotion and your free admin ads.</p>
        </div>
        <div className={styles.headerActions}>
          <button type="button" className={styles.secondaryButton} onClick={() => void load()} disabled={loading}>↻ Refresh</button>
          <button type="button" className={styles.primaryButton} onClick={() => { setError(''); setNotice(''); if (form) closeCreateForm(); else setForm(defaultForm()) }} disabled={mediaBusy}>
            {form ? 'Close form' : '+ Create free admin ad'}
          </button>
        </div>
      </div>

      <div className={styles.policyNote}>
        <span aria-hidden="true">✓</span>
        Admin placements are free to advertise. They remain labelled Sponsored and use the normal feed cadence; member ads stay prepaid.
      </div>
      {error ? <div className={styles.alert} role="alert">{error}</div> : null}
      {notice ? <div className={styles.success} role="status">{notice}</div> : null}

      {form ? (
        <form className={styles.formPanel} onSubmit={savePlacement}>
          <div className={styles.formHeading}>
            <div><p className={styles.eyebrow}>Zero advertiser charge</p><h3>Create a free admin ad</h3></div>
            <button className={styles.closeButton} type="button" onClick={closeCreateForm} aria-label="Close form" disabled={mediaBusy}>×</button>
          </div>
          <p className={styles.formIntro}>No click price or funding is collected. New placements start in review and use the normal Sponsored disclosure and feed schedule.</p>
          <div className={styles.formGrid}>
            <label className={styles.field}><span>Campaign name</span><input value={form.campaignName} onChange={event => updateForm('campaignName', event.target.value)} required maxLength={120} placeholder="e.g. FreeTrust community launch" /></label>
            <label className={styles.field}><span>Objective</span><select value={form.objective} onChange={event => updateForm('objective', event.target.value)}>{OBJECTIVES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label className={styles.fieldWide}><span>Headline</span><input value={form.headline} onChange={event => updateForm('headline', event.target.value)} required maxLength={120} /></label>
            <label className={styles.fieldWide}><span>Description</span><textarea value={form.description} onChange={event => updateForm('description', event.target.value)} required maxLength={700} rows={3} /></label>
            <label className={styles.fieldWide}><span>Add link</span><input value={form.destinationUrl} onChange={event => updateForm('destinationUrl', event.target.value)} required maxLength={2048} inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="https://… or /feed" /><small>This is where people go when they tap the ad. Placement is automatic in the Newsfeed.</small></label>
            <div className={styles.fieldWide}>
              <CampaignMediaUploader
                key="new-admin-campaign"
                ref={mediaUploaderRef}
                storagePath={form.mediaStoragePath || null}
                mediaType={form.mediaType}
                previewUrl={null}
                disabled={saving}
                onBusyChange={setMediaBusy}
                onChange={media => setForm(current => current ? {
                  ...current,
                  mediaStoragePath: media.storagePath ?? '',
                  mediaType: media.mediaType ?? '',
                  clearExistingMedia: media.clearExisting,
                } : current)}
              />
            </div>
            <label className={styles.field}><span>Start date and time</span><input type="datetime-local" value={form.startAt} onChange={event => updateForm('startAt', event.target.value)} required /></label>
            <label className={styles.field}><span>End date and time</span><input type="datetime-local" value={form.endAt} onChange={event => updateForm('endAt', event.target.value)} required /></label>
          </div>
          <div className={styles.formFooter}>
            <span>Times are saved in UTC. No budget fields are used for admin placements.</span>
            <button type="submit" className={styles.primaryButton} disabled={saving || mediaBusy}>{mediaBusy ? 'Uploading media…' : saving ? 'Saving…' : 'Submit for review'}</button>
          </div>
        </form>
      ) : null}

      <div className={styles.placementsGrid}>
        <div className={styles.panel}>
          <div className={styles.panelHeading}><div><p className={styles.eyebrow}>Already on the feed</p><h3>Your free placements</h3></div><span className={styles.countBadge}>{staticPlacements.length + placements.length}</span></div>
          {loading ? <div className={styles.emptyState}>Loading placements…</div> : (
            <div className={styles.placementList}>
              {staticPlacements.map(item => (
                <article key={item.id} className={styles.staticPlacement}>
                  <div className={styles.staticTop}><span className={styles.partnerIcon} aria-hidden="true">🚀</span><div className={styles.staticTitle}><strong>{item.name}</strong><span>Sponsored partner · Static placement</span></div><span className={styles.freeBadge}>Free · admin</span></div>
                  <h4>{item.headline}</h4>
                  <p>{item.description}</p>
                  <div className={styles.placementMeta}><span>{item.placement}</span><span>Active</span></div>
                  <p className={styles.untracked}>Performance not tracked for this static partner card.</p>
                  <a href={item.href} target="_blank" rel="sponsored nofollow noopener" className={styles.textLink}>Open partner destination ↗</a>
                </article>
              ))}
              {placements.map(campaign => (
                <article key={campaign.id} className={styles.campaignCard}>
                  {(campaign.ad_media_preview_url || campaign.media_url) && campaign.media_type ? (
                    <div className={styles.mediaPreview}>
                      {campaign.media_type === 'video'
                        ? <video src={campaign.ad_media_preview_url || campaign.media_url || ''} controls muted playsInline preload="metadata" aria-label="Admin campaign media preview" />
                        : <img src={campaign.ad_media_preview_url || campaign.media_url || ''} alt="Campaign media preview" />}
                    </div>
                  ) : null}
                  <div className={styles.campaignTop}><div><strong>{campaign.campaign_name}</strong><span>{campaign.headline}</span></div><span className={`${styles.status} ${styles[`status_${campaign.status}`] ?? ''}`}>{statusLabel(campaign.status)}</span></div>
                  <p className={styles.campaignDescription}>{campaign.description}</p>
                  <div className={styles.metricsRow}>
                    <span><strong>{count(campaign.metrics.impressions)}</strong> impressions</span>
                    <span><strong>{count(campaign.metrics.clicks)}</strong> clicks</span>
                    <span><strong>€0.00</strong> charged</span>
                  </div>
                  <div className={styles.placementMeta}><span>{dateLabel(campaign.start_at)} – {dateLabel(campaign.end_at)}</span><span>Admin free · no prepaid balance</span></div>
                  {campaign.status === 'rejected' && campaign.rejection_reason ? <p className={styles.reason}>Review note: {campaign.rejection_reason}</p> : null}
                  <div className={styles.rowActions}>
                    {campaign.status === 'pending_approval' ? <button type="button" className={styles.primaryButton} onClick={() => void placementAction(campaign, 'approve')} disabled={busyId === campaign.id}>{busyId === campaign.id ? 'Saving…' : 'Approve & place'}</button> : null}
                    {campaign.status === 'active' ? <button type="button" className={styles.secondaryButton} onClick={() => void placementAction(campaign, 'pause')} disabled={busyId === campaign.id}>Pause</button> : null}
                    {campaign.status === 'paused' && campaign.pause_reason === 'admin_moderation' ? <button type="button" className={styles.secondaryButton} onClick={() => void placementAction(campaign, 'resume')} disabled={busyId === campaign.id}>Resume</button> : null}
                    {campaign.status === 'pending_approval' || campaign.status === 'draft' ? <button type="button" className={styles.dangerButton} onClick={() => void placementAction(campaign, 'reject')} disabled={busyId === campaign.id}>Reject</button> : null}
                  </div>
                </article>
              ))}
              {!staticPlacements.length && !placements.length ? <div className={styles.emptyState}>No placements to show.</div> : null}
            </div>
          )}
        </div>

        <div className={styles.panel}>
          <div className={styles.panelHeading}><div><p className={styles.eyebrow}>Paid member ads</p><h3>Campaigns awaiting review</h3></div><span className={styles.countBadge}>{reviewQueue.length}</span></div>
          {loading ? <div className={styles.emptyState}>Loading review queue…</div> : reviewQueue.length ? (
            <div className={styles.placementList}>
              {reviewQueue.map(campaign => (
                <article key={campaign.id} className={styles.reviewCard}>
                  <div className={styles.campaignTop}><div><strong>{campaign.campaign_name}</strong><span>{campaign.headline}</span></div><span className={styles.memberBadge}>Prepaid member ad</span></div>
                  {campaign.description ? <p className={styles.campaignDescription}>{campaign.description}</p> : null}
                  {(campaign.ad_media_preview_url || campaign.media_url) && campaign.media_type ? (
                    <div className={styles.mediaPreview}>
                      {campaign.media_type === 'video'
                        ? <video src={campaign.ad_media_preview_url || campaign.media_url || ''} controls muted playsInline preload="metadata" aria-label="Member campaign media preview" />
                        : <img src={campaign.ad_media_preview_url || campaign.media_url || ''} alt="Member campaign media preview" />}
                    </div>
                  ) : null}
                  <div className={styles.placementMeta}><span>Daily cap {euro(campaign.daily_budget_cents)}</span><span>Lifetime {euro(campaign.lifetime_budget_cents)}</span><span>Funded {euro(campaign.funded_balance_cents)}</span></div>
                  <div className={styles.rowActions}>
                    <button type="button" className={styles.primaryButton} onClick={() => void reviewAction(campaign, 'approve')} disabled={busyId === campaign.id}>{busyId === campaign.id ? 'Saving…' : 'Approve · set CPC'}</button>
                    <button type="button" className={styles.dangerButton} onClick={() => void reviewAction(campaign, 'reject')} disabled={busyId === campaign.id}>Reject</button>
                  </div>
                </article>
              ))}
            </div>
          ) : <div className={styles.emptyState}><span aria-hidden="true">✓</span><strong>No campaigns awaiting review</strong><span>Member campaigns remain prepaid and only deliver after approval and funding.</span></div>}
        </div>
      </div>
    </section>
  )
}
