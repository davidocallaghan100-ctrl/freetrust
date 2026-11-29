import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  adminFreePlacementInsertValues,
  canListAdminFreePersonalCampaigns,
  canManageAdminFreePersonalCampaign,
  buildAdminFreePlacementAction,
  validateAdminFreePlacementCreateBody,
} from '../lib/ads/admin-placements.ts'
import {
  validateAdCampaignUpdateBody,
  validateAdCampaignCreateBody,
} from '../lib/ads/api-contracts.ts'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const readProject = path => readFile(join(projectRoot, path), 'utf8')
const adminId = 'd53572d1-7202-4970-8e2d-8825c0922cf2'
const now = new Date('2026-11-28T15:00:00.000Z')

function validDraft(overrides = {}) {
  return {
    campaignName: 'FreeTrust community launch',
    objective: 'brand_awareness',
    headline: 'Discover the FreeTrust community',
    description: 'Join a community marketplace for people and local businesses.',
    destinationUrl: '/feed',
    mediaStoragePath: null,
    mediaType: null,
    startAt: '2026-11-28T14:00:00.000Z',
    endAt: '2026-12-28T14:00:00.000Z',
    targeting: {},
    ...overrides,
  }
}

test('admin placement validation supplies owner and zero budgets from server context', () => {
  const result = validateAdminFreePlacementCreateBody(validDraft(), adminId)
  assert.equal(result.ok, true)
  assert.equal(result.value.ctaAction, 'learn_more')
  assert.equal(result.value.ownerType, 'personal')
  assert.equal(result.value.ownerId, adminId)
  assert.equal(result.value.dailyBudgetCents, 0)
  assert.equal(result.value.lifetimeBudgetCents, 0)
})

test('admin placement rejects forged billing, owner, budget, status, and approval fields', () => {
  for (const forged of [
    { billingMode: 'admin_free' },
    { ownerId: '00000000-0000-4000-8000-000000000000' },
    { dailyBudgetCents: 999999 },
    { status: 'active' },
    { approvedAt: now.toISOString() },
  ]) {
    assert.equal(validateAdminFreePlacementCreateBody(validDraft(forged), adminId).ok, false)
  }
})

test('David-only personal Ads workspace may use zero budgets without accepting client billing authority', async () => {
  const validZeroBudget = validateAdCampaignCreateBody({
    ...validDraft(),
    ownerType: 'personal',
    ownerId: adminId,
    dailyBudgetCents: 0,
    lifetimeBudgetCents: 0,
  }, { allowZeroBudget: true })
  assert.equal(validZeroBudget.ok, true)
  assert.equal(validateAdCampaignCreateBody({
    ...validDraft(),
    ownerType: 'personal',
    ownerId: adminId,
    dailyBudgetCents: 0,
    lifetimeBudgetCents: 0,
  }).ok, false)

  const row = adminFreePlacementInsertValues(validZeroBudget.value, adminId)
  assert.equal(row.billing_mode, 'admin_free')
  assert.equal(row.created_by, adminId)
  assert.equal(row.owner_type, 'personal')
  assert.equal(row.owner_id, adminId)
  assert.equal(row.livemode, null)
  assert.equal(row.daily_budget_cents, 0)
  assert.equal(row.lifetime_budget_cents, 0)
  assert.equal(row.cost_per_click_cents, null)
  assert.equal(row.funded_balance_cents, 0)
  assert.equal(row.total_funded_cents, 0)
  assert.equal(row.spent_cents, 0)
  assert.equal(row.status, 'pending_approval')
  assert.equal(row.cta_action, 'learn_more')
})

