'use client'

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import styles from './AdsManager.module.css'
import { summarizeAdCampaigns } from '@/lib/ads/dashboard'
import CampaignMediaUploader, { type CampaignMediaUploaderHandle } from '@/components/ads/CampaignMediaUploader'

type CampaignPerformance = {
  impressions: number
  clicks: number
  spendCents: number
}

type Campaign = {
  id: string
  owner_type: 'personal' | 'business' | 'organisation'
  owner_id: string
  billing_mode: 'prepaid' | 'admin_free'
  campaign_name: string
  objective: string
  headline: string
  description: string
  media_url: string | null
  ad_media_storage_path?: string | null
  ad_media_preview_url?: string | null
  media_type: 'image' | 'video' | null
  destination_url: string | null
  listing_id: string | null
  start_at: string
  end_at: string
  daily_budget_cents: number
  lifetime_budget_cents: number
  cost_per_click_cents: number | null
  funded_balance_cents: number
  total_funded_cents: number
  spent_cents: number
  status: string
  pause_reason: string | null
  approved_at: string | null
  rejection_reason: string | null
  created_at: string
  updated_at: string
  metrics?: CampaignPerformance | null
}

type CampaignForm = {
  campaignName: string
  objective: string
  headline: string
  description: string
  destination: string
  mediaStoragePath: string
  mediaType: '' | 'image' | 'video'
  clearExistingMedia: boolean
  startAt: string
  endAt: string
  dailyBudget: string
  lifetimeBudget: string
}

const OBJECTIVES = [
  { value: 'brand_awareness', label: 'Build brand awareness' },
  { value: 'promote_business', label: 'Promote a business' },
  { value: 'promote_service', label: 'Promote a service' },
  { value: 'promote_product', label: 'Promote a product' },
  { value: 'generate_enquiries', label: 'Generate enquiries' },
  { value: 'marketplace_transactions', label: 'Grow marketplace sales' },
  { value: 'profile_visits', label: 'Get profile visits' },
]

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function dateTimeLocalValue(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function localDateTimeToIso(value: string): string | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function defaultForm(): CampaignForm {
  const start = new Date(Date.now() + 60 * 60 * 1000)
  start.setSeconds(0, 0)
  const end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000)
  return {
    campaignName: '',
    objective: 'brand_awareness',
    headline: '',
    description: '',
    destination: '',
    mediaStoragePath: '',
    mediaType: '',
    clearExistingMedia: false,
    startAt: dateTimeLocalValue(start),
    endAt: dateTimeLocalValue(end),
    dailyBudget: '',
    lifetimeBudget: '',
  }
}

function formFromCampaign(campaign: Campaign): CampaignForm {
  return {
    campaignName: campaign.campaign_name,
    objective: campaign.objective,
    headline: campaign.headline,
    description: campaign.description,
    destination: campaign.listing_id ?? campaign.destination_url ?? '',
    mediaStoragePath: campaign.ad_media_storage_path ?? '',
    mediaType: campaign.media_type ?? '',
    clearExistingMedia: false,
    startAt: dateTimeLocalValue(campaign.start_at),
    endAt: dateTimeLocalValue(campaign.end_at),
    dailyBudget: (campaign.daily_budget_cents / 100).toFixed(2),
    lifetimeBudget: (campaign.lifetime_budget_cents / 100).toFixed(2),
  }
}

function eurosToCents(value: string): number | null {
  const trimmed = value.trim()
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) return null
  const [whole, decimal = ''] = trimmed.split('.')
  const cents = Number(whole) * 100 + Number(decimal.padEnd(2, '0'))
  return Number.isSafeInteger(cents) && cents > 0 && cents <= 2_000_000_000 ? cents : null
}

function euro(cents: number | null | undefined): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—'
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(cents / 100)
}

