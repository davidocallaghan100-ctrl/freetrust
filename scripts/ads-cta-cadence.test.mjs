import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  AD_CTA_ACTIONS,
  adCtaLabel,
  isAdCtaAction,
  validateAdCampaignDraft,
} from '../lib/ads/policy.ts'
import {
  campaignDraftToDatabaseFields,
  validateAdCampaignCreateBody,
  validateAdCampaignUpdateBody,
} from '../lib/ads/api-contracts.ts'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const readProject = path => readFile(join(projectRoot, path), 'utf8')

function draft(overrides = {}) {
  return {
    ownerType: 'personal',
    ownerId: 'd53572d1-7202-4970-8e2d-8825c0922cf2',
    campaignName: 'Local campaign',
    objective: 'brand_awareness',
    headline: 'A useful headline',
    description: 'A concise sponsored campaign description.',
    destinationUrl: '/feed',
    mediaStoragePath: null,
    mediaType: null,
    startAt: '2026-12-01T12:00:00.000Z',
    endAt: '2026-12-08T12:00:00.000Z',
    dailyBudgetCents: 1000,
    lifetimeBudgetCents: 5000,
    targeting: {},
    ...overrides,
  }
}

test('CTA actions are a bounded allowlist with a backwards-compatible default', () => {
  assert.deepEqual(AD_CTA_ACTIONS.map(action => action.value), [
    'learn_more', 'sign_up', 'contact_us', 'book_now',
    'shop_now', 'get_quote', 'apply_now', 'get_directions',
  ])
  assert.equal(isAdCtaAction('contact_us'), true)
  assert.equal(isAdCtaAction('javascript:alert(1)'), false)
  assert.equal(adCtaLabel('contact_us'), 'Contact us')
  assert.equal(adCtaLabel('unknown'), 'Learn more')
  assert.equal(validateAdCampaignDraft(draft()).value?.ctaAction, 'learn_more')
  assert.equal(validateAdCampaignDraft(draft({ ctaAction: 'contact_us' })).value?.ctaAction, 'contact_us')
  assert.equal(validateAdCampaignDraft(draft({ ctaAction: 'open_link' })).ok, false)
})

test('CTA persists through campaign create and edits', () => {
  const created = validateAdCampaignCreateBody(draft({ ctaAction: 'book_now' }))
  assert.equal(created.ok, true)
  assert.equal(campaignDraftToDatabaseFields(created.value).cta_action, 'book_now')

  const current = {
    owner_type: 'personal',
    owner_id: 'd53572d1-7202-4970-8e2d-8825c0922cf2',
    campaign_name: 'Local campaign',
    objective: 'brand_awareness',
    cta_action: 'learn_more',
    headline: 'A useful headline',
    description: 'A concise sponsored campaign description.',
    media_url: null,
    ad_media_storage_path: null,
    media_type: null,
    destination_url: '/feed',
    listing_id: null,
    targeting: {},
    start_at: '2026-12-01T12:00:00.000Z',
    end_at: '2026-12-08T12:00:00.000Z',
    daily_budget_cents: 1000,
    lifetime_budget_cents: 5000,
  }
  const updated = validateAdCampaignUpdateBody({ ctaAction: 'contact_us' }, current)
  assert.equal(updated.ok, true)
  assert.equal(updated.value.draft.ctaAction, 'contact_us')
  assert.equal(updated.value.changed, true)
})

test('delivery, campaign APIs, and both sponsored surfaces preserve the selected CTA', async () => {
  const [delivery, feed, rightRail, card, memberForm, adminForm, campaignCollection, campaignDetail, adminCampaignCollection, adminCampaignDetail, placements, placementDetail] = await Promise.all([
    readProject('app/api/ads/deliveries/route.ts'),
    readProject('app/feed/page.tsx'),
    readProject('components/ads/AdsRightRailPlacement.tsx'),
    readProject('components/ads/PaidAdSponsoredCard.tsx'),
    readProject('app/ads/AdsManagerClient.tsx'),
    readProject('app/admin/AdsAdminSection.tsx'),
    readProject('app/api/ads/campaigns/route.ts'),
    readProject('app/api/ads/campaigns/[id]/route.ts'),
    readProject('app/api/admin/ads/campaigns/route.ts'),
    readProject('app/api/admin/ads/campaigns/[id]/route.ts'),
    readProject('app/api/admin/ads/placements/route.ts'),
    readProject('app/api/admin/ads/placements/[id]/route.ts'),
  ])
  assert.match(delivery, /cta_action, headline/)
  assert.match(delivery, /ctaAction: isAdCtaAction\(campaign\.cta_action\) \? campaign\.cta_action : 'learn_more'/)
  assert.match(feed, /isAdCtaAction\(delivery\.ctaAction\)/)
  assert.match(rightRail, /isAdCtaAction\(delivery\.ctaAction\)/)
  assert.match(card, /adCtaLabel\(delivery\.ctaAction\)/)
  assert.match(memberForm, /Button label/)
  assert.match(adminForm, /Button label/)
  for (const route of [campaignCollection, campaignDetail, adminCampaignCollection, adminCampaignDetail, placements, placementDetail]) {
    assert.match(route, /cta_action/)
  }
})

test('cadence allows legacy 4/5 settings and the approved 10-post interval', async () => {
  const [settingsRoute, deliveryRoute, feed, migration] = await Promise.all([
    readProject('app/api/admin/ads/settings/route.ts'),
    readProject('app/api/ads/deliveries/route.ts'),
    readProject('app/feed/page.tsx'),
    readProject('supabase/migrations/20261128220000_ad_campaign_cta_and_cadence.sql'),
  ])
  assert.match(settingsRoute, /\[4, 5, 10\]/)
  assert.match(settingsRoute, /must be 4, 5, or 10/)
  assert.match(deliveryRoute, /\[4, 5, 10\]/)
  assert.match(feed, /\[4, 5, 10\]/)
  assert.match(migration, /organic_posts_between_ads set default 10/)
  assert.match(migration, /check \(organic_posts_between_ads in \(4, 5, 10\)\)/)
  assert.match(migration, /set organic_posts_between_ads = excluded\.organic_posts_between_ads/)
  assert.match(migration, /cta_action in \([\s\S]*?'get_directions'/)
})
