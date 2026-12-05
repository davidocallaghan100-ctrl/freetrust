import { validateAdCampaignDraft, type AdCampaignDraft } from './policy.ts'
import { isFreeTrustAdminEmail } from '../admin/emails.ts'

const CREATE_FIELDS = new Set([
  'campaignName', 'objective', 'ctaAction', 'headline', 'description', 'mediaStoragePath', 'mediaType',
  'destinationUrl', 'listingId', 'targeting', 'startAt', 'endAt',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string }

export function canListAdminFreePersonalCampaigns(
  email: string | null | undefined,
  userId: string,
  ownerType: string,
  ownerId: string,
): boolean {
  return isFreeTrustAdminEmail(email) && ownerType === 'personal' && ownerId === userId
}

export function canManageAdminFreePersonalCampaign(
  email: string | null | undefined,
  userId: string,
  campaign: { billing_mode: string; owner_type: string; owner_id: string; created_by: string },
): boolean {
  return isFreeTrustAdminEmail(email)
    && campaign.billing_mode === 'admin_free'
    && campaign.owner_type === 'personal'
    && campaign.owner_id === userId
    && campaign.created_by === userId
}

export function validateAdminFreePlacementCreateBody(
  input: unknown,
  adminId: string,
): Result<AdCampaignDraft> {
  if (!isRecord(input) || Object.keys(input).some(key => !CREATE_FIELDS.has(key))) {
    return { ok: false, error: 'Placement includes unsupported or server-managed fields' }
  }
  const result = validateAdCampaignDraft({
    ...input,
    ownerType: 'personal',
    ownerId: adminId,
    dailyBudgetCents: 0,
    lifetimeBudgetCents: 0,
  }, { allowZeroBudget: true })
  if (!result.ok) return { ok: false, error: result.error }
  return result.value.endAt
    ? result
    : { ok: false, error: 'Admin placements require an end date' }
}

export function adminFreePlacementInsertValues(
  draft: AdCampaignDraft,
  adminId: string,
): Record<string, unknown> {
  return {
    created_by: adminId,
    owner_type: 'personal',
    owner_id: adminId,
    livemode: null,
    billing_mode: 'admin_free',
    campaign_name: draft.campaignName,
    objective: draft.objective,
    cta_action: draft.ctaAction,
    headline: draft.headline,
    description: draft.description,
    media_url: draft.mediaUrl,
    ad_media_storage_path: draft.mediaStoragePath,
    media_type: draft.mediaType,
    destination_url: draft.destinationUrl,
    listing_id: draft.listingId,
    targeting: draft.targeting,
    start_at: draft.startAt,
    end_at: draft.endAt,
    daily_budget_cents: 0,
    lifetime_budget_cents: 0,
    cost_per_click_cents: null,
    funded_balance_cents: 0,
    total_funded_cents: 0,
    spent_cents: 0,
    status: 'pending_approval',
  }
}

export type AdminFreePlacementState = {
  billing_mode: string
  status: string
  start_at: string
  end_at: string | null
  approved_at: string | null
  updated_at: string
}

export function buildAdminFreePlacementAction(
  input: unknown,
  campaign: AdminFreePlacementState,
  adminId: string,
  now = new Date(),
): Result<Record<string, unknown>> {
  if (!isRecord(input) || typeof input.action !== 'string') {
    return { ok: false, error: 'Choose an admin placement action' }
  }
  if (campaign.billing_mode !== 'admin_free') {
    return { ok: false, error: 'This is not an admin-free placement' }
  }

  const action = input.action
  const base = { moderated_by: adminId, moderated_at: now.toISOString(), updated_at: now.toISOString() }
  if (action === 'approve') {
    if (Object.keys(input).some(key => key !== 'action') || campaign.status !== 'pending_approval') {
      return { ok: false, error: 'Only a pending admin placement can be approved' }
    }
    const start = Date.parse(campaign.start_at)
    const end = campaign.end_at === null ? null : Date.parse(campaign.end_at)
    if (!Number.isFinite(start) || (end !== null && (!Number.isFinite(end) || end <= now.getTime()))) {
      return { ok: false, error: 'An expired or invalid placement cannot be approved' }
    }
    const scheduled = start > now.getTime()
    return {
      ok: true,
      value: {
        ...base,
        status: scheduled ? 'paused' : 'active',
        pause_reason: scheduled ? 'scheduled' : null,
        approved_by: adminId,
        approved_at: now.toISOString(),
        rejection_reason: null,
      },
    }
  }

  if (action === 'reject') {
    if (Object.keys(input).some(key => !['action', 'reason'].includes(key))) {
      return { ok: false, error: 'Rejection includes unsupported fields' }
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (!['draft', 'pending_approval'].includes(campaign.status) || reason.length < 3 || reason.length > 500) {
      return { ok: false, error: 'A pending placement and a reason between 3 and 500 characters are required' }
    }
    return {
      ok: true,
      value: { ...base, status: 'rejected', pause_reason: null, rejection_reason: reason },
    }
  }

  if (Object.keys(input).some(key => key !== 'action')) {
    return { ok: false, error: 'Placement action includes unsupported fields' }
  }
  if (action === 'pause') {
    if (campaign.status !== 'active') return { ok: false, error: 'Only active placements can be paused' }
    return { ok: true, value: { ...base, status: 'paused', pause_reason: 'admin_moderation' } }
  }
  if (action === 'resume') {
    if (campaign.status !== 'paused' || !campaign.approved_at) {
      return { ok: false, error: 'Only approved paused placements can be resumed' }
    }
    const start = Date.parse(campaign.start_at)
    const end = campaign.end_at === null ? null : Date.parse(campaign.end_at)
    if (!Number.isFinite(start) || start > now.getTime()
      || (end !== null && (!Number.isFinite(end) || end <= now.getTime()))) {
      return { ok: false, error: 'Placement is outside its approved schedule' }
    }
    return { ok: true, value: { ...base, status: 'active', pause_reason: null } }
  }
  return { ok: false, error: 'Unsupported admin placement action' }
}
