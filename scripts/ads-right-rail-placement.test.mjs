import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const [feedPage, rail, sponsoredCard] = await Promise.all([
  readFile(join(projectRoot, 'app/feed/page.tsx'), 'utf8'),
  readFile(join(projectRoot, 'components/ads/AdsRightRailPlacement.tsx'), 'utf8'),
  readFile(join(projectRoot, 'components/ads/PaidAdSponsoredCard.tsx'), 'utf8'),
])

test('desktop Newsfeed right rail uses a separate Ads Manager delivery token', () => {
  assert.match(feedPage, /import AdsRightRailPlacement from '@\/components\/ads\/AdsRightRailPlacement'/)
  assert.match(feedPage, /<AdsRightRailPlacement refreshKey=\{paidAdRefreshKey\} \/>/)
  assert.match(rail, /fetch\('\/api\/ads\/deliveries'/)
  assert.match(rail, /body: JSON\.stringify\(\{\}\)/)
  assert.match(rail, /data-testid="paid-ad-right-rail"/)
  assert.match(rail, /PaidAdSponsoredCard key=\{delivery\.deliveryToken\} delivery=\{delivery\}/)
  assert.doesNotMatch(rail, /SalesAiOneSponsoredCard/)
})

test('right-rail delivery is desktop-only and rotates on a feed refresh without changing inline cadence', () => {
  assert.match(rail, /const DESKTOP_QUERY = '\(min-width: 801px\)'/)
  assert.match(rail, /mediaQuery\.addEventListener\('change', syncViewport\)/)
  assert.match(rail, /\[isDesktop, refreshKey\]/)
  assert.match(rail, /setDelivery\(isPaidAdDelivery\(payload\?\.delivery\) \? payload\.delivery : null\)/)
  assert.match(feedPage, /const firstPaidPostCount = 4 \+ cadence/)
  assert.match(feedPage, /organicPostsSinceFirstPaidSlot % cadence !== 0/)
  assert.match(sponsoredCard, /fetch\('\/api\/ads\/impressions'/)
  assert.match(sponsoredCard, /fetch\('\/api\/ads\/clicks'/)
})

test('mobile CSS hides the rail and no campaign card is rendered when there is no eligible delivery', () => {
  assert.ok(feedPage.includes('.feed-sidebar-col { display: none !important; }'))
  assert.match(rail, /if \(!isDesktop \|\| !delivery\) return null/)
})
