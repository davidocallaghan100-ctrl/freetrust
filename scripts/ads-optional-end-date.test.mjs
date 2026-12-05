import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const readProject = path => readFile(join(projectRoot, path), 'utf8')

test('member Ads form exposes a concise destination and a native no-end-date option', async () => {
  const [client, css] = await Promise.all([
    readProject('app/ads/AdsManagerClient.tsx'),
    readProject('app/ads/AdsManager.module.css'),
  ])
  assert.match(client, /<span>Destination link<\/span>/)
  assert.match(client, /required maxLength=\{2048\} inputMode="url"/)
  assert.match(client, /<span>No end date<\/span>/)
  assert.match(client, /const endAt = form\.noEndDate \? null : localDateTimeToIso\(form\.endAt\)/)
  assert.match(client, /startAt,\s*endAt,/)
  assert.match(client, /campaign\.end_at === null/)
  assert.match(client, /No end date; pause to stop\. Start time saved in UTC\./)
  assert.match(client, /No end date; budget limits apply\. Start time saved in UTC\./)
  assert.match(client, /className=\{`\$\{styles\.field\} \$\{styles\.fieldWide\}`\}/)
  assert.match(css, /\.noEndDateOption input\s*\{[^}]*width: 18px/s)
  assert.doesNotMatch(client, /This is where people go when they tap your ad/)
})

test('delivery endpoints include open-ended campaigns while keeping date bounds server-side', async () => {
  const [plural, singular] = await Promise.all([
    readProject('app/api/ads/deliveries/route.ts'),
    readProject('app/api/ads/delivery/route.ts'),
  ])
  assert.match(plural, /\.lte\('start_at', now\)[\s\S]*?\.or\(`end_at\.is\.null,end_at\.gt\.\$\{now\}`\)/)
  assert.match(singular, /\.lte\('start_at', now\)[\s\S]*?\.or\(`end_at\.is\.null,end_at\.gt\.\$\{now\}`\)/)
})

test('nullable-end migration preserves guarded delivery, funding, and review functions', async () => {
  const migration = await readProject('supabase/migrations/20261128210000_ad_campaign_optional_end_date.sql')
  const resumeFunction = migration.split('create or replace function public.resume_eligible_ad_campaigns()')[1]?.split('$$;')[0] ?? ''
  assert.match(migration, /alter column end_at drop not null/i)
  assert.match(migration, /check \(end_at is null or end_at > start_at\)/i)
  assert.match(migration, /function public\.guard_ad_campaign_publication_details\(\)/i)
  assert.match(migration, /function public\.settle_ad_campaign_funding\(/i)
  assert.match(migration, /function public\.resume_eligible_ad_campaigns\(\)/i)
  assert.match(migration, /function public\.create_ad_delivery\(/i)
  assert.match(migration, /function public\.record_ad_impression\(/i)
  assert.match(migration, /function public\.record_ad_click\(/i)
  assert.match(migration, /c\.end_at is null or c\.end_at > now\(\)/i)
  assert.match(resumeFunction, /c\.billing_mode = 'admin_free'\s+or coalesce\(/)
  assert.match(resumeFunction, /c\.end_at is null or c\.end_at > now\(\)/)
  assert.match(migration, /c\.billing_mode = 'admin_free'\s+or\s+coalesce\(\(select m\.spend_cents/i)
  assert.match(migration, /v_campaign\.end_at is not null and v_campaign\.end_at <= now\(\)/i)
  assert.match(migration, /new\.end_at is not null and new\.end_at <= new\.start_at/i)
  assert.match(migration, /revoke all on function public\.record_ad_click\(uuid\) from public, anon, authenticated/i)
  assert.match(migration, /grant execute on function public\.record_ad_click\(uuid\) to service_role/i)
})

test('the Admin Ads board labels a null end date and admin-authored placement creation keeps its end date', async () => {
  const [adminPage, adminLogic, api] = await Promise.all([
    readProject('app/admin/AdsAdminSection.tsx'),
    readProject('lib/ads/admin-placements.ts'),
    readProject('app/api/admin/ads/placements/route.ts'),
  ])
  assert.match(adminPage, /function dateLabel\(value: string \| null\)/)
  assert.match(adminPage, /if \(value === null\) return 'No end date'/)
  assert.match(adminLogic, /Admin placements require an end date/)
  assert.match(api, /if \(!draft\.endAt \|\| Date\.parse\(draft\.endAt\) <= Date\.now\(\)\)/)
})
