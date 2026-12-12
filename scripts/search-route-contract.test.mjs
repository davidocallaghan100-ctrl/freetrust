import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'

const route = await readFile(new URL('../app/api/search/route.ts', import.meta.url), 'utf8')
const page = await readFile(new URL('../app/search/SearchPageClient.tsx', import.meta.url), 'utf8')
const searchBar = await readFile(new URL('../components/SearchBar.tsx', import.meta.url), 'utf8')
const trigramMigration = await readFile(new URL('../supabase/migrations/20261202195210_external_product_search_trigram_indexes.sql', import.meta.url), 'utf8')

test('search queries use only approved table sources, status filters, and request-bound Supabase access', () => {
  const tables = [...route.matchAll(/\.from\('([^']+)'\)/g)].map((match) => match[1])
  assert.deepEqual([...new Set(tables)].sort(), ['articles', 'events', 'external_product_listings', 'external_service_listings', 'jobs', 'listings', 'organisations'])
  assert.match(route, /createClient\(\)/)
  assert.doesNotMatch(route, /createAdminClient/)
  assert.match(route, /\.eq\('status', 'active'\)/)
  assert.match(route, /\.eq\('status', 'published'\)/)
  assert.match(route, /REAL_EVENT_SOURCE_FILTER/)
  assert.match(route, /REAL_JOB_SOURCE_FILTER/)
  assert.match(route, /featured_image_url/)
  assert.doesNotMatch(route, /\.eq\('visibility'/)
  assert.doesNotMatch(route, /\.from\('(profiles|feed_posts|grassroots_listings|businesses|communities|rent_share_listings|service_enquiry_leads)'\)/)
})

test('results UI exposes only the six approved categories and no profile/feed scope controls', () => {
  for (const key of ['products', 'services', 'organisations', 'jobs', 'events', 'articles']) {
    assert.match(page, new RegExp(`key: '${key}'`))
  }
  assert.doesNotMatch(page, /following|feed posts|member profiles/i)
  assert.match(page, /<SearchBar/)
  assert.match(page, /sort, page/)
})

test('product search includes the real active digital and physical listing types', () => {
  assert.match(route, /\.in\('product_type',\s*\['digital',\s*'physical'\]\)/)
  assert.doesNotMatch(route, /\.eq\('product_type',\s*'product'\)/)
})

test('external catalogues are searched with public request-bound reads and safe outbound links', () => {
  assert.match(route, /external_product_listings/)
  assert.match(route, /external_service_listings/)
  assert.match(route, /createExternalCatalogHit/)
  assert.match(route, /\.eq\('source',\s*'serpapi'\)/)
  assert.match(route, /\.in\('source',\s*\['serpapi',\s*'awin'\]\)/)
  assert.match(route, /externalQuery = externalQuery\.or\(externalServiceSearchExpression\(options\.q, options\.location\)\)/)
  assert.match(route, /externalQuery\.gte\('price_eur'/)
  assert.match(route, /external_services', type: 'service'.*failed: true/s)
  assert.match(page, /target="_blank" rel="noopener noreferrer"/)
  assert.match(page, /hit\.sourceLabel/)
})

test('large external product ILIKE searches avoid the live database sort timeout', () => {
  const start = route.indexOf("db.from('external_product_listings')")
  const end = route.indexOf("\n      }\n", start)
  assert.notEqual(start, -1)
  assert.notEqual(end, -1)
  const productQuery = route.slice(start, end)
  assert.doesNotMatch(productQuery, /\.order\(/)
  assert.doesNotMatch(productQuery, /selectOptions/)
  assert.match(productQuery, /externalQuery\.range\(0,\s*MAX_RESULT_WINDOW\)/)

  const serviceStart = route.indexOf("db.from('external_service_listings')")
  const serviceEnd = route.indexOf("externalQuery = externalQuery.in('source'", serviceStart)
  const serviceQuery = route.slice(serviceStart, serviceEnd)
  assert.notEqual(serviceStart, -1)
  assert.notEqual(serviceEnd, -1)
  assert.equal([...serviceQuery.matchAll(/externalQuery\.or\(/g)].length, 1)
  assert.match(serviceQuery, /externalServiceSearchExpression\(options\.q, options\.location\)/)
  assert.match(route, /source\.external && source\.countExact === false/)
  assert.match(route, /rankSearchHits\(uniqueHits/)
})

test('external product queries without usable trigrams skip the broad source and mark results partial', () => {
  assert.match(route, /if \(hasIndexableTrigram\(options\.q\)\)/)
  assert.match(route, /name: 'external_products', type: 'product', rows: \[\], total: 0, failed: true, external: true/)
})

test('external product trigram indexes cover each searched field and the SerpApi source predicate', () => {
  assert.match(trigramMigration, /CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions/i)
  for (const field of ['title', 'retailer_name', 'category', 'subcategory']) {
    assert.match(trigramMigration, new RegExp(`ON public\\.external_product_listings USING gin \\(${field} extensions\\.gin_trgm_ops\\)`, 'i'))
  }
  assert.equal([...trigramMigration.matchAll(/WHERE source = 'serpapi'/gi)].length, 4)
  assert.equal([...trigramMigration.matchAll(/CREATE INDEX IF NOT EXISTS/gi)].length, 4)
})

test('search result cards and long snippets stay within a narrow viewport', () => {
  assert.match(page, /\.ft-search-result-list\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s)
  assert.match(page, /\.ft-search-result\s*\{[^}]*min-width:\s*0/)
  assert.match(page, /\.ft-search-result h2,\s*\.ft-search-result__subtitle,\s*\.ft-search-result__snippet\s*\{[^}]*overflow-wrap:\s*anywhere/s)
})

test('homepage Marketplace action opens full results and Agent action supports an empty prompt', () => {
  assert.match(searchBar, /onClick=\{\(\) => goToSearchPage\(query\)\}/)
  assert.match(searchBar, /router\.push\(suffix \? `\/agents\?\$\{suffix\}` : '\/agents'\)/)
  assert.doesNotMatch(searchBar, /disabled=\{!query\.trim\(\)\}/)
  assert.match(searchBar, /aria-label=\{resolvedPlaceholder\}/)
  assert.match(searchBar, /prefers-reduced-motion: reduce/)
})

test('every homepage locale includes localized rotating search examples and the FreeTrust Agent action', async () => {
  const localeFiles = (await readdir(new URL('../messages/', import.meta.url))).filter((file) => file.endsWith('.json'))
  assert.equal(localeFiles.length, 20)
  for (const file of localeFiles) {
    const messages = JSON.parse(await readFile(new URL(`../messages/${file}`, import.meta.url), 'utf8'))
    assert.equal(messages.landing.searchPanel.rotatingExamples.length, 3, `${file} should have three rotating examples`)
    assert.ok(messages.landing.searchPanel.rotatingExamples.every((example) => typeof example === 'string' && example.length > 0), `${file} examples should be strings`)
    assert.ok(messages.landing.searchPanel.askAgent.includes('FreeTrust'), `${file} Agent action should identify FreeTrust`)
  }
})