test('admin-free campaign edits preserve zero budgets while prepaid edits retain budget controls', () => {
  const current = {
    id: '2fc84ed9-33a0-4a48-8c29-e703a3cd52d8',
    created_by: adminId,
    owner_type: 'personal',
    owner_id: adminId,
    billing_mode: 'admin_free',
    campaign_name: 'FreeTrust community launch',
    objective: 'brand_awareness',
    cta_action: 'learn_more',
    headline: 'Discover the FreeTrust community',
    description: 'Join a community marketplace for people and local businesses.',
    media_url: null,
    media_type: null,
    destination_url: '/feed',
    listing_id: null,
    targeting: {},
    start_at: '2026-11-28T14:00:00.000Z',
    end_at: '2026-12-28T14:00:00.000Z',
    daily_budget_cents: 0,
    lifetime_budget_cents: 0,
    status: 'draft',
  }
  assert.equal(validateAdCampaignUpdateBody({ headline: 'Updated headline' }, current, { allowZeroBudget: true }).ok, true)
  assert.equal(validateAdCampaignUpdateBody({ dailyBudgetCents: 500 }, current, { allowZeroBudget: true }).ok, false)
  assert.equal(validateAdCampaignUpdateBody({ lifetimeBudgetCents: 500 }, current, { allowZeroBudget: true }).ok, false)
  assert.equal(validateAdCampaignUpdateBody({ dailyBudgetCents: 500, lifetimeBudgetCents: 500 }, {
    ...current,
    billing_mode: 'prepaid',
    daily_budget_cents: 1000,
    lifetime_budget_cents: 2000,
  }).ok, true)
})

test('admin-free member campaign visibility and management require David, his personal owner id, and creator id', () => {
  const campaign = {
    billing_mode: 'admin_free',
    owner_type: 'personal',
    owner_id: adminId,
    created_by: adminId,
  }
  assert.equal(canListAdminFreePersonalCampaigns('davidocallaghan100@gmail.com', adminId, 'personal', adminId), true)
  assert.equal(canListAdminFreePersonalCampaigns('other@example.com', adminId, 'personal', adminId), false)
  assert.equal(canListAdminFreePersonalCampaigns('davidocallaghan100@gmail.com', adminId, 'business', adminId), false)
  assert.equal(canListAdminFreePersonalCampaigns('davidocallaghan100@gmail.com', adminId, 'personal', 'f39219c6-0a52-4d22-86ab-c4b22a7f02ab'), false)
  assert.equal(canManageAdminFreePersonalCampaign('davidocallaghan100@gmail.com', adminId, campaign), true)
  assert.equal(canManageAdminFreePersonalCampaign('davidocallaghsn100@gmail.com', adminId, campaign), false)
  assert.equal(canManageAdminFreePersonalCampaign('davidocallaghan100@gmail.com', 'f39219c6-0a52-4d22-86ab-c4b22a7f02ab', campaign), false)
  assert.equal(canManageAdminFreePersonalCampaign('davidocallaghan100@gmail.com', adminId, { ...campaign, created_by: 'f39219c6-0a52-4d22-86ab-c4b22a7f02ab' }), false)
  assert.equal(canManageAdminFreePersonalCampaign('davidocallaghan100@gmail.com', adminId, { ...campaign, owner_type: 'business' }), false)
  assert.equal(canManageAdminFreePersonalCampaign('davidocallaghan100@gmail.com', adminId, { ...campaign, billing_mode: 'prepaid' }), false)
})

test('Account menu separates Member Admin and keeps David-only Admin conditional', async () => {
  const nav = await readProject('components/Nav.tsx')
  const memberAdminLinkStart = nav.indexOf("{ href: '/member-admin', label: 'Member Admin'")
  const accountLinksStart = nav.indexOf("{ href: '/analytics', label: 'Analytics Dashboard'")
  const adminLinkStart = nav.indexOf("{ href: '/admin', label: 'Admin', icon: '🔒' }")
  assert.notEqual(memberAdminLinkStart, -1)
  assert.notEqual(accountLinksStart, -1)
  assert.notEqual(adminLinkStart, -1)
  assert.ok(memberAdminLinkStart < accountLinksStart)
  assert.ok(adminLinkStart > accountLinksStart)
  assert.ok(nav.includes("{ href: '/member-admin', label: 'Member Admin', icon: '🧰' },"))
  assert.match(nav, /\{ href: '\/member-admin', label: 'Member Admin', icon: '🧰' \},\n            \{ href: '\/analytics', label: 'Analytics Dashboard', icon: '📊' \},\n            \...\(isAdminUser \? \[\{ href: '\/admin', label: 'Admin', icon: '🔒' \}\] : \[\]\)/)
  assert.match(nav, /const isAdminUser = isFreeTrustAdminEmail\(user\?\.email\)/)
  assert.match(nav, /'Analytics Dashboard': tNav\('analytics'\), Admin: 'Admin'/)
})

