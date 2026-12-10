import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  CJ_CANDIDATE_CATEGORIES,
  canTransitionCjCandidate,
  parseAddCandidateEvidenceInput,
  parseCandidateEvidenceReviewInput,
  parseCandidateReviewInput,
  parseCreateCandidateInput,
} from '../lib/fulfillment/cj-candidate-review.ts'

const candidateMigrationUrl = new URL('../supabase/migrations/20261130120000_cj_candidate_review_queue.sql', import.meta.url)

test('candidate categories are limited to the three approved Ireland categories', () => {
  assert.deepEqual(CJ_CANDIDATE_CATEGORIES, [
    'paper_stationery',
    'home_organisation_non_electrical',
    'home_decor_non_electrical',
  ])

  const result = parseCreateCandidateInput({ productId: 'P1', variantId: 'V1', category: 'toys' })
  assert.equal(result.ok, false)
})

test('candidate parsing trims transport whitespace but preserves CJ ID case and forces no publish fields', () => {
  const result = parseCreateCandidateInput({
    productId: '  Prod-AbC  ',
    variantId: '  Var-XyZ  ',
    variantSku: '  SKU-1  ',
    title: ' Desk organiser ',
    variantLabel: ' natural ',
    category: 'home_organisation_non_electrical',
    observedSnapshot: { displayName: 'Observed only' },
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.cjProductId, 'Prod-AbC')
  assert.equal(result.value.cjVariantId, 'Var-XyZ')
  assert.equal(result.value.cjVariantSku, 'SKU-1')
  assert.equal(result.value.category, 'home_organisation_non_electrical')
  assert.deepEqual(result.value.observedSnapshot, { displayName: 'Observed only' })

  for (const protectedFields of [
    { status: 'ready_for_private_draft' },
    { isPublic: true },
    { is_public: true },
    { published: true },
    { destinationCountryCode: 'GB' },
  ]) {
    const protectedResult = parseCreateCandidateInput({
      productId: 'P1', variantId: 'V1', category: 'paper_stationery', ...protectedFields,
    })
    assert.equal(protectedResult.ok, false)
  }
})

test('candidate evidence snapshots are bounded and object-only', () => {
  const oversized = parseCreateCandidateInput({
    productId: 'P1', variantId: 'V1', category: 'paper_stationery',
    observedSnapshot: { payload: 'x'.repeat(33000) },
  })
  assert.equal(oversized.ok, false)

  const nonObject = parseCreateCandidateInput({
    productId: 'P1', variantId: 'V1', category: 'paper_stationery', observedSnapshot: [],
  })
  assert.equal(nonObject.ok, false)
})

test('candidate review lifecycle cannot publish, auto-approve, or skip initial review', () => {
  assert.equal(canTransitionCjCandidate('new', 'in_review'), true)
  assert.equal(canTransitionCjCandidate('new', 'ready_for_private_draft'), false)
  assert.equal(canTransitionCjCandidate('in_review', 'ready_for_private_draft'), true)
  assert.equal(canTransitionCjCandidate('ready_for_private_draft', 'in_review'), true)
  assert.equal(canTransitionCjCandidate('rejected', 'in_review'), true)
  assert.equal(canTransitionCjCandidate('in_review', 'new'), false)

  const parsed = parseCandidateReviewInput({
    status: 'ready_for_private_draft',
    expectedUpdatedAt: '2026-11-30T10:11:12.123456+00:00',
    reason: 'Required evidence reviewed for private preparation only.',
    isPublic: true,
  })
  assert.equal(parsed.ok, false)

  const valid = parseCandidateReviewInput({
    status: 'in_review',
    expectedUpdatedAt: '2026-11-30T10:11:12.123456+00:00',
    reason: 'Admin has begun evidence review.',
  })
  assert.equal(valid.ok, true)
  if (valid.ok) assert.equal(valid.value.expectedUpdatedAt, '2026-11-30T10:11:12.123456+00:00')
})

test('evidence starts unreviewed and only accepts HTTPS references', () => {
  const valid = parseAddCandidateEvidenceInput({
    evidenceType: 'product_identity',
    sourceLabel: 'Observed supplier page',
    sourceUrl: 'https://supplier.example/item/1',
    summary: 'Product title and variant identifier observed on the cited page.',
  })
  assert.equal(valid.ok, true)

  for (const sourceUrl of ['http://supplier.example/item/1', 'javascript:alert(1)', 'data:text/plain,hi']) {
    const invalid = parseAddCandidateEvidenceInput({
      evidenceType: 'product_identity', sourceLabel: 'Observed page', sourceUrl,
      summary: 'A sufficiently long evidence summary.', reviewStatus: 'verified',
    })
    assert.equal(invalid.ok, false)
  }

  const invalidState = parseAddCandidateEvidenceInput({
    evidenceType: 'product_identity', sourceLabel: 'Observed page',
    summary: 'A sufficiently long evidence summary.', reviewStatus: 'verified',
  })
  assert.equal(invalidState.ok, false)
})

test('evidence review requires a reason and a precise optimistic-concurrency timestamp', () => {
  const valid = parseCandidateEvidenceReviewInput({
    reviewStatus: 'verified',
    expectedUpdatedAt: '2026-11-30T10:11:12.123456+00:00',
    reason: 'Compared against the cited manufacturer page.',
  })
  assert.equal(valid.ok, true)
  if (valid.ok) assert.equal(valid.value.expectedUpdatedAt, '2026-11-30T10:11:12.123456+00:00')

  assert.equal(parseCandidateEvidenceReviewInput({ reviewStatus: 'unreviewed', reason: 'Reset' }).ok, false)
  assert.equal(parseCandidateEvidenceReviewInput({ reviewStatus: 'verified', reason: 'Checked' }).ok, false)
})

test('migration uses private service-role reads, atomic writes, exact-ID dedupe, and no public/commerce status', async () => {
  const migration = await readFile(candidateMigrationUrl, 'utf8')
  assert.match(migration, /cj_variant_id text not null unique/i)
  assert.match(migration, /destination_country_code text not null default 'IE' check \(destination_country_code = 'IE'\)/i)
  assert.match(migration, /home_organisation_non_electrical/)
  assert.match(migration, /ready_for_private_draft/)
  assert.doesNotMatch(migration, /'published'|'active'|'public'|'checkout'|'paid'/i)
  assert.match(migration, /enable row level security/i)
  assert.match(migration, /revoke all on public\.cj_catalogue_candidate_events[\s\S]*?grant select on public\.cj_catalogue_candidate_events to service_role/i)
  assert.match(migration, /on conflict \(cj_variant_id\) do nothing/i)
  assert.match(migration, /security definer[\s\S]*?set search_path/i)
  assert.match(migration, /review_cj_catalogue_candidate_evidence/)
  assert.match(migration, /candidate_status_changed/)
  assert.match(migration, /evidence_reviewed/)
  assert.match(migration, /do not apply without separate approval/i)
  assert.doesNotMatch(migration, /CJ_API_KEY|CjDropshippingClient/i)
})

test('all candidate API routes recheck admin auth and stay disconnected from CJ provider clients', async () => {
  const routeUrls = [
    new URL('../app/api/admin/cj-catalogue/candidates/route.ts', import.meta.url),
    new URL('../app/api/admin/cj-catalogue/candidates/[id]/route.ts', import.meta.url),
    new URL('../app/api/admin/cj-catalogue/candidates/[id]/evidence/route.ts', import.meta.url),
    new URL('../app/api/admin/cj-catalogue/candidates/[id]/evidence/[evidenceId]/route.ts', import.meta.url),
  ]
  const routes = await Promise.all(routeUrls.map((url) => readFile(url, 'utf8')))
  for (const source of routes) {
    assert.match(source, /requireFreeTrustAdmin/)
    assert.match(source, /createAdminClient\(\)/)
    assert.doesNotMatch(source, /CjDropshippingClient|cj-client|CJ_API_KEY|fetch\(/i)
    assert.doesNotMatch(source, /export async function DELETE/)
    assert.ok(source.indexOf('requireFreeTrustAdmin()') < source.indexOf('createAdminClient()'))
  }
})

test('candidate review UI request bodies match the admin API contracts and detail projection', async () => {
  const [queue, createRoute, detailRoute] = await Promise.all([
    readFile(new URL('../app/admin/cj-catalogue/CjCandidateReviewQueue.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../app/api/admin/cj-catalogue/candidates/route.ts', import.meta.url), 'utf8'),
    readFile(new URL('../app/api/admin/cj-catalogue/candidates/[id]/route.ts', import.meta.url), 'utf8'),
  ])
  assert.match(queue, /payload\.candidates/)
  assert.match(queue, /payload\.total/)
  assert.match(queue, /setDetail\(payload as unknown as CandidateDetail\)/)
  assert.match(queue, /body: JSON\.stringify\(\{ status: nextStatus, expectedUpdatedAt: detail\.candidate\.updated_at, reason: candidateReason \}\)/)
  assert.match(createRoute, /candidates: data \?\? \[\][\s\S]*?total: count \?\? 0/)
  assert.match(detailRoute, /candidate: candidateResult\.data,[\s\S]*?evidence: evidenceResult\.data \?\? \[\],[\s\S]*?events: eventsResult\.data \?\? \[\]/)
})

test('candidate review UI ignores stale detail responses and blocks actions for a different selection', async () => {
  const queue = await readFile(new URL('../app/admin/cj-catalogue/CjCandidateReviewQueue.tsx', import.meta.url), 'utf8')
  assert.match(queue, /const detailRequestVersion = useRef\(0\)/)
  assert.match(queue, /const requestVersion = \+\+detailRequestVersion\.current/)
  assert.match(queue, /if \(requestVersion !== detailRequestVersion\.current\) return/)
  assert.match(queue, /detail\.candidate\.id !== selectedId/)
  assert.match(queue, /detailRequestVersion\.current \+= 1[\s\S]*?setSelectedId\(candidate\.id\)[\s\S]*?setDetail\(null\)/)
})

test('catalogue draft import uses insert-only semantics and returns conflict for an existing variant', async () => {
  const [catalogue, route] = await Promise.all([
    readFile(new URL('../lib/fulfillment/cj-catalogue.ts', import.meta.url), 'utf8'),
    readFile(new URL('../app/api/admin/cj-catalogue/import/route.ts', import.meta.url), 'utf8'),
  ])
  const importFunction = catalogue.slice(catalogue.indexOf('export async function importCjProductAsDraft'))
  assert.match(importFunction, /\.insert\(/)
  assert.doesNotMatch(importFunction, /\.upsert\(/)
  assert.match(importFunction, /error\?\.code === '23505'/)
  assert.match(route, /CjCatalogueVariantConflictError[\s\S]*?status: 409/)
})
