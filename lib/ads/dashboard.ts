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
