import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/lib/ads/policy' && context.parentURL?.endsWith('/lib/ads/campaigns.ts')) {
      return nextResolve('./policy.ts', context)
    }
    if (specifier === './funding-validation' && context.parentURL?.endsWith('/lib/ads/stripe-funding.ts')) {
      return nextResolve('./funding-validation.ts', context)
    }
    if (specifier === './policy' && context.parentURL?.endsWith('/lib/ads/api-contracts.ts')) {
      return nextResolve('./policy.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { validateAdCampaignDraft } = await import('../lib/ads/policy.ts')
const { getApprovedCampaignState, validateAdCampaignForPublication } = await import('../lib/ads/campaigns.ts')
const {
  isExactAdFundingSessionLink,
  validateAdFundingCheckoutSession,
  validateAdFundingSession,
} = await import('../lib/ads/funding-validation.ts')
const {
  assertAdFundingEnvironment,
  getConfiguredStripeLivemode,
} = await import('../lib/ads/stripe-mode.ts')
const { isMissingOptionalAdSession } = await import('../lib/ads/access.ts')
const {
  AD_REPORT_STATUSES,
  buildAdminCampaignUpdate,
  campaignDraftToInsert,
  campaignDraftToUpdate,
  isSafeAdMediaUrl,
  resolveAdDestination,
  validateAdCampaignCreateBody,
  validateAdCampaignUpdateBody,
  validateAdDeliveryBody,
  validateAdDeliveryTokenBody,
  validateAdFundingAmountBody,
  validateAdReportBody,
} = await import('../lib/ads/api-contracts.ts')
const {
  handleAdFundingCheckoutSession,
  persistAdFundingCheckoutSession,
} = await import('../lib/ads/stripe-funding.ts')

const migrationsDir = join(projectRoot, 'supabase/migrations')
const adsMigrationPath = join(migrationsDir, '20261128090400_advertising_campaigns.sql')
const adsMigration = await readFile(adsMigrationPath, 'utf8')
const legacyFundingRoutePath = join(projectRoot, 'app/api/ads/campaigns/[id]/fund/route.ts')
const legacyFundingRoute = await readFile(legacyFundingRoutePath, 'utf8')
const apiFile = path => readFile(join(projectRoot, path), 'utf8')

const fundingId = 'b6ae6630-5a13-4af4-a6a9-f55fae56abc1'
const campaignId = '302874aa-b36f-4e79-9702-45543d62a00f'

function funding(overrides = {}) {
  return {
    id: fundingId,
    campaign_id: campaignId,
    amount_cents: 2500,
    livemode: true,
    campaign_livemode: true,
    status: 'pending',
    stripe_checkout_session_id: 'cs_live_exact-session',
    ...overrides,
  }
}

function session(overrides = {}) {
  return {
    id: 'cs_live_exact-session',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 2500,
    currency: 'eur',
    livemode: true,
    client_reference_id: fundingId,
    metadata: {
      type: 'freetrust_ad_funding',
      funding_id: fundingId,
      campaign_id: campaignId,
    },
    ...overrides,
  }
}

function validDraft(overrides = {}) {
  return {
    ownerType: 'personal',
    ownerId: 'b6ae6630-5a13-4af4-a6a9-f55fae56abc1',
    campaignName: 'Local campaign',
    objective: 'brand_awareness',
    headline: 'A local offer',
    description: 'A clear campaign description',
    destinationUrl: '/services',
    startAt: '2026-12-01T10:00:00.000Z',
    endAt: '2026-12-08T10:00:00.000Z',
    dailyBudgetCents: 500,
    lifetimeBudgetCents: 2500,
    ...overrides,
  }
}

function campaignForAdmin(overrides = {}) {
  return {
    status: 'pending_approval',
    start_at: '2026-11-27T10:00:00.000Z',
    end_at: '2026-12-08T10:00:00.000Z',
    daily_budget_cents: 500,
    lifetime_budget_cents: 2500,
    funded_balance_cents: 1000,
    spent_cents: 0,
    cost_per_click_cents: null,
    approved_at: null,
    ...overrides,
  }
}

function fakeAdmin({ intent = funding(), settlementResult = true } = {}) {
  const calls = { rpc: [], updates: [] }
  const storedIntent = { ...intent }
  const campaign = { livemode: storedIntent.campaign_livemode }

  const client = {
    from(table) {
      const state = { action: 'select', values: null, filters: {} }
      const query = {
        select() {
          state.action = 'select'
          return query
        },
        update(values) {
          state.action = 'update'
          state.values = values
          return query
        },
        eq(column, value) {
          state.filters[column] = value
          return query
        },
        is(column, value) {
          state.filters[column] = value
          return query
        },
        maybeSingle() {
          return Promise.resolve({
            data: table === 'ad_campaign_funding' ? { ...storedIntent } : campaign,
            error: null,
          })
        },
        then(resolve, reject) {
          if (state.action === 'update') {
            calls.updates.push({ table, values: state.values, filters: { ...state.filters } })
            if (table === 'ad_campaign_funding') {
              const matches = Object.entries(state.filters).every(([key, value]) => storedIntent[key] === value)
              if (matches) Object.assign(storedIntent, state.values)
            }
          }
          return Promise.resolve({ error: null }).then(resolve, reject)
        },
      }
      return query
    },
    async rpc(name, args) {
      calls.rpc.push({ name, args })
      return { data: settlementResult, error: null }
    },
  }

  return { client, calls, intent: storedIntent }
}

test('campaign owner policy accepts personal and rejects the legacy user owner type', () => {
  assert.equal(validateAdCampaignDraft(validDraft()).ok, true)
  assert.equal(validateAdCampaignDraft({ ...validDraft(), ownerType: 'user' }).ok, false)
})

test('campaigns accept an omitted or null end date, but still reject invalid or earlier end dates', () => {
  const omittedEnd = { ...validDraft() }
  delete omittedEnd.endAt
  assert.equal(validateAdCampaignDraft(omittedEnd).ok, true)
  assert.equal(validateAdCampaignDraft({ ...validDraft(), endAt: null }).ok, true)
  assert.equal(validateAdCampaignDraft({ ...validDraft(), endAt: null }).value?.endAt, null)
  assert.equal(validateAdCampaignDraft({ ...validDraft(), endAt: 'not-a-date' }).ok, false)
  assert.equal(validateAdCampaignDraft({ ...validDraft(), endAt: '2026-11-30T09:00:00.000Z' }).ok, false)

  const currentWithNoEnd = {
    id: campaignId,
    created_by: fundingId,
    owner_type: 'personal',
    owner_id: fundingId,
    campaign_name: 'Local campaign',
    objective: 'brand_awareness',
    headline: 'A local offer',
    description: 'A clear campaign description',
    media_url: null,
    ad_media_storage_path: null,
    media_type: null,
    destination_url: '/services',
    listing_id: null,
    targeting: {},
    start_at: '2026-12-01T10:00:00.000Z',
    end_at: null,
    daily_budget_cents: 500,
    lifetime_budget_cents: 2500,
    status: 'paused',
  }
  const edited = validateAdCampaignUpdateBody({ headline: 'Updated headline' }, currentWithNoEnd)
  assert.equal(edited.ok, true)
  assert.equal(edited.value?.draft.endAt, null)
  assert.equal(validateAdCampaignUpdateBody({ endAt: '2026-11-30T09:00:00.000Z' }, currentWithNoEnd).ok, false)
  assert.equal(validateAdCampaignUpdateBody({ endAt: null }, { ...currentWithNoEnd, end_at: '2026-12-08T10:00:00.000Z' }).value?.draft.endAt, null)
})

test('no-end campaigns pass publication, approval, resume, and schedule state checks', () => {
  const now = new Date('2026-11-28T10:00:00.000Z')
  const draft = validDraft({ startAt: '2026-11-28T09:00:00.000Z', endAt: null })
  const campaign = {
    owner_type: 'personal',
    owner_id: fundingId,
    campaign_name: draft.campaignName,
    objective: draft.objective,
    headline: draft.headline,
    description: draft.description,
    media_url: null,
    ad_media_storage_path: null,
    media_type: null,
    destination_url: draft.destinationUrl,
    listing_id: null,
    targeting: {},
    start_at: draft.startAt,
    end_at: null,
    daily_budget_cents: 500,
    lifetime_budget_cents: 2500,
  }
  assert.equal(validateAdCampaignForPublication(campaign, {}, now).ok, true)
  assert.deepEqual(getApprovedCampaignState({ ...campaign, funded_balance_cents: 1000 }, now.getTime()), {
    status: 'active', pause_reason: null,
  })
  assert.deepEqual(getApprovedCampaignState({ ...campaign, start_at: '2026-11-29T10:00:00.000Z', funded_balance_cents: 1000 }, now.getTime()), {
    status: 'paused', pause_reason: 'scheduled',
  })
})

test('anonymous ad clicks distinguish a missing session from an auth verification failure', () => {
  const missingSession = new Error('Auth session missing!')
  missingSession.name = 'AuthSessionMissingError'
  assert.equal(isMissingOptionalAdSession(missingSession), true)
  assert.equal(isMissingOptionalAdSession(new Error('Invalid JWT')), false)
  assert.equal(isMissingOptionalAdSession(null), false)
})

test('campaign create cannot set server-managed state and writes configured Stripe mode', () => {
  const draft = validDraft()
  const validated = validateAdCampaignCreateBody(draft)
  assert.equal(validated.ok, true)
  assert.equal(validateAdCampaignCreateBody({ ...draft, livemode: false }).ok, false)
  assert.equal(validateAdCampaignCreateBody({ ...draft, status: 'active' }).ok, false)

  const row = campaignDraftToInsert(validated.value, fundingId, true)
  assert.equal(row.created_by, fundingId)
  assert.equal(row.owner_type, 'personal')
  assert.equal(row.livemode, true)
  assert.equal(row.status, 'pending_approval')
  assert.equal('cost_per_click_cents' in row, false)
})

test('campaign update is owner-immutable, allowlisted, and forces re-approval', () => {
  const current = {
    id: campaignId,
    created_by: fundingId,
    owner_type: 'personal',
    owner_id: fundingId,
    campaign_name: 'Local campaign',
    objective: 'brand_awareness',
    headline: 'A local offer',
    description: 'A clear campaign description',
    media_url: null,
    media_type: null,
    destination_url: '/services',
    listing_id: null,
    targeting: {},
    start_at: '2026-12-01T10:00:00.000Z',
    end_at: '2026-12-08T10:00:00.000Z',
    daily_budget_cents: 500,
    lifetime_budget_cents: 2500,
    status: 'active',
  }
  const result = validateAdCampaignUpdateBody({ headline: 'Updated headline' }, current)
  assert.equal(result.ok, true)
  assert.equal(result.value.draft.headline, 'Updated headline')
  assert.equal(validateAdCampaignUpdateBody({ ownerId: '302874aa-b36f-4e79-9702-45543d62a00f' }, current).ok, false)
  assert.equal(validateAdCampaignUpdateBody({ livemode: false }, current).ok, false)

  const update = campaignDraftToUpdate(result.value.draft, current.status)
  assert.equal(update.status, 'pending_approval')
  assert.equal(update.cost_per_click_cents, null)
  assert.equal(update.approved_at, null)
  assert.equal('owner_id' in update, false)
  assert.equal('livemode' in update, false)
})

test('funding Checkout amount accepts only bounded integer EUR cents', () => {
  assert.deepEqual(validateAdFundingAmountBody({ amountCents: 100 }), { ok: true, value: 100 })
  for (const invalid of [
    { amountCents: 99 },
    { amountCents: 100.5 },
    { amountCents: '100' },
    { amountCents: 2_000_000_001 },
    { amountCents: 100, livemode: true },
    [],
  ]) {
    assert.equal(validateAdFundingAmountBody(invalid).ok, false)
  }
})

test('admin campaign transitions enforce approval, pricing, scheduling, and prepaid balance', () => {
  const now = new Date('2026-11-28T10:00:00.000Z')
  const approved = buildAdminCampaignUpdate(
    { action: 'approve', costPerClickCents: 100 },
    campaignForAdmin(),
    fundingId,
    now,
  )
  assert.equal(approved.ok, true)
  assert.equal(approved.value.status, 'active')
  assert.equal(approved.value.approved_by, fundingId)
  assert.equal(approved.value.moderated_by, fundingId)

  assert.equal(buildAdminCampaignUpdate(
    { action: 'approve', costPerClickCents: 501 },
    campaignForAdmin(),
    fundingId,
    now,
  ).ok, false)
  assert.equal(buildAdminCampaignUpdate(
    { action: 'approve', costPerClickCents: 100 },
    campaignForAdmin({ funded_balance_cents: 0 }),
    fundingId,
    now,
  ).value.pause_reason, 'awaiting_funds')
  assert.equal(buildAdminCampaignUpdate(
    { action: 'approve', costPerClickCents: 100 },
    campaignForAdmin({ start_at: '2026-12-01T00:00:00.000Z' }),
    fundingId,
    now,
  ).value.pause_reason, 'scheduled')
  assert.equal(buildAdminCampaignUpdate(
    { action: 'approve', costPerClickCents: 100 },
    campaignForAdmin({ status: 'active' }),
    fundingId,
    now,
  ).ok, false)

  const rejected = buildAdminCampaignUpdate(
    { action: 'reject', reason: 'Misleading offer' },
    campaignForAdmin(),
    fundingId,
    now,
  )
  assert.equal(rejected.value.status, 'rejected')
  assert.equal(rejected.value.moderated_by, fundingId)
  assert.equal(buildAdminCampaignUpdate(
    { action: 'reject', reason: 'no' },
    campaignForAdmin(),
    fundingId,
    now,
  ).ok, false)
  assert.equal(AD_REPORT_STATUSES.includes('reviewing'), true)

  const active = campaignForAdmin({
    status: 'active',
    approved_at: now.toISOString(),
    cost_per_click_cents: 100,
  })
  const paused = buildAdminCampaignUpdate({ action: 'pause' }, active, fundingId, now)
  assert.equal(paused.value.pause_reason, 'admin_moderation')
  assert.equal(paused.value.moderated_by, fundingId)
  const resumed = buildAdminCampaignUpdate(
    { action: 'resume' },
    { ...active, status: 'paused' },
    fundingId,
    now,
    400,
  )
  assert.equal(resumed.value.status, 'active')
  assert.equal(buildAdminCampaignUpdate(
    { action: 'resume' },
    { ...active, status: 'paused' },
    fundingId,
    now,
    500,
  ).ok, false)
})

test('member report and delivery payloads are bounded and do not accept client tokens', () => {
  assert.deepEqual(validateAdReportBody({ reason: 'unsafe', details: 'Review this creative' }), {
    ok: true,
    value: { reason: 'unsafe', details: 'Review this creative' },
  })
  assert.equal(validateAdReportBody({ reason: 'unsafe', reporterId: fundingId }).ok, false)
  assert.equal(validateAdReportBody({ reason: 'spam', details: 'x'.repeat(1001) }).ok, false)

  assert.deepEqual(validateAdDeliveryBody({ category: 'Local services' }), {
    ok: true,
    value: { category: 'Local services' },
  })
  assert.equal(validateAdDeliveryBody({ category: 'x'.repeat(81) }).ok, false)
  assert.equal(validateAdDeliveryBody({ slotKey: fundingId }).ok, false)
  assert.equal(validateAdDeliveryTokenBody({ deliveryToken: fundingId }).ok, true)
  assert.equal(validateAdDeliveryTokenBody({ deliveryToken: fundingId, userId: campaignId }).ok, false)
})

test('click destinations are internal listing paths or credential-free HTTPS', () => {
  assert.equal(isSafeAdMediaUrl('https://cdn.example.test/ad.jpg'), true)
  assert.equal(isSafeAdMediaUrl('http://cdn.example.test/ad.jpg'), false)
  assert.deepEqual(resolveAdDestination({ destination_url: '/services', listing_id: null }, null), {
    ok: true,
    value: '/services',
  })
  assert.equal(resolveAdDestination({ destination_url: '//evil.example', listing_id: null }, null).ok, false)
  assert.equal(resolveAdDestination({ destination_url: 'https://user:pass@evil.example', listing_id: null }, null).ok, false)
  assert.deepEqual(resolveAdDestination({ destination_url: null, listing_id: campaignId }, {
    id: campaignId,
    status: 'active',
    product_type: 'service',
  }), { ok: true, value: `/services/${campaignId}` })
  assert.equal(resolveAdDestination({ destination_url: null, listing_id: campaignId }, {
    id: campaignId,
    status: 'draft',
    product_type: 'service',
  }).ok, false)
})

test('a paid Checkout is accepted only for the exact EUR funding intent and matching campaign mode', () => {
  assert.deepEqual(validateAdFundingSession(session(), funding()), { ok: true, duplicate: false })
  assert.deepEqual(
    validateAdFundingSession(session(), funding({ status: 'paid' })),
    { ok: true, duplicate: true },
  )

  const invalidCases = [
    [session({ mode: 'subscription' }), funding(), 'wrong_mode'],
    [session({ client_reference_id: 'different-intent' }), funding(), 'wrong_reference'],
    [session({ metadata: { ...session().metadata, type: 'other' } }), funding(), 'wrong_type'],
    [session({ metadata: { ...session().metadata, funding_id: 'different-intent' } }), funding(), 'wrong_funding_intent'],
    [session({ metadata: { ...session().metadata, campaign_id: 'different-campaign' } }), funding(), 'wrong_campaign'],
    [session({ id: 'cs_live_other-session' }), funding(), 'wrong_checkout_session'],
    [session({ livemode: false }), funding(), 'wrong_livemode'],
    [session({ amount_total: 2501 }), funding(), 'wrong_amount'],
    [session({ currency: 'usd' }), funding(), 'wrong_currency'],
    [session({ status: 'open' }), funding(), 'not_complete'],
    [session({ payment_status: 'unpaid' }), funding(), 'not_paid'],
    [session(), funding({ campaign_livemode: false }), 'wrong_campaign_livemode'],
    [session(), funding({ status: 'failed' }), 'intent_not_pending'],
  ]

  for (const [checkout, intent, reason] of invalidCases) {
    assert.deepEqual(validateAdFundingSession(checkout, intent), { ok: false, reason })
  }
})

test('a new Checkout session can be bound only once to its pending intent and matching mode', () => {
  const openSession = session({ status: 'open', payment_status: 'unpaid' })
  assert.deepEqual(
    validateAdFundingCheckoutSession(openSession, funding({ stripe_checkout_session_id: null })),
    { ok: true, duplicate: false },
  )
  assert.deepEqual(
    validateAdFundingCheckoutSession(openSession, funding()),
    { ok: true, duplicate: true },
  )
  assert.deepEqual(
    validateAdFundingCheckoutSession(session({ ...openSession, livemode: false }), funding({ stripe_checkout_session_id: null })),
    { ok: false, reason: 'wrong_livemode' },
  )
  assert.deepEqual(
    validateAdFundingCheckoutSession(session({ ...openSession, id: 'cs_live_other-session' }), funding()),
    { ok: false, reason: 'checkout_session_already_bound' },
  )
})

test('expired Checkout links must match the stored session, intent, campaign, and Stripe mode', () => {
  const expired = session({ status: 'expired', payment_status: 'unpaid' })
  assert.equal(isExactAdFundingSessionLink(expired, funding()), true)
  assert.equal(isExactAdFundingSessionLink(session({ ...expired, livemode: false }), funding()), false)
  assert.equal(isExactAdFundingSessionLink(session({ ...expired, id: 'cs_live_other-session' }), funding()), false)
  assert.equal(isExactAdFundingSessionLink(expired, funding({ campaign_livemode: false })), false)
})

test('Stripe key mode is explicit and production cannot use a test key for ad funding', () => {
  assert.equal(getConfiguredStripeLivemode('sk_live_51ExampleKey'), true)
  assert.equal(getConfiguredStripeLivemode('sk_test_51ExampleKey'), false)
  assert.throws(() => getConfiguredStripeLivemode('not-a-stripe-secret'))
  assert.throws(() => assertAdFundingEnvironment(false, 'production'), /test-mode Checkout/i)
  assert.doesNotThrow(() => assertAdFundingEnvironment(false, 'preview'))
  assert.doesNotThrow(() => assertAdFundingEnvironment(true, 'production'))
})

test('webhook funding handler forwards only the stored Stripe mode to settlement', async () => {
  const { client, calls } = fakeAdmin()
  const checkout = session({ payment_intent: 'pi_live_exact-payment' })

  assert.equal(await handleAdFundingCheckoutSession(client, checkout), true)
  assert.equal(calls.rpc.length, 1)
  assert.equal(calls.rpc[0].name, 'settle_ad_campaign_funding')
  assert.equal(calls.rpc[0].args.p_livemode, true)
  assert.equal(calls.rpc[0].args.p_amount_cents, 2500)
})

test('webhook funding handler blocks a mode mismatch and flags the exact intent for reconciliation', async () => {
  const { client, calls } = fakeAdmin()
  const checkout = session({ livemode: false, payment_intent: 'pi_test_wrong-mode' })

  await assert.rejects(
    handleAdFundingCheckoutSession(client, checkout),
    /failed validation: wrong_livemode/,
  )
  assert.equal(calls.rpc.length, 0)
  assert.equal(calls.updates.length, 1)
  assert.equal(calls.updates[0].table, 'ad_campaign_funding')
  assert.equal(calls.updates[0].values.status, 'reconciliation_required')
  assert.equal(calls.updates[0].filters.id, fundingId)
  assert.equal(calls.updates[0].filters.stripe_checkout_session_id, checkout.id)
})

test('Checkout session persistence binds the server-created id before funding can settle', async () => {
  const { client, calls, intent } = fakeAdmin({ intent: funding({ stripe_checkout_session_id: null }) })
  const checkout = session({ status: 'open', payment_status: 'unpaid' })

  assert.equal(await persistAdFundingCheckoutSession(client, fundingId, checkout), true)
  assert.equal(intent.stripe_checkout_session_id, checkout.id)
  assert.equal(calls.updates.length, 1)
  assert.equal(calls.updates[0].values.stripe_checkout_session_id, checkout.id)
  assert.equal(calls.updates[0].filters.livemode, true)
  assert.equal(calls.updates[0].filters.stripe_checkout_session_id, null)
})

test('Checkout session persistence refuses a Stripe-mode mismatch without binding it', async () => {
  const { client, calls, intent } = fakeAdmin({ intent: funding({ stripe_checkout_session_id: null }) })
  const checkout = session({ status: 'open', payment_status: 'unpaid', livemode: false })

  await assert.rejects(
    persistAdFundingCheckoutSession(client, fundingId, checkout),
    /binding validation: wrong_livemode/,
  )
  assert.equal(calls.updates.length, 0)
  assert.equal(intent.stripe_checkout_session_id, null)
})

test('ad schema requires an explicit campaign/funding Stripe mode and enforces matching modes', () => {
  assert.match(adsMigration, /owner_type text not null check \(owner_type in \('personal', 'business', 'organisation'\)\)/)
  assert.match(adsMigration, /livemode boolean not null,/)
  assert.doesNotMatch(adsMigration, /livemode boolean not null default false/i)
  assert.match(adsMigration, /p_livemode boolean/)
  assert.match(adsMigration, /v_campaign\.livemode is distinct from p_livemode/)
  assert.match(adsMigration, /v_funding\.livemode is distinct from p_livemode/)
  assert.match(adsMigration, /new\.livemode is distinct from v_campaign_livemode/)
  assert.match(adsMigration, /settle_ad_campaign_funding\(uuid, text, text, integer, text, boolean\)/)
  assert.match(adsMigration, /moderated_by uuid references auth\.users\(id\)/)
  assert.match(adsMigration, /A funding Checkout is already pending for a different amount/)
})

test('ad tracking schema contains no viewer identifiers or pseudonymous frequency keys', () => {
  assert.doesNotMatch(adsMigration, /viewer_key_hash|ad_campaign_daily_reach|frequency_cap|unique_reach_count/i)
  assert.match(adsMigration, /unique \(campaign_id, slot_key\)/)
  assert.match(adsMigration, /delivery_token uuid not null unique/)
})

test('Ads migration prefixes are unique, including the newly assigned rotation version', async () => {
  const files = await readdir(migrationsDir)
  const cluster = files.filter(file => /^20261128\d*_/.test(file))
  const versions = cluster.map(file => [file.match(/^(\d+)_/)?.[1], file])
  const byVersion = new Map()
  for (const [version, file] of versions) {
    const existing = byVersion.get(version) ?? []
    existing.push(file)
    byVersion.set(version, existing)
  }
  const duplicates = [...byVersion.entries()].filter(([, names]) => names.length > 1)
  assert.deepEqual(duplicates, [])
  assert.ok(cluster.includes('20261128090400_advertising_campaigns.sql'))
  assert.equal(files.filter(file => file.startsWith('20261129010000_')).length, 1)
  assert.ok(files.includes('20261129010000_ad_campaign_delivery_rotation.sql'))
})

test('advertiser, funding, admin, report, and feed APIs are mounted on separate guarded routes', async () => {
  const [
    campaignCollection,
    campaignItem,
    fundingRoute,
    reportsRoute,
    adminCampaigns,
    adminCampaignItem,
    adminReports,
    adminReportItem,
    adminSettings,
    legacyDeliveryRoute,
    legacyClickRoute,
    deliveriesRoute,
    impressionsRoute,
    clicksRoute,
  ] = await Promise.all([
    apiFile('app/api/ads/campaigns/route.ts'),
    apiFile('app/api/ads/campaigns/[id]/route.ts'),
    apiFile('app/api/ads/campaigns/[id]/funding/route.ts'),
    apiFile('app/api/ads/campaigns/[id]/reports/route.ts'),
    apiFile('app/api/admin/ads/campaigns/route.ts'),
    apiFile('app/api/admin/ads/campaigns/[id]/route.ts'),
    apiFile('app/api/admin/ads/reports/route.ts'),
    apiFile('app/api/admin/ads/reports/[id]/route.ts'),
    apiFile('app/api/admin/ads/settings/route.ts'),
    apiFile('app/api/ads/delivery/route.ts'),
    apiFile('app/api/ads/click/route.ts'),
    apiFile('app/api/ads/deliveries/route.ts'),
    apiFile('app/api/ads/impressions/route.ts'),
    apiFile('app/api/ads/clicks/route.ts'),
  ])

  assert.match(campaignCollection, /export async function GET/)
  assert.match(campaignCollection, /export async function POST/)
  assert.match(campaignCollection, /canManageCampaignOwner/)
  assert.match(campaignCollection, /getConfiguredStripeLivemode/)
  assert.match(campaignCollection, /validateAdCampaignCreateBody/)
  assert.match(campaignItem, /canManageCampaignOwner/)
  assert.match(campaignItem, /validateAdCampaignUpdateBody/)
  assert.match(campaignItem, /Wait for the current funding Checkout/)

  assert.match(fundingRoute, /reserve_ad_campaign_funding/)
  assert.match(fundingRoute, /p_livemode: livemode/)
  assert.match(fundingRoute, /persistAdFundingCheckoutSession/)
  assert.match(fundingRoute, /idempotencyKey: `freetrust-ad-funding-checkout-/)
  assert.match(fundingRoute, /validateAdFundingCheckoutSession/)
  assert.ok(legacyFundingRoute.includes("import { POST as createFundingCheckout } from '../funding/route'"))
  assert.match(legacyFundingRoute, /await createFundingCheckout\(request, context\)/)
  assert.ok(legacyFundingRoute.includes('fundingId: payload.fundingIntentId'))

  for (const route of [adminCampaigns, adminCampaignItem, adminReports, adminReportItem, adminSettings]) {
    assert.match(route, /requireFreeTrustAdmin/)
  }
  assert.match(adminCampaignItem, /buildAdminCampaignUpdate/)
  assert.match(adminReportItem, /reviewed_by: auth\.user\.id/)
  assert.match(adminSettings, /\[4, 5, 10\]/)
  assert.match(adminSettings, /updated_by: auth\.user\.id/)
  assert.match(reportsRoute, /submitAdCampaignReport\(request, params\.id\)/)

  assert.doesNotMatch(deliveriesRoute, /auth\.getUser\(\)/)
  assert.match(deliveriesRoute, /create_fair_ad_delivery/)
  assert.match(deliveriesRoute, /monetization_ad_settings/)
  assert.doesNotMatch(legacyDeliveryRoute, /auth\.getUser\(\)/)
  assert.match(legacyDeliveryRoute, /record_ad_impression/)
  assert.doesNotMatch(impressionsRoute, /auth\.getUser\(\)/)
  assert.match(impressionsRoute, /record_ad_impression/)
  assert.match(legacyClickRoute, /auth\.getUser\(\)/)
  assert.match(legacyClickRoute, /isMissingOptionalAdSession/)
  assert.match(legacyClickRoute, /canManageCampaignOwner/)
  assert.match(legacyClickRoute, /Campaign owners and managers cannot bill clicks/)
  assert.match(clicksRoute, /auth\.getUser\(\)/)
  assert.doesNotMatch(clicksRoute, /authError\s*\|\|\s*!user/)
  assert.match(clicksRoute, /if \(authError && !isMissingOptionalAdSession\(authError\)\)/)
  assert.match(clicksRoute, /campaign\.created_by === userId/)
  assert.match(clicksRoute, /record_ad_click/)
  assert.match(clicksRoute, /canManageCampaignOwner/)
  assert.match(clicksRoute, /resolveAdDestination/)
  assert.doesNotMatch(clicksRoute, /p_amount_cents|billableCents:\s*parsed/)
})

test('singular and plural campaign-report routes share the owner-aware handler', async () => {
  const [handler, pluralRoute, singularRoute] = await Promise.all([
    apiFile('lib/ads/reports.ts'),
    apiFile('app/api/ads/campaigns/[id]/reports/route.ts'),
    apiFile('app/api/ads/campaigns/[id]/report/route.ts'),
  ])

  assert.match(handler, /\.in\('status', \['active', 'paused'\]\)/)
  assert.match(handler, /campaign\.created_by === user\.id/)
  assert.match(handler, /canManageCampaignOwner\(admin, user\.id, ownerType, ownerId\)/)
  assert.match(handler, /reporter_id: user\.id/)
  assert.match(pluralRoute, /submitAdCampaignReport\(request, params\.id\)/)
  assert.match(singularRoute, /submitAdCampaignReport\(request, params\.id\)/)
})

test('signature-verified Checkout completion and expiry are routed through the Ads funding reconciler', async () => {
  const stripeWebhook = await apiFile('app/api/webhooks/stripe/route.ts')
  assert.match(stripeWebhook, /import \{ FREETRUST_AD_FUNDING_TYPE, handleAdFundingCheckoutSession \} from "@\/lib\/ads\/stripe-funding"/)
  assert.match(stripeWebhook, /if \(type === FREETRUST_AD_FUNDING_TYPE\) \{[\s\S]{0,240}handleAdFundingCheckoutSession\(createAdminClient\(\), session\)/)
  assert.match(stripeWebhook, /if \(session\.metadata\?\.type === FREETRUST_AD_FUNDING_TYPE\) \{[\s\S]{0,240}handleAdFundingCheckoutSession\(createAdminClient\(\), session\)/)
})