function count(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Intl.NumberFormat('en-IE', { notation: value >= 10_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(value)
    : '—'
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    pending_approval: 'In review',
    active: 'Active',
    paused: 'Paused',
    completed: 'Completed',
    rejected: 'Rejected',
    draft: 'Draft',
  }
  return labels[status] ?? status.replaceAll('_', ' ')
}

function statusHint(campaign: Campaign): string {
  if (campaign.status === 'pending_approval') return 'Waiting for FreeTrust review.'
  if (campaign.status === 'rejected') return campaign.rejection_reason || 'This campaign was not approved.'
  if (campaign.status === 'paused') {
    const reasons: Record<string, string> = {
      owner_paused: 'Paused by you.',
      admin_moderation: 'Paused by FreeTrust review.',
      awaiting_funds: 'Waiting for prepaid funds.',
      funds_exhausted: 'Prepaid balance has run out.',
      daily_budget_exhausted: 'Daily budget reached; delivery may resume on a later day.',
      scheduled: 'Campaign is waiting for its start date.',
    }
    return campaign.pause_reason ? reasons[campaign.pause_reason] ?? 'Campaign delivery is paused.' : 'Campaign delivery is paused.'
  }
  if (campaign.status === 'active' && !campaign.approved_at) return 'Waiting for FreeTrust review.'
  return ''
}

function budgetPercent(campaign: Campaign): number {
  if (campaign.lifetime_budget_cents <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((campaign.spent_cents / campaign.lifetime_budget_cents) * 100)))
}

async function responsePayload(response: Response): Promise<Record<string, unknown>> {
  return response.json().catch(() => ({})) as Promise<Record<string, unknown>>
}

