import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const readProject = path => readFile(join(projectRoot, path), 'utf8')

test('inline and desktop placements use serialized least-recently-delivered selection', async () => {
  const [migration, deliveries, rail] = await Promise.all([
    readProject('supabase/migrations/20261129010000_ad_campaign_delivery_rotation.sql'),
    readProject('app/api/ads/deliveries/route.ts'),
    readProject('components/ads/AdsRightRailPlacement.tsx'),
  ])

  assert.match(migration, /last_served_campaign_id uuid/i)
  assert.match(migration, /where s\.singleton_id = 1\s+for update/i)
  assert.match(migration, /max\(d\.delivered_at\)[\s\S]*?asc nulls first/i)
  assert.match(migration, /c\.end_at is null or c\.end_at > now\(\)/i)
  assert.match(migration, /public\.create_ad_delivery\(v_campaign_id, p_slot_key\)/i)
  assert.match(migration, /set last_served_campaign_id = v_campaign_id/i)
  assert.match(migration, /revoke all on function public\.create_fair_ad_delivery\(uuid\[\], uuid\) from public, anon, authenticated/i)
  assert.match(migration, /grant execute on function public\.create_fair_ad_delivery\(uuid\[\], uuid\) to service_role/i)

  assert.match(deliveries, /create_fair_ad_delivery/)
  assert.match(deliveries, /p_campaign_ids: eligibleCandidates\.map/)
  assert.doesNotMatch(deliveries, /randomInt|Math\.random/)
  const handler = deliveries.slice(deliveries.indexOf('export async function POST'))
  const campaignResolutionIndex = handler.indexOf('const campaign = typeof campaignId')
  const mediaSigningIndex = handler.indexOf('mediaUrl = await createAdCampaignMediaPreviewUrl')
  assert.notEqual(campaignResolutionIndex, -1)
  assert.ok(mediaSigningIndex > campaignResolutionIndex, 'the selected campaign is resolved before private media is signed')
  assert.match(migration, /where d\.slot_key = p_slot_key[\s\S]*?return jsonb_build_object/i)
  assert.match(rail, /same fair campaign rotation/)
  assert.match(rail, /fetch\('\/api\/ads\/deliveries'/)
})

function selectLeastRecentlyServed(ids, lastDeliveredAt, lastServedId) {
  return [...ids].sort((left, right) => {
    const leftTime = lastDeliveredAt.get(left) ?? null
    const rightTime = lastDeliveredAt.get(right) ?? null
    if (leftTime === null && rightTime !== null) return -1
    if (rightTime === null && leftTime !== null) return 1
    if (leftTime !== rightTime) return leftTime - rightTime
    const leftAfterCursor = lastServedId === null || left > lastServedId ? 0 : 1
    const rightAfterCursor = lastServedId === null || right > lastServedId ? 0 : 1
    return leftAfterCursor - rightAfterCursor || left.localeCompare(right)
  })[0]
}

test('equally served ads alternate deterministically rather than repeating', () => {
  const ids = ['campaign-a', 'campaign-b']
  const lastDeliveredAt = new Map()
  let lastServedId = null
  let clock = 0
  const selectedIds = []

  for (let index = 0; index < 12; index += 1) {
    const selected = selectLeastRecentlyServed(ids, lastDeliveredAt, lastServedId)
    selectedIds.push(selected)
    lastDeliveredAt.set(selected, ++clock)
    lastServedId = selected
  }

  assert.deepEqual(selectedIds, [
    'campaign-a', 'campaign-b', 'campaign-a', 'campaign-b', 'campaign-a', 'campaign-b',
    'campaign-a', 'campaign-b', 'campaign-a', 'campaign-b', 'campaign-a', 'campaign-b',
  ])
})

test('three equally eligible ads receive equal deliveries over each full rotation', () => {
  const ids = ['campaign-a', 'campaign-b', 'campaign-c']
  const lastDeliveredAt = new Map()
  const counts = new Map(ids.map(id => [id, 0]))
  let lastServedId = null
  let clock = 0

  for (let index = 0; index < 12; index += 1) {
    const selected = selectLeastRecentlyServed(ids, lastDeliveredAt, lastServedId)
    counts.set(selected, counts.get(selected) + 1)
    lastDeliveredAt.set(selected, ++clock)
    lastServedId = selected
  }

  assert.deepEqual([...counts.values()], [4, 4, 4])
})