test('admin placement creation never accepts invalid destination, media, or schedule', () => {
  assert.equal(validateAdminFreePlacementCreateBody(validDraft({ destinationUrl: '//evil.example' }), adminId).ok, false)
  assert.equal(validateAdminFreePlacementCreateBody(validDraft({ mediaUrl: 'http://example.com/a.jpg', mediaType: 'image' }), adminId).ok, false)
  assert.equal(validateAdminFreePlacementCreateBody(validDraft({ endAt: '2026-11-28T13:00:00.000Z' }), adminId).ok, false)
})

test('persisted admin placement is isolated from Stripe and prepaid billing', () => {
  const valid = validateAdminFreePlacementCreateBody(validDraft(), adminId)
  assert.equal(valid.ok, true)
  const row = adminFreePlacementInsertValues(valid.value, adminId)
  assert.equal(row.billing_mode, 'admin_free')
  assert.equal(row.created_by, adminId)
  assert.equal(row.owner_id, adminId)
  assert.equal(row.owner_type, 'personal')
  assert.equal(row.livemode, null)
  assert.equal(row.daily_budget_cents, 0)
  assert.equal(row.lifetime_budget_cents, 0)
  assert.equal(row.cost_per_click_cents, null)
  assert.equal(row.funded_balance_cents, 0)
  assert.equal(row.total_funded_cents, 0)
  assert.equal(row.spent_cents, 0)
  assert.equal(row.status, 'pending_approval')
})

test('admin-free approval activates only a pending, in-schedule campaign and records moderator', () => {
  const action = buildAdminFreePlacementAction({ action: 'approve' }, {
    billing_mode: 'admin_free',
    status: 'pending_approval',
    start_at: '2026-11-28T14:00:00.000Z',
    end_at: '2026-12-28T14:00:00.000Z',
    approved_at: null,
    updated_at: now.toISOString(),
  }, adminId, now)
  assert.equal(action.ok, true)
  assert.equal(action.value.status, 'active')
  assert.equal(action.value.approved_by, adminId)
  assert.equal(action.value.approved_at, now.toISOString())
  assert.equal(action.value.pause_reason, null)
})

test('future admin placement remains paused until the existing schedule-resume worker can activate it', () => {
  const action = buildAdminFreePlacementAction({ action: 'approve' }, {
    billing_mode: 'admin_free',
    status: 'pending_approval',
    start_at: '2026-11-29T14:00:00.000Z',
    end_at: '2026-12-28T14:00:00.000Z',
    approved_at: null,
    updated_at: now.toISOString(),
  }, adminId, now)
  assert.equal(action.ok, true)
  assert.equal(action.value.status, 'paused')
  assert.equal(action.value.pause_reason, 'scheduled')
})

test('admin-free placement pause and resume are status/schedule guarded', () => {
  const campaign = {
    billing_mode: 'admin_free',
    status: 'active',
    start_at: '2026-11-28T14:00:00.000Z',
    end_at: '2026-12-28T14:00:00.000Z',
    approved_at: now.toISOString(),
    updated_at: now.toISOString(),
  }
  const paused = buildAdminFreePlacementAction({ action: 'pause' }, campaign, adminId, now)
  assert.equal(paused.ok, true)
  assert.equal(paused.value.status, 'paused')
  assert.equal(paused.value.pause_reason, 'admin_moderation')
  const resumed = buildAdminFreePlacementAction({ action: 'resume' }, { ...campaign, status: 'paused' }, adminId, now)
  assert.equal(resumed.ok, true)
  assert.equal(resumed.value.status, 'active')
  assert.equal(buildAdminFreePlacementAction({ action: 'resume' }, { ...campaign, status: 'paused', end_at: '2026-11-28T14:59:00.000Z' }, adminId, now).ok, false)
})

