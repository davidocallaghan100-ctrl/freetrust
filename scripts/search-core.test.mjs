import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aggregateSearchCounts,
  externalServiceSearchExpression,
  fullTextSearchExpression,
  hasIndexableTrigram,
  normalizeSearchText,
  paginateSearchHits,
  parseSearchOptions,
  resolveSourceCount,
  resolveWindowedSourceCount,
  searchOr,
} from '../lib/search/searchCore.ts'

test('parses only the approved six-category search surface and bounded options', () => {
  const options = parseSearchOptions(new URLSearchParams('q=solar%20installer&filter=services&sort=newest&page=2&limit=20&location=London'))
  assert.deepEqual(options, {
    q: 'solar installer',
    filter: 'services',
    sort: 'newest',
    page: 2,
    limit: 20,
    mode: 'search',
    location: 'London',
    priceMin: null,
    priceMax: null,
  })

  for (const blocked of ['members', 'posts', 'businesses', 'rent-share', 'grassroots']) {
    assert.throws(() => parseSearchOptions(new URLSearchParams(`q=solar&filter=${blocked}`)))
  }
  assert.throws(() => parseSearchOptions(new URLSearchParams('q=solar&filter=articles&priceMin=1')))
  assert.throws(() => parseSearchOptions(new URLSearchParams('q=solar&page=0')))
  assert.throws(() => parseSearchOptions(new URLSearchParams('q=solar&sort=trending')))
})

test('normalises user text before it enters PostgREST search expressions', () => {
  assert.equal(normalizeSearchText('  A, B%  '), 'A B')
  assert.equal(searchOr(['title', 'description'], 'solar, panels'), 'title.ilike.%solar panels%,description.ilike.%solar panels%')
  assert.equal(fullTextSearchExpression(['title'], 'solar panels'), 'search_vector.wfts(english).solar panels,title.ilike.%solar panels%')
  assert.equal(searchOr(['title'], '%%%'), '')
})

test('external substring search only runs for queries with an indexable trigram', () => {
  assert.equal(hasIndexableTrigram('HP'), false)
  assert.equal(hasIndexableTrigram('a b'), false)
  assert.equal(hasIndexableTrigram('---'), false)
  assert.equal(hasIndexableTrigram('TV stand'), true)
  assert.equal(hasIndexableTrigram('café'), true)
  assert.equal(hasIndexableTrigram('ab%cd'), false)
})

test('external service text and location constraints share one nested logical filter', () => {
  const expression = externalServiceSearchExpression('bookkeeping', 'Cork')
  assert.match(expression, /^and\(or\(title\.ilike\.%bookkeeping%/)
  assert.match(expression, /\),or\(service_type\.in\.\(remote,both\),location\.ilike\.%Cork%/)
  assert.equal(externalServiceSearchExpression('bookkeeping', ''), [
    'title.ilike.%bookkeeping%',
    'provider_name.ilike.%bookkeeping%',
    'description.ilike.%bookkeeping%',
    'category.ilike.%bookkeeping%',
    'freetrust_category_id.ilike.%bookkeeping%',
    'location.ilike.%bookkeeping%',
    'source.ilike.%bookkeeping%',
  ].join(','))
})

test('search counts become lower bounds when PostgREST count metadata is absent or inconsistent', () => {
  assert.deepEqual(resolveSourceCount(4, 7), { total: 7, countExact: true })
  assert.deepEqual(resolveSourceCount(4, null), { total: 4, countExact: false })
  assert.deepEqual(resolveSourceCount(4, 2), { total: 4, countExact: false })

  assert.deepEqual(aggregateSearchCounts([
    { type: 'product', count: 4, exact: true },
    { type: 'event', count: 2, exact: false },
    { type: 'article', count: 0, failed: true },
  ]), {
    counts: { product: 4, service: 0, organisation: 0, job: 0, event: 2, article: 0 },
    total: 6,
    totalExact: false,
  })
})

test('bounded sources report exact counts below the window and a safe lower bound above it', () => {
  assert.deepEqual(resolveWindowedSourceCount(12, 500), { total: 12, countExact: true })
  assert.deepEqual(resolveWindowedSourceCount(500, 500), { total: 500, countExact: true })
  assert.deepEqual(resolveWindowedSourceCount(501, 500), { total: 501, countExact: false })
  assert.deepEqual(resolveWindowedSourceCount(900, 500), { total: 501, countExact: false })
})

test('paginates the bounded result window and signals when more results exist', () => {
  const hits = Array.from({ length: 5 }, (_, index) => `hit-${index}`)
  assert.deepEqual(paginateSearchHits(hits, 8, 2, 2, 4), {
    hits: ['hit-2', 'hit-3'],
    hasMore: false,
    resultWindowCapped: true,
  })
})
