export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { isFreeTrustAdminEmail } from '@/lib/admin/emails'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canManageCampaignOwner, type CampaignOwnerType } from '@/lib/ads/access'
import { campaignDraftToInsert, validateAdCampaignCreateBody } from '@/lib/ads/api-contracts'
import {
  adminFreePlacementInsertValues,
  canListAdminFreePersonalCampaigns,
} from '@/lib/ads/admin-placements'
import { privateJson, readJsonObject } from '@/lib/ads/http'
import { isUuid } from '@/lib/ads/policy'
import { verifyAdListingOwnership } from '@/lib/ads/ownership'
import { assertAdFundingEnvironment, getConfiguredStripeLivemode } from '@/lib/ads/stripe-mode'
import { aggregateAdCampaignDailyMetrics, type AdCampaignDailyMetricRow } from '@/lib/ads/dashboard'
import type { AdCampaignRow } from '@/lib/ads/campaigns'
import {
  createAdCampaignMediaPreviewUrl,
  createAdCampaignMediaPreviewUrlOrNull,
  validateAdCampaignMediaUpload,
} from '@/lib/ads/media-server'

type CampaignListRow = Omit<AdCampaignRow, 'approved_by'>

const CAMPAIGN_FIELDS = [
  'id, created_by, owner_type, owner_id, livemode, campaign_name, objective, cta_action, headline, description',
  'billing_mode',
  'media_url, ad_media_storage_path, media_type, destination_url, listing_id, targeting, start_at, end_at',
  'daily_budget_cents, lifetime_budget_cents, cost_per_click_cents, funded_balance_cents',
  'total_funded_cents, spent_cents, status, pause_reason, approved_at, rejection_reason, created_at, updated_at',
].join(', ')

function isOwnerType(value: unknown): value is CampaignOwnerType {
  return value === 'personal' || value === 'business' || value === 'organisation'
}

async function authenticate() {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  return error || !user ? null : user
}

function listingFailure(reason: string) {
  if (reason === 'lookup_failed') {
    return privateJson({ error: 'Listing ownership is temporarily unavailable' }, 503)
  }
  if (reason === 'not_owned') return privateJson({ error: 'You cannot advertise a listing owned by another account' }, 403)
  if (reason === 'unsupported_type') return privateJson({ error: 'This listing type cannot be advertised' }, 400)
  return privateJson({ error: 'The advertised listing is not available' }, 400)
}

export async function GET(request: NextRequest) {
  try {
    const user = await authenticate()
    if (!user) return privateJson({ error: 'Unauthorized' }, 401)

    const requestedType = request.nextUrl.searchParams.get('ownerType')
    const requestedId = request.nextUrl.searchParams.get('ownerId')
    const ownerType = requestedType == null && requestedId == null ? 'personal' : requestedType
    const ownerId = requestedType == null && requestedId == null ? user.id : requestedId
    if (!isOwnerType(ownerType) || !isUuid(ownerId)) {
      return privateJson({ error: 'A valid ownerType and ownerId are required together' }, 400)
    }

    const admin = createAdminClient()
    if (!await canManageCampaignOwner(admin, user.id, ownerType, ownerId)) {
      return privateJson({ error: 'You are not authorised to manage this campaign account' }, 403)
    }

    const requestedLimit = Number(request.nextUrl.searchParams.get('limit') ?? 50)
    const limit = Number.isInteger(requestedLimit) && requestedLimit >= 1 && requestedLimit <= 100
      ? requestedLimit
      : 50
    const includeAdminFree = canListAdminFreePersonalCampaigns(user.email, user.id, ownerType, ownerId)
    let query = admin
      .from('ad_campaigns')
      .select(CAMPAIGN_FIELDS)
      .eq('owner_type', ownerType)
      .eq('owner_id', ownerId)
    query = includeAdminFree
      ? query.in('billing_mode', ['prepaid', 'admin_free'])
      : query.eq('billing_mode', 'prepaid')
    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(limit)

    if (error) {
      console.error('[GET /api/ads/campaigns] lookup failed:', error.message)
      return privateJson({ error: 'Campaigns are temporarily unavailable' }, 503)
    }
    // The generated Supabase Database type has not yet been refreshed for the
    // local advertising migration. Cast only at this query boundary after the
    // database error check; the client response uses the selected row fields.
    const campaigns = (data ?? []) as unknown as CampaignListRow[]
    const campaignIds = campaigns
      .map(campaign => campaign.id)
      .filter((id): id is string => isUuid(id))
    const metricsByCampaign: Record<string, ReturnType<typeof aggregateAdCampaignDailyMetrics>[string]> = Object.create(null)

    if (campaignIds.length > 0) {
      const metricRows: AdCampaignDailyMetricRow[] = []
      // PostgREST applies a maximum page size. Read all daily rows for this
      // already-authorized campaign set so long-running campaigns do not have
      // their lifetime totals silently truncated.
      for (let offset = 0; ; offset += 1000) {
        const { data: rows, error: metricsError } = await admin
          .from('ad_campaign_daily_metrics')
          .select('campaign_id, impressions_count, clicks_count, spend_cents')
          .in('campaign_id', campaignIds)
          .range(offset, offset + 999)

        if (metricsError) {
          console.error('[GET /api/ads/campaigns] performance lookup failed:', metricsError.message)
          return privateJson({ error: 'Campaign performance is temporarily unavailable' }, 503)
        }

        metricRows.push(...((rows ?? []) as unknown as AdCampaignDailyMetricRow[]))
        if (!rows || rows.length < 1000) break
      }
      Object.assign(metricsByCampaign, aggregateAdCampaignDailyMetrics(campaignIds, metricRows))
    }

    const campaignResponses = await Promise.all(campaigns.map(async campaign => ({
      ...campaign,
      ad_media_preview_url: await createAdCampaignMediaPreviewUrlOrNull(
        admin,
        campaign.ad_media_storage_path ?? null,
        campaign.created_by,
      ),
      metrics: metricsByCampaign[campaign.id] ?? { impressions: 0, clicks: 0, spendCents: 0 },
    })))
    return privateJson({ campaigns: campaignResponses })
  } catch (error) {
    console.error('[GET /api/ads/campaigns] unexpected:', error)
    return privateJson({ error: 'Campaigns are temporarily unavailable' }, 503)
  }
}