test('admin-free member campaigns are narrowly allowed while other accounts and funding remain prepaid-only', async () => {
  const [adminRoute, actionRoute, fundingRoute, publicCampaignRoute, memberCampaignRoute, submitRoute, memberPage] = await Promise.all([
    readProject('app/api/admin/ads/placements/route.ts'),
    readProject('app/api/admin/ads/placements/[id]/route.ts'),
    readProject('app/api/ads/campaigns/[id]/funding/route.ts'),
    readProject('app/api/ads/campaigns/route.ts'),
    readProject('app/api/ads/campaigns/[id]/route.ts'),
    readProject('app/api/ads/campaigns/[id]/submit/route.ts'),
    readProject('app/ads/AdsManagerClient.tsx'),
  ])
  assert.match(adminRoute, /requireFreeTrustAdmin\(\)/)
  assert.match(actionRoute, /requireFreeTrustAdmin\(\)/)
  assert.match(adminRoute, /adminFreePlacementInsertValues\(draft, auth\.user\.id\)/)
  assert.match(fundingRoute, /campaign\.billing_mode !== 'prepaid'/)
  assert.match(publicCampaignRoute, /canListAdminFreePersonalCampaigns\(user\.email, user\.id, ownerType, ownerId\)/)
  assert.match(publicCampaignRoute, /isFreeTrustAdminEmail\(user\.email\) && requestedOwnerType === 'personal'/)
  assert.match(publicCampaignRoute, /ownerId: user\.id[\s\S]*dailyBudgetCents: 0[\s\S]*lifetimeBudgetCents: 0/)
  assert.match(publicCampaignRoute, /adminFreePlacementInsertValues\(draft, user\.id\)/)
  assert.match(memberCampaignRoute, /canManageAdminFreePersonalCampaign\(user\.email, user\.id, campaign\)/)
  assert.match(memberCampaignRoute, /allowZeroBudget: campaign\.billing_mode === 'admin_free'/)
  assert.match(submitRoute, /canManageAdminFreePersonalCampaign\(user\.email, user\.id, campaign\)/)
  assert.match(submitRoute, /allowZeroBudget: campaign\.billing_mode === 'admin_free'/)
  assert.match(memberPage, /campaign\.billing_mode === 'prepaid'/)
  assert.match(memberPage, /€0 advertiser charge/)
  assert.match(memberPage, /Free admin campaign/)
})

test('SQL migration represents admin-free as zero-budget/no-livemode and records clicks at zero cost', async () => {
  const sql = await readProject('supabase/migrations/20261128090700_advertising_admin_free_placements.sql')
  assert.match(sql, /billing_mode = 'admin_free'[\s\S]*?livemode is null[\s\S]*?daily_budget_cents = 0/)
  assert.match(sql, /owner_id = created_by/)
  assert.match(sql, /Campaign billing mode is immutable/)
  assert.match(sql, /values \(v_campaign\.id, p_delivery_token, v_today, 0\)/)
  assert.match(sql, /'charged_cents', 0, 'remaining_cents', 0/)
  assert.match(sql, /Admin-free placements cannot use paid campaign funding/)
})

test('admin dashboard and placement API do not surface the retired static partner card', async () => {
  const [component, api] = await Promise.all([
    readProject('app/admin/AdsAdminSection.tsx'),
    readProject('app/api/admin/ads/placements/route.ts'),
  ])
  assert.doesNotMatch(component, /StaticPlacement|staticPlacements|Sales AI One|untracked/)
  assert.doesNotMatch(api, /SALES_AI_ONE_STATIC_PARTNER|salesAiOneReferralHref|staticPlacements/)
  assert.match(component, /Create free admin ad/)
  assert.match(component, /Member campaigns remain prepaid/)
  assert.match(api, /\.eq\('billing_mode', 'admin_free'\)/)
})
