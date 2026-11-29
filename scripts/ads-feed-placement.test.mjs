import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const [feedPage, sponsoredCard] = await Promise.all([
  readFile(join(projectRoot, 'app/feed/page.tsx'), 'utf8'),
  readFile(join(projectRoot, 'components/ads/PaidAdSponsoredCard.tsx'), 'utf8'),
])

// Mirror the feed's integer cadence schedule and assert the production page
// retains the same boundary/formula below. No network, database, or Stripe
// requests are made by this test.
function paidAdSlotForOrganicPostCount(organicPostCount, cadence) {
  if (![4, 5, 10].includes(cadence)) return null
  const firstPaidPostCount = 4 + cadence
  if (organicPostCount < firstPaidPostCount) return null
  const organicPostsSinceFirstPaidSlot = organicPostCount - firstPaidPostCount
  if (organicPostsSinceFirstPaidSlot % cadence !== 0) return null
  return Math.floor(organicPostsSinceFirstPaidSlot / cadence) + 1
}

test('paid Discover placements retain the post-four anchor and configured organic cadence', () => {
  assert.deepEqual(
    [7, 8, 9, 10, 11, 12, 16].map(count => [count, paidAdSlotForOrganicPostCount(count, 4)]),
    [[7, null], [8, 1], [9, null], [10, null], [11, null], [12, 2], [16, 3]],
  )
  assert.deepEqual(
    [8, 9, 10, 14, 19, 20].map(count => [count, paidAdSlotForOrganicPostCount(count, 5)]),
    [[8, null], [9, 1], [10, null], [14, 2], [19, 3], [20, null]],
  )
  assert.deepEqual(
    [13, 14, 23, 24, 33, 34].map(count => [count, paidAdSlotForOrganicPostCount(count, 10)]),
    [[13, null], [14, 1], [23, null], [24, 2], [33, null], [34, 3]],
  )
  assert.equal(paidAdSlotForOrganicPostCount(12, 3), null)

  assert.match(feedPage, /function paidAdSlotForOrganicPostCount\(organicPostCount: number, cadence: number \| null\)/)
  assert.match(feedPage, /const firstPaidPostCount = 4 \+ cadence/)
  assert.match(feedPage, /organicPostsSinceFirstPaidSlot % cadence !== 0/)
})

test('the static Sales AI One partner card is removed while Ads Manager delivery remains', () => {
  assert.doesNotMatch(feedPage, /SalesAiOneSponsoredCard/)
  assert.match(feedPage, /<PaidAdSponsoredCard delivery=\{paidAd\} \/>/)
  assert.match(feedPage, /fetch\('\/api\/ads\/deliveries'/)
})

test('paid delivery is limited to Discover/All and uses the plural split contract', () => {
  assert.match(feedPage, /scope !== 'discover'/)
  assert.match(feedPage, /activeFilter !== 'all'/)
  assert.match(feedPage, /fetch\('\/api\/ads\/deliveries'/)
  assert.match(sponsoredCard, /fetch\('\/api\/ads\/impressions'/)
  assert.match(sponsoredCard, /result\.recorded === true/)
  assert.match(sponsoredCard, /fetch\('\/api\/ads\/clicks'/)
  assert.match(sponsoredCard, /adCtaLabel\(delivery\.ctaAction\)/)
  assert.doesNotMatch(feedPage, /fetch\('\/api\/ads\/delivery'/)
  assert.doesNotMatch(sponsoredCard, /\/api\/ads\/delivery(?:['"`])/)
  assert.doesNotMatch(sponsoredCard, /\/api\/ads\/click(?:['"`])/)
})

test('impressions are visibility-triggered and requests contain no visitor identity', () => {
  assert.match(sponsoredCard, /new IntersectionObserver/)
  assert.match(sponsoredCard, /entry\.intersectionRatio >= 0\.25/)
  assert.match(sponsoredCard, /body: JSON\.stringify\(\{ deliveryToken: delivery\.deliveryToken \}\)/)
  assert.doesNotMatch(sponsoredCard, /Authorization|userId|viewerId|visitorId/)
  assert.match(feedPage, /body: JSON\.stringify\(\{\}\)/)
})

test('click navigation waits for server acceptance and uses only its returned destination', () => {
  const clickStart = sponsoredCard.indexOf('const handleClick = async')
  const clickEnd = sponsoredCard.indexOf('\n  return (', clickStart)
  assert.notEqual(clickStart, -1)
  assert.notEqual(clickEnd, -1)
  const clickFlow = sponsoredCard.slice(clickStart, clickEnd)
  assert.ok(clickFlow.indexOf("window.open('about:blank', '_blank')") < clickFlow.indexOf('await recordImpression()'))
  assert.ok(clickFlow.indexOf('await recordImpression()') < clickFlow.indexOf("'/api/ads/clicks'"))
  assert.ok(clickFlow.indexOf("'/api/ads/clicks'") < clickFlow.indexOf('destinationWindow.location.replace(result.destinationUrl)'))
  assert.match(clickFlow, /result\.accepted !== true/)
  assert.doesNotMatch(clickFlow, /window\.location\.assign\(delivery\./)
})

test('only verified admin owners receive an untracked admin-free destination preview', async () => {
  const clickRoute = await readFile(join(projectRoot, 'app/api/ads/clicks/route.ts'), 'utf8')
  assert.match(clickRoute, /canManageAdminFreePersonalCampaign\(user\.email, user\.id, campaign\)/)
  assert.match(clickRoute, /campaign\.billing_mode === 'admin_free'/)
  assert.match(clickRoute, /\.from\('ad_impressions'\)[\s\S]*?An accepted impression is required/)
  assert.match(clickRoute, /accepted: true, preview: true, chargedCents: 0, destinationUrl/)
  const previewBlock = clickRoute.slice(clickRoute.indexOf('const canPreviewAdminFreeCampaign'), clickRoute.indexOf('// A retry after the first click'))
  assert.doesNotMatch(previewBlock, /record_ad_click/)
  assert.match(clickRoute, /select\('id, created_by, billing_mode, status, approved_at/)
})
