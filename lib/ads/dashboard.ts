export type AdCampaignDailyMetricRow = {
  campaign_id: string
  impressions_count: number | string | null
  clicks_count: number | string | null
  spend_cents: number | string | null
}

export type AdCampaignPerformance = {
  impressions: number
  clicks: number
  spendCents: number
}

export type AdCampaignStatusDisplay = {
  label: string
  hint: string
}

/** Render approved future-start campaigns as scheduled, not manually paused. */
export function getAdCampaignStatusDisplay(campaign: {
  status: string
  pause_reason: string | null
  start_at: string
  approved_at?: string | null
  rejection_reason?: string | null
}): AdCampaignStatusDisplay {
  if (campaign.status === 'paused' && campaign.pause_reason === 'scheduled') {
    const start = new Date(campaign.start_at)
    const startLabel = Number.isNaN(start.getTime())
      ? null
      : new Intl.DateTimeFormat('en-IE', {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: 'Europe/Dublin',
        }).format(start)
    return {
      label: 'Scheduled',
      hint: startLabel ? `Starts ${startLabel} (Dublin time).` : 'Waiting for its scheduled start time.',
    }
  }

  const labels: Record<string, string> = {
    pending_approval: 'In review',
    active: 'Active',
    paused: 'Paused',
    completed: 'Completed',
    rejected: 'Rejected',
    draft: 'Draft',
  }
  const pauseHints: Record<string, string> = {
    owner_paused: 'Paused by you.',
    admin_moderation: 'Paused by FreeTrust review.',
    awaiting_funds: 'Waiting for prepaid funds.',
    funds_exhausted: 'Prepaid balance has run out.',
    daily_budget_exhausted: 'Daily budget reached; delivery may resume on a later day.',
  }

  let hint = ''
  if (campaign.status === 'pending_approval') hint = 'Waiting for FreeTrust review.'
  else if (campaign.status === 'rejected') hint = campaign.rejection_reason || 'This campaign was not approved.'
  else if (campaign.status === 'paused') hint = campaign.pause_reason ? pauseHints[campaign.pause_reason] ?? 'Campaign delivery is paused.' : 'Campaign delivery is paused.'
  else if (campaign.status === 'active' && !campaign.approved_at) hint = 'Waiting for FreeTrust review.'

  return { label: labels[campaign.status] ?? campaign.status.replaceAll('_', ' '), hint }
}

function safeCount(value: number | string | null | undefined): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * Aggregate daily campaign metrics only for the campaigns the caller has
 * already authorized. The daily table intentionally contains no viewer IDs.
 */
export function aggregateAdCampaignDailyMetrics(
  authorizedCampaignIds: readonly string[],
  rows: readonly AdCampaignDailyMetricRow[],
): Record<string, AdCampaignPerformance> {
  const result: Record<string, AdCampaignPerformance> = Object.create(null)
  const allowed = new Set(authorizedCampaignIds)

  allowed.forEach(campaignId => {
    result[campaignId] = { impressions: 0, clicks: 0, spendCents: 0 }
  })

  for (const row of rows) {
    const totals = result[row.campaign_id]
    if (!totals) continue
    totals.impressions += safeCount(row.impressions_count)
    totals.clicks += safeCount(row.clicks_count)
    totals.spendCents += safeCount(row.spend_cents)
  }

  return result
}

export type AdCampaignSummaryInput = {
  status: string
  funded_balance_cents: number | string | null
  spent_cents: number | string | null
  metrics?: AdCampaignPerformance | null
}

export type AdCampaignSummary = {
  campaignCount: number
  activeCount: number
  balanceCents: number
  spentCents: number
  impressions: number
  clicks: number
}

/** Summarise only campaign rows returned by the owner-authorized list route. */
export function summarizeAdCampaigns(campaigns: readonly AdCampaignSummaryInput[]): AdCampaignSummary {
  return campaigns.reduce<AdCampaignSummary>((summary, campaign) => {
    summary.campaignCount += 1
    if (campaign.status === 'active') summary.activeCount += 1
    summary.balanceCents += safeCount(campaign.funded_balance_cents)
    summary.spentCents += safeCount(campaign.spent_cents)
    summary.impressions += safeCount(campaign.metrics?.impressions)
    summary.clicks += safeCount(campaign.metrics?.clicks)
    return summary
  }, {
    campaignCount: 0,
    activeCount: 0,
    balanceCents: 0,
    spentCents: 0,
    impressions: 0,
    clicks: 0,
  })
}