export async function POST(request: NextRequest) {
  try {
    const user = await authenticate()
    if (!user) return privateJson({ error: 'Unauthorized' }, 401)

    const parsed = await readJsonObject(request)
    if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status)
    const requestedMediaUrl = parsed.value.mediaUrl ?? parsed.value.media_url
    if (typeof requestedMediaUrl === 'string' && requestedMediaUrl.trim()) {
      return privateJson({ error: 'Upload campaign creative files directly; hosted creative URLs are no longer accepted for new campaigns' }, 400)
    }
    const requestedOwnerType = parsed.value.ownerType ?? parsed.value.owner_type
    const adminFreePersonalCampaign = isFreeTrustAdminEmail(user.email) && requestedOwnerType === 'personal'
    const input = adminFreePersonalCampaign
      ? {
          ...parsed.value,
          ownerType: 'personal',
          ownerId: user.id,
          dailyBudgetCents: 0,
          lifetimeBudgetCents: 0,
        }
      : parsed.value
    const validation = validateAdCampaignCreateBody(input, { allowZeroBudget: adminFreePersonalCampaign })
    if (!validation.ok) return privateJson({ error: validation.error }, 400)
    const draft = validation.value

    if (draft.endAt && Date.parse(draft.endAt) <= Date.now()) {
      return privateJson({ error: 'Campaign end time must be in the future' }, 400)
    }

    const admin = createAdminClient()
    if (!await canManageCampaignOwner(admin, user.id, draft.ownerType, draft.ownerId)) {
      return privateJson({ error: 'You are not authorised to create campaigns for this account' }, 403)
    }

    const mediaValidation = await validateAdCampaignMediaUpload(admin, draft.mediaStoragePath, user.id, draft.mediaType)
    if (!mediaValidation.ok) {
      if (mediaValidation.kind === 'lookup_failed') {
        console.error('[POST /api/ads/campaigns] media verification failed:', mediaValidation.message)
        return privateJson({ error: 'Campaign media could not be verified; please retry' }, 503)
      }
      return privateJson({ error: mediaValidation.message }, 400)
    }

    if (draft.listingId) {
      const listing = await verifyAdListingOwnership(admin, draft.listingId, draft.ownerType, draft.ownerId)
      if (!listing.ok) return listingFailure(listing.reason)
    }

    let insertValues: Record<string, unknown>
    if (adminFreePersonalCampaign) {
      // The verified admin account's personal campaigns are zero-charge. The
      // client cannot select billing_mode or supply budgets for this exception.
      insertValues = adminFreePlacementInsertValues(draft, user.id)
    } else {
      let livemode: boolean
      try {
        livemode = getConfiguredStripeLivemode()
        assertAdFundingEnvironment(livemode)
      } catch {
        return privateJson({ error: 'Campaign creation is temporarily unavailable until Stripe mode is configured safely' }, 503)
      }
      insertValues = campaignDraftToInsert(draft, user.id, livemode)
    }

    // Sign before inserting: a Storage signing failure must not turn a
    // successfully committed campaign into a misleading retryable 503.
    const mediaPreviewUrl = await createAdCampaignMediaPreviewUrl(
      admin,
      draft.mediaStoragePath,
      user.id,
    )

    const { data, error } = await admin
      .from('ad_campaigns')
      .insert(insertValues)
      .select(CAMPAIGN_FIELDS)
      .single()

    if (error || !data) {
      console.error('[POST /api/ads/campaigns] insert failed:', error?.message ?? 'no row returned')
      return privateJson({ error: 'Campaign could not be created' }, 503)
    }
    const campaign = data as unknown as CampaignListRow
    return privateJson({
      campaign: {
        ...campaign,
        ad_media_preview_url: mediaPreviewUrl,
      },
    }, 201)
  } catch (error) {
    console.error('[POST /api/ads/campaigns] unexpected:', error)
    return privateJson({ error: 'Campaign could not be created' }, 503)
  }
}