export default function AdsManagerClient({
  ownerId,
  isAdminFreeAdvertiser = false,
}: {
  ownerId: string
  isAdminFreeAdvertiser?: boolean
}) {
  const [campaigns, setCampaigns] = useState<Campaign[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [form, setForm] = useState<CampaignForm | null>(null)
  const [editingCampaign, setEditingCampaign] = useState<Campaign | null>(null)
  const [saving, setSaving] = useState(false)
  const [busyCampaignId, setBusyCampaignId] = useState('')
  const [fundingCampaign, setFundingCampaign] = useState<Campaign | null>(null)
  const [fundingAmount, setFundingAmount] = useState('')
  const [fundingBusy, setFundingBusy] = useState(false)
  const [mediaBusy, setMediaBusy] = useState(false)
  const mediaUploaderRef = useRef<CampaignMediaUploaderHandle | null>(null)

  const summary = useMemo(() => summarizeAdCampaigns(campaigns), [campaigns])
  const metricsAvailable = campaigns.every(campaign => Boolean(campaign.metrics))

  const loadCampaigns = useCallback(async (showLoading = false) => {
    if (showLoading) setLoading(true)
    setLoadError('')
    try {
      const query = new URLSearchParams({ ownerType: 'personal', ownerId, limit: '100' })
      const response = await fetch(`/api/ads/campaigns?${query.toString()}`, { cache: 'no-store' })
      const payload = await responsePayload(response)
      if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : 'Campaigns are temporarily unavailable.')
      setCampaigns(Array.isArray(payload.campaigns) ? payload.campaigns as Campaign[] : [])
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Campaigns are temporarily unavailable.')
    } finally {
      if (showLoading) setLoading(false)
    }
  }, [ownerId])

  useEffect(() => {
    void loadCampaigns(true)
  }, [loadCampaigns])

  const closeForm = () => {
    mediaUploaderRef.current?.discardStagedUploads()
    setForm(null)
    setEditingCampaign(null)
    setActionError('')
  }

  const openCreateForm = () => {
    setActionError('')
    setNotice('')
    setEditingCampaign(null)
    setForm(defaultForm())
    window.setTimeout(() => document.getElementById('ads-campaign-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0)
  }

  const openEditForm = (campaign: Campaign) => {
    setActionError('')
    setNotice('')
    setEditingCampaign(campaign)
    setForm(formFromCampaign(campaign))
    window.setTimeout(() => document.getElementById('ads-campaign-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0)
  }

  const updateForm = (key: keyof CampaignForm, value: string) => {
    setForm(current => current ? { ...current, [key]: value } : current)
  }

  const saveCampaign = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!form || saving || mediaBusy) return
    setActionError('')
    setNotice('')

    const dailyBudgetCents = isAdminFreeAdvertiser ? 0 : eurosToCents(form.dailyBudget)
    const lifetimeBudgetCents = isAdminFreeAdvertiser ? 0 : eurosToCents(form.lifetimeBudget)
    const startAt = localDateTimeToIso(form.startAt)
    const endAt = localDateTimeToIso(form.endAt)
    const destination = form.destination.trim()
    const listingId = UUID_PATTERN.test(destination) ? destination : null
    const destinationUrl = destination && !listingId ? destination : null
    const mediaStoragePath = form.mediaStoragePath.trim() || null

    if (!isAdminFreeAdvertiser && (!dailyBudgetCents || !lifetimeBudgetCents)) {
      setActionError('Enter daily and lifetime budgets as positive EUR amounts with up to two decimal places.')
      return
    }
    if (!isAdminFreeAdvertiser && lifetimeBudgetCents! < dailyBudgetCents!) {
      setActionError('The lifetime budget must be at least as high as the daily budget.')
      return
    }
    if (!startAt || !endAt || Date.parse(endAt) <= Date.parse(startAt)) {
      setActionError('Choose valid start and end times; the end must be after the start.')
      return
    }
    if (!destination) {
      setActionError('Add an HTTPS URL, a FreeTrust path, or the UUID of an active listing you own.')
      return
    }
    if (mediaStoragePath && !form.mediaType) {
      setActionError('Choose an image or video file for the campaign media.')
      return
    }

    const body = {
      ownerType: 'personal',
      ownerId: editingCampaign?.owner_id ?? ownerId,
      campaignName: form.campaignName.trim(),
      objective: form.objective,
      headline: form.headline.trim(),
      description: form.description.trim(),
      ...(editingCampaign && form.clearExistingMedia ? { mediaUrl: null } : {}),
      mediaStoragePath,
      mediaType: mediaStoragePath ? form.mediaType : form.clearExistingMedia ? null : form.mediaType || null,
      destinationUrl,
      listingId,
      targeting: {},
      startAt,
      endAt,
      dailyBudgetCents,
      lifetimeBudgetCents,
    }

    setSaving(true)
    try {
      const response = await fetch(editingCampaign ? `/api/ads/campaigns/${encodeURIComponent(editingCampaign.id)}` : '/api/ads/campaigns', {
        method: editingCampaign ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await responsePayload(response)
      if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : 'Campaign could not be saved.')

      const previousStatus = editingCampaign?.status
      mediaUploaderRef.current?.markCommitted()
      setNotice(editingCampaign
        ? previousStatus === 'draft'
          ? 'Draft changes saved.'
          : 'Changes saved. FreeTrust will review the campaign again before delivery resumes.'
        : 'Campaign submitted. It will run only after FreeTrust approves it and it has prepaid funds.')
      closeForm()
      await loadCampaigns()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Campaign could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  const pauseCampaign = async (campaign: Campaign) => {
    if (campaign.status !== 'active' || busyCampaignId) return
    if (!window.confirm(`Pause “${campaign.campaign_name}”? Delivery will stop until FreeTrust or your campaign settings allow it to run again.`)) return
    setActionError('')
    setNotice('')
    setBusyCampaignId(campaign.id)
    try {
      const response = await fetch(`/api/ads/campaigns/${encodeURIComponent(campaign.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pause' }),
      })
      const payload = await responsePayload(response)
      if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : 'Campaign could not be paused.')
      setNotice('Campaign paused.')
      await loadCampaigns()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Campaign could not be paused.')
    } finally {
      setBusyCampaignId('')
    }
  }

  const submitDraft = async (campaign: Campaign) => {
    if (campaign.status !== 'draft' || busyCampaignId) return
    setActionError('')
    setNotice('')
    setBusyCampaignId(campaign.id)
    try {
      const response = await fetch(`/api/ads/campaigns/${encodeURIComponent(campaign.id)}/submit`, { method: 'POST' })
      const payload = await responsePayload(response)
      if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : 'Campaign could not be submitted.')
      setNotice('Campaign submitted for FreeTrust review.')
      await loadCampaigns()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Campaign could not be submitted.')
    } finally {
      setBusyCampaignId('')
    }
  }

  const startFunding = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!fundingCampaign || fundingBusy) return
    const amountCents = eurosToCents(fundingAmount)
    if (!amountCents || amountCents < 100) {
      setActionError('Funding must be at least €1.00. Use up to two decimal places.')
      return
    }

    setFundingBusy(true)
    setActionError('')
    try {
      // This request is made only from the member's explicit funding submit.
      const response = await fetch(`/api/ads/campaigns/${encodeURIComponent(fundingCampaign.id)}/funding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountCents }),
      })
      const payload = await responsePayload(response)
      if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : 'Secure funding Checkout is unavailable.')
      if (typeof payload.url !== 'string' || !payload.url.startsWith('https://')) {
        throw new Error('A secure Checkout link was not returned.')
      }
      window.location.assign(payload.url)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Secure funding Checkout is unavailable.')
      setFundingBusy(false)
    }
  }

  const openFunding = (campaign: Campaign) => {
    setActionError('')
    setNotice('')
    setFundingCampaign(campaign)
    setFundingAmount('')
  }

  const closeFunding = () => {
    if (fundingBusy) return
    setFundingCampaign(null)
    setFundingAmount('')
  }

  return (
    <main className={styles.page}>
      <div className={styles.wrap}>
        <header className={styles.pageHeader}>
          <div>
            <div className={styles.kicker}><span className={styles.kickerDot} /> Member workspace</div>
            <h1>My Ads</h1>
            <p>Manage your campaigns and see their real delivery results.</p>
          </div>
          <button className={styles.primaryButton} type="button" onClick={openCreateForm}>
            <span aria-hidden="true">＋</span> Create campaign
          </button>
        </header>

        <div className={styles.notice} role="note">
          <span className={styles.noticeIcon} aria-hidden="true">i</span>
          <span>{isAdminFreeAdvertiser
            ? 'Your personal ads are free to place. They still go through FreeTrust review and keep the same live performance metrics.'
            : 'Every campaign is reviewed before it runs. FreeTrust sets the click price.'}</span>
          <span className={styles.previewLabel}>Live campaign data</span>
        </div>

        {loadError ? <div className={styles.alert} role="alert">{loadError}</div> : null}
        {actionError ? <div className={styles.alert} role="alert">{actionError}</div> : null}
        {notice ? <div className={styles.success} role="status">{notice}</div> : null}

        <section className={styles.statsGrid} aria-label="Campaign summary">
          <article className={styles.statCard}>
            <span className={`${styles.statIcon} ${styles.blueIcon}`} aria-hidden="true">◉</span>
            <div><span className={styles.statLabel}>Campaigns</span><strong>{loading ? '—' : count(summary.campaignCount)}</strong></div>
          </article>
          <article className={styles.statCard}>
            <span className={`${styles.statIcon} ${styles.tealIcon}`} aria-hidden="true">€</span>
            <div><span className={styles.statLabel}>Prepaid balance</span><strong>{loading ? '—' : euro(summary.balanceCents)}</strong></div>
          </article>
          <article className={styles.statCard}>
            <span className={`${styles.statIcon} ${styles.blueIcon}`} aria-hidden="true">◉</span>
            <div><span className={styles.statLabel}>Impressions</span><strong>{loading || !metricsAvailable ? '—' : count(summary.impressions)}</strong></div>
          </article>
          <article className={styles.statCard}>
            <span className={`${styles.statIcon} ${styles.tealIcon}`} aria-hidden="true">↗</span>
            <div><span className={styles.statLabel}>Clicks</span><strong>{loading || !metricsAvailable ? '—' : count(summary.clicks)}</strong></div>
          </article>
        </section>

        {form ? (
          <section className={styles.formPanel} id="ads-campaign-form" aria-labelledby="campaign-form-heading">
            <div className={styles.formHeader}>
              <div>
                <span className={styles.sectionEyebrow}>{editingCampaign ? 'Campaign settings' : 'New campaign'}</span>
                <h2 id="campaign-form-heading">{editingCampaign ? 'Manage campaign' : 'Create a campaign'}</h2>
              </div>
              <button className={styles.closeButton} type="button" onClick={closeForm} aria-label="Close campaign form" disabled={saving || mediaBusy}>×</button>
            </div>
            {editingCampaign && ['active', 'paused'].includes(editingCampaign.status) ? (
              <div className={styles.warning} role="note">
                Saving changes sends this campaign back to FreeTrust review. Its approval and click price are cleared until it is reviewed again.
              </div>
            ) : (
              <p className={styles.formIntro}>{isAdminFreeAdvertiser
                ? 'Your personal campaign is free to advertise. It will be submitted for review with no click charge or prepaid funding; performance remains visible in this dashboard.'
                : 'New campaigns are submitted directly for review. You can’t set the click price or approve your own campaign.'}</p>
            )}

            <form className={styles.form} onSubmit={saveCampaign}>
              <div className={styles.formGrid}>
                <label className={styles.field}>
                  <span>Campaign name</span>
                  <input value={form.campaignName} onChange={event => updateForm('campaignName', event.target.value)} required maxLength={120} placeholder="e.g. Local spring launch" />
                </label>
                <label className={styles.field}>
                  <span>Objective</span>
                  <select value={form.objective} onChange={event => updateForm('objective', event.target.value)} required>
                    {OBJECTIVES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                </label>
                <label className={styles.fieldWide}>
                  <span>Headline</span>
                  <input value={form.headline} onChange={event => updateForm('headline', event.target.value)} required maxLength={120} placeholder="A clear, useful message for the community" />
                </label>
                <label className={styles.fieldWide}>
                  <span>Description</span>
                  <textarea value={form.description} onChange={event => updateForm('description', event.target.value)} required maxLength={700} rows={3} placeholder="Tell people what you are promoting and why it matters." />
                  <small>{form.description.length}/700 characters</small>
                </label>
                <label className={styles.fieldWide}>
                  <span>Add link</span>
                  <input value={form.destination} onChange={event => updateForm('destination', event.target.value)} required maxLength={2048} placeholder="https://example.com, /services, or an active listing UUID" />
                  <small>This is where people go when they tap your ad. Placement is automatic in the Newsfeed. Use an HTTPS URL, a FreeTrust path, or an active listing you own.</small>
                </label>
                <div className={styles.fieldWide}>
                  <CampaignMediaUploader
                    key={editingCampaign?.id ?? 'new-campaign'}
                    ref={mediaUploaderRef}
                    storagePath={form.mediaStoragePath || null}
                    mediaType={form.mediaType}
                    previewUrl={editingCampaign?.ad_media_preview_url ?? null}
                    legacyMediaUrl={editingCampaign?.media_url ?? null}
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
                {!isAdminFreeAdvertiser ? (
                  <>
                    <label className={styles.field}>
                      <span>Daily budget · EUR</span>
                      <input type="number" inputMode="decimal" min="0.01" step="0.01" value={form.dailyBudget} onChange={event => updateForm('dailyBudget', event.target.value)} required placeholder="10.00" />
                    </label>
                    <label className={styles.field}>
                      <span>Lifetime budget · EUR</span>
                      <input type="number" inputMode="decimal" min="0.01" step="0.01" value={form.lifetimeBudget} onChange={event => updateForm('lifetimeBudget', event.target.value)} required placeholder="50.00" />
                    </label>
                  </>
                ) : null}
                <label className={styles.field}>
                  <span>Start date and time</span>
                  <input type="datetime-local" value={form.startAt} onChange={event => updateForm('startAt', event.target.value)} required />
                </label>
                <label className={styles.field}>
                  <span>End date and time</span>
                  <input type="datetime-local" value={form.endAt} onChange={event => updateForm('endAt', event.target.value)} required />
                </label>
              </div>
              <div className={styles.formFooter}>
                <span>{isAdminFreeAdvertiser ? 'No ad budget or prepaid balance is charged to your admin account.' : 'Times are saved in UTC and shown in your local time.'}</span>
                <div className={styles.formActions}>
                  <button type="button" className={styles.secondaryButton} onClick={closeForm} disabled={saving || mediaBusy}>Cancel</button>
                  <button type="submit" className={styles.primaryButton} disabled={saving || mediaBusy}>{mediaBusy ? 'Uploading media…' : saving ? 'Saving…' : editingCampaign ? 'Save changes' : 'Submit for review'}</button>
                </div>
              </div>
            </form>
          </section>
        ) : null}

        {fundingCampaign ? (
          <section className={styles.fundingPanel} aria-labelledby="funding-heading">
            <div className={styles.formHeader}>
              <div>
                <span className={styles.sectionEyebrow}>Prepaid campaign balance</span>
                <h2 id="funding-heading">Add funds to {fundingCampaign.campaign_name}</h2>
              </div>
              <button className={styles.closeButton} type="button" onClick={closeFunding} aria-label="Close funding form" disabled={fundingBusy}>×</button>
            </div>
            <p className={styles.formIntro}>Choose an amount of at least €1.00. You’ll review and confirm the payment in secure Stripe Checkout.</p>
            <form className={styles.fundingForm} onSubmit={startFunding}>
              <label className={styles.field}>
                <span>Amount · EUR</span>
                <input type="number" inputMode="decimal" min="1.00" step="0.01" value={fundingAmount} onChange={event => setFundingAmount(event.target.value)} required placeholder="25.00" />
              </label>
              <div className={styles.formActions}>
                <button type="button" className={styles.secondaryButton} onClick={closeFunding} disabled={fundingBusy}>Cancel</button>
                <button type="submit" className={styles.primaryButton} disabled={fundingBusy}>{fundingBusy ? 'Opening Checkout…' : 'Continue to Checkout'}</button>
              </div>
            </form>
          </section>
        ) : null}

        <section className={styles.campaignSection} aria-labelledby="campaigns-heading">
          <div className={styles.sectionHeader}>
            <div>
              <span className={styles.sectionEyebrow}>Personal ad account</span>
              <h2 id="campaigns-heading">Your campaigns</h2>
            </div>
            <button className={styles.refreshButton} type="button" onClick={() => void loadCampaigns(true)} disabled={loading}>↻ Refresh</button>
          </div>

          {loading ? (
            <div className={styles.emptyState} role="status"><span className={styles.spinner} /> Loading your campaign data…</div>
          ) : campaigns.length === 0 ? (
            <div className={styles.emptyState}>
              <span className={styles.emptyIcon} aria-hidden="true">◉</span>
              <h3>No campaigns yet</h3>
              <p>Create a campaign to promote an eligible FreeTrust listing or a secure HTTPS destination.</p>
              <button className={styles.primaryButton} type="button" onClick={openCreateForm}>Create your first campaign</button>
            </div>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr><th>Campaign</th><th>Status</th><th>Budget</th><th>Results</th><th>Prepaid</th><th>Actions</th></tr>
                </thead>
                <tbody>
                  {campaigns.map(campaign => {
                    const canEdit = ['draft', 'pending_approval', 'active', 'paused'].includes(campaign.status)
                    const canFund = campaign.billing_mode === 'prepaid'
                      && Boolean(campaign.approved_at)
                      && !['draft', 'pending_approval', 'completed', 'rejected'].includes(campaign.status)
                    const progress = budgetPercent(campaign)
                    return (
                      <tr key={campaign.id}>
                        <td data-label="Campaign">
                          <div className={styles.campaignIdentity}>
                            <div className={styles.thumb}>
                              {(campaign.ad_media_preview_url || campaign.media_url) && campaign.media_type === 'image'
                                ? (
                                  // Private campaign media is served from a short-lived signed URL.
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img src={campaign.ad_media_preview_url || campaign.media_url || ''} alt="" loading="lazy" />
                                )
                                : <span aria-hidden="true">{campaign.media_type === 'video' ? '▶' : '◉'}</span>}
                            </div>
                            <div className={styles.campaignCopy}>
                              <strong>{campaign.campaign_name}</strong>
                              <span>{campaign.headline}</span>
                            </div>
                          </div>
                        </td>
                        <td data-label="Status">
                          <span className={`${styles.status} ${styles[`status_${campaign.status}`] ?? ''}`}><span />{statusLabel(campaign.status)}</span>
                          {statusHint(campaign) ? <small className={styles.statusHint}>{statusHint(campaign)}</small> : null}
                        </td>
                        <td data-label="Budget">
                          {campaign.billing_mode === 'admin_free'
                            ? <><strong>Free to place</strong><small className={styles.statusHint}>€0 advertiser charge</small></>
                            : <><strong>{euro(campaign.spent_cents)} <span className={styles.muted}>of {euro(campaign.lifetime_budget_cents)}</span></strong><div className={styles.progressTrack} role="progressbar" aria-label={`${campaign.campaign_name} lifetime budget used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><span style={{ width: `${progress}%` }} /></div><small className={styles.statusHint}>Daily limit {euro(campaign.daily_budget_cents)}</small></>}
                        </td>
                        <td data-label="Results">
                          {campaign.metrics ? <><strong>{count(campaign.metrics.impressions)}</strong><span className={styles.resultUnit}> impressions</span><small className={styles.statusHint}>{count(campaign.metrics.clicks)} clicks</small></> : <span className={styles.muted}>Unavailable</span>}
                        </td>
                        <td data-label="Prepaid">{campaign.billing_mode === 'admin_free'
                          ? <><strong>Not required</strong><small className={styles.statusHint}>Free admin campaign</small></>
                          : <><strong>{euro(campaign.funded_balance_cents)}</strong><small className={styles.statusHint}>remaining</small></>}</td>
                        <td data-label="Actions">
                          <div className={styles.rowActions}>
                            {canEdit ? <button type="button" className={styles.rowButton} onClick={() => openEditForm(campaign)}>Manage</button> : null}
                            {campaign.status === 'active' ? <button type="button" className={styles.rowButton} onClick={() => void pauseCampaign(campaign)} disabled={busyCampaignId === campaign.id}>{busyCampaignId === campaign.id ? 'Pausing…' : 'Pause'}</button> : null}
                            {campaign.status === 'draft' ? <button type="button" className={styles.rowButton} onClick={() => void submitDraft(campaign)} disabled={busyCampaignId === campaign.id}>{busyCampaignId === campaign.id ? 'Submitting…' : 'Submit'}</button> : null}
                            {canFund ? <button type="button" className={`${styles.rowButton} ${styles.fundButton}`} onClick={() => openFunding(campaign)}>Add funds</button> : null}
                            {campaign.status === 'rejected' ? <button type="button" className={styles.rowButton} onClick={openCreateForm}>Create revised</button> : null}
                            {!canEdit && !canFund && campaign.status !== 'rejected' ? <span className={styles.muted}>—</span> : null}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          {!metricsAvailable && !loading && campaigns.length > 0 ? <p className={styles.metricsNote}>Some performance totals are unavailable; no estimates are shown.</p> : null}
        </section>

        <p className={styles.footerNote}>{isAdminFreeAdvertiser
          ? 'All campaigns still require FreeTrust approval and a valid schedule. Your personal admin-exempt campaigns show real performance metrics and never deduct advertiser spend or require prepaid funding.'
          : 'Campaign delivery requires FreeTrust approval, an admin-set click price, a valid schedule, and prepaid balance. Editing an approved campaign returns it to review.'}</p>
      </div>
    </main>
  )
}
