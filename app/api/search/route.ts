export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { REAL_EVENT_SOURCE_FILTER, REAL_JOB_SOURCE_FILTER } from '@/lib/dataIntegrity'
import { aggregateSearchCounts, externalServiceSearchExpression, fullTextSearchExpression, hasIndexableTrigram, paginateSearchHits, parseSearchOptions, resolveSourceCount, resolveWindowedSourceCount, searchOr, type SearchHit, type SearchHitType, type SearchOptions } from '@/lib/search/searchCore'
import { rankSearchHits } from '@/lib/search/ranking'
import { createExternalCatalogHit } from '@/lib/search/externalCatalog'

const MAX_RESULT_WINDOW = 500
type RawRow = Record<string, unknown>
type SourceResult = {
  name: string
  type: SearchHitType
  rows: RawRow[]
  total: number
  failed: boolean
  countExact?: boolean
  external?: boolean
}
type QueryResult = {
  data: RawRow[] | null
  error: { code?: string; message?: string } | null
  count?: number | null
}

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, max-age=0, must-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function cleanSnippet(value: unknown, max = 260): string | undefined {
  const raw = firstText(value)
  if (!raw) return undefined
  const cleaned = raw
    .replace(/\[\[FT_[A-Z_]+:[^\]]*\]\]/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return undefined
  return cleaned.length > max ? `${cleaned.slice(0, max).trim()}…` : cleaned
}

function safeImage(value: unknown): string | null {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null
}

function dateLabel(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

function sourceEnabled(type: SearchHitType, options: SearchOptions): boolean {
  const filterType: Record<SearchHitType, SearchOptions['filter']> = {
    product: 'products',
    service: 'services',
    organisation: 'organisations',
    job: 'jobs',
    event: 'events',
    article: 'articles',
  }
  if (options.filter !== 'all' && filterType[type] !== options.filter) return false
  // Articles do not have a location column. A location refinement only returns
  // records for which the live schema has a meaningful location field.
  if (options.location && type === 'article') return false
  return true
}

async function readSource(
  name: string,
  type: SearchHitType,
  build: () => PromiseLike<QueryResult>,
  options: SearchOptions,
  external = false,
  boundedCount = false,
): Promise<SourceResult> {
  try {
    const result = await build()
    if (result.error) {
      console.warn(`[GET /api/search] ${name} source unavailable (${result.error.code ?? 'query_error'})`)
      return { name, type, rows: [], total: 0, failed: true, external }
    }
    const rows = Array.isArray(result.data) ? result.data : []
    if (options.mode === 'suggest') return { name, type, rows, total: rows.length, failed: false, external }
    if (boundedCount) {
      return { name, type, rows, ...resolveWindowedSourceCount(rows.length, MAX_RESULT_WINDOW), failed: false, external }
    }
    return { name, type, rows, ...resolveSourceCount(rows.length, result.count), failed: false, external }
  } catch {
    console.warn(`[GET /api/search] ${name} source threw`)
    return { name, type, rows: [], total: 0, failed: true, external }
  }
}

function emptyResponse(options: SearchOptions, message: string | null = null) {
  return NextResponse.json({
    hits: [],
    total: 0,
    totalExact: true,
    query: options.q,
    filter: options.filter,
    sort: options.sort,
    message,
    page: options.page,
    limit: options.limit,
    hasMore: false,
    partial: false,
    resultWindowCapped: false,
    ...(options.mode === 'search' ? { counts: {} } : {}),
  }, { headers: NO_STORE_HEADERS })
}

function makeHit(type: SearchHitType, row: RawRow): SearchHit | null {
  const id = firstText(row.id)
  if (!id) return null

  if (type === 'product' || type === 'service') {
    const title = firstText(row.title)
    if (!title) return null
    return {
      id,
      type,
      title,
      category: firstText(row.category),
      subtitle: [firstText(row.category), firstText(row.location)].filter(Boolean).join(' · ') || undefined,
      snippet: cleanSnippet(row.description),
      url: `/${type === 'service' ? 'services' : 'products'}/${encodeURIComponent(id)}`,
      createdAt: firstText(row.created_at),
      thumbnailUrl: safeImage(row.cover_image) ?? (Array.isArray(row.images) ? safeImage(row.images[0]) : null),
    }
  }

  if (type === 'organisation') {
    const title = firstText(row.name)
    if (!title) return null
    const slug = firstText(row.slug) ?? id
    return {
      id,
      type,
      title,
      category: firstText(row.sector, row.type),
      subtitle: [firstText(row.sector, row.type), firstText(row.location)].filter(Boolean).join(' · ') || undefined,
      snippet: cleanSnippet(row.description),
      url: `/organisations/${encodeURIComponent(slug)}`,
      createdAt: firstText(row.created_at),
      thumbnailUrl: safeImage(row.cover_url) ?? safeImage(row.logo_url),
    }
  }

  if (type === 'job') {
    const title = firstText(row.title)
    if (!title) return null
    const location = firstText(row.location_label, row.location, [row.city, row.region, row.country].filter(Boolean).join(', '))
    return {
      id,
      type,
      title,
      subtitle: [firstText(row.company_name), location].filter(Boolean).join(' · ') || undefined,
      snippet: cleanSnippet(row.description),
      url: `/jobs/${encodeURIComponent(id)}`,
      createdAt: firstText(row.created_at),
      thumbnailUrl: safeImage(row.company_logo_url) ?? safeImage(row.company_logo),
    }
  }

  if (type === 'event') {
    const title = firstText(row.title)
    if (!title) return null
    const location = firstText(row.venue_name, row.location_label, [row.city, row.region, row.country].filter(Boolean).join(', '))
    return {
      id,
      type,
      title,
      category: firstText(row.category),
      subtitle: [dateLabel(row.starts_at), firstText(row.category), location].filter(Boolean).join(' · ') || undefined,
      snippet: cleanSnippet(row.description),
      url: `/events/${encodeURIComponent(id)}`,
      createdAt: firstText(row.created_at),
      thumbnailUrl: safeImage(row.cover_image_url),
    }
  }

  const title = firstText(row.title)
  if (!title) return null
  const slug = firstText(row.slug) ?? id
  return {
    id,
    type: 'article',
    title,
    subtitle: dateLabel(row.published_at ?? row.created_at) ?? undefined,
    snippet: cleanSnippet(row.excerpt),
    url: `/articles/${encodeURIComponent(slug)}`,
    createdAt: firstText(row.published_at, row.created_at),
    thumbnailUrl: safeImage(row.featured_image_url),
  }
}

export async function GET(req: NextRequest) {
  let options: SearchOptions
  try {
    options = parseSearchOptions(new URL(req.url).searchParams)
  } catch (error) {
    const code = error instanceof Error ? error.message : 'invalid_request'
    return NextResponse.json({ error: 'Invalid search request', code }, { status: 400, headers: NO_STORE_HEADERS })
  }

  if (options.q.length < 2) return emptyResponse(options)
  if (options.priceMin !== null && options.priceMax !== null && options.priceMin > options.priceMax) {
    return NextResponse.json({ error: 'priceMin cannot be greater than priceMax' }, { status: 400, headers: NO_STORE_HEADERS })
  }

  try {
    // This request-bound client uses the caller's anon/authenticated session.
    // Public source policies and the status predicates below remain in force;
    // Search never elevates access with a service-role client.
    const supabase = await createClient()
    const db = supabase as any
    const pageSize = options.mode === 'suggest' ? Math.min(4, options.limit) : MAX_RESULT_WINDOW
    const selectOptions = options.mode === 'suggest' ? undefined : { count: 'exact' as const }
    const sources: Promise<SourceResult>[] = []

    const pushSource = (name: string, type: SearchHitType, build: () => PromiseLike<QueryResult>, external = false, boundedCount = false) => {
      sources.push(readSource(name, type, build, options, external, boundedCount))
    }

    const applyText = (query: any, fields: string[]) => query.or(fullTextSearchExpression(fields, options.q))
    const applyLocation = (query: any, fields: string[]) => {
      if (!options.location) return query
      const expression = searchOr(fields, options.location)
      return expression ? query.or(expression) : query
    }
    const applyWindow = (query: any) => options.mode === 'suggest'
      ? query.limit(pageSize)
      : query.range(0, pageSize - 1)

    if (sourceEnabled('product', options)) {
      let query = db.from('listings')
        .select('id, product_type, title, description, category, location, price, price_eur, currency_code, cover_image, images, created_at, status', selectOptions)
        .eq('status', 'active')
        .in('product_type', ['digital', 'physical'])
        .order('created_at', { ascending: false })
      query = applyText(query, ['title', 'description', 'category', 'location'])
      query = applyLocation(query, ['location', 'city', 'region', 'country', 'location_label'])
      if (options.priceMin !== null) query = query.gte('price_eur', options.priceMin)
      if (options.priceMax !== null) query = query.lte('price_eur', options.priceMax)
      pushSource('products', 'product', () => applyWindow(query))

      // External product rows have no confirmed location field, so do not
      // imply city/region availability when a location refinement is active.
      if (!options.location) {
        if (hasIndexableTrigram(options.q)) {
          let externalQuery = db.from('external_product_listings')
            .select('id, title, price_eur, retailer_name, retailer_url, thumbnail, category, subcategory, source, created_at')
            .eq('source', 'serpapi')
          // Keep the scan to user-facing fields and avoid a database sort on this
          // 47k-row source; relevance/newest ordering is applied to the bounded
          // result window in memory. Fetch one extra row so counts remain honest
          // lower bounds without an expensive exact count on every search.
          externalQuery = externalQuery.or(searchOr(['title', 'retailer_name', 'category', 'subcategory'], options.q))
          if (options.priceMin !== null) externalQuery = externalQuery.gte('price_eur', options.priceMin)
          if (options.priceMax !== null) externalQuery = externalQuery.lte('price_eur', options.priceMax)
          pushSource(
            'external_products',
            'product',
            () => options.mode === 'suggest' ? externalQuery.limit(pageSize) : externalQuery.range(0, MAX_RESULT_WINDOW),
            true,
            true,
          )
        } else {
          // Substring patterns without a three-character run cannot use the
          // trigram indexes effectively. Skip this broad scan and report partial
          // results while native product listings remain searchable.
          sources.push(Promise.resolve({ name: 'external_products', type: 'product', rows: [], total: 0, failed: true, external: true }))
        }
      }
    }

    if (sourceEnabled('service', options)) {
      let query = db.from('listings')
        .select('id, product_type, title, description, category, location, price, price_eur, currency_code, cover_image, images, created_at, status', selectOptions)
        .eq('status', 'active')
        .eq('product_type', 'service')
        .order('created_at', { ascending: false })
      query = applyText(query, ['title', 'description', 'category', 'location'])
      query = applyLocation(query, ['location', 'city', 'region', 'country', 'location_label'])
      if (options.priceMin !== null) query = query.gte('price_eur', options.priceMin)
      if (options.priceMax !== null) query = query.lte('price_eur', options.priceMax)
      pushSource('services', 'service', () => applyWindow(query))

      if (options.priceMin === null && options.priceMax === null) {
        let externalQuery = db.from('external_service_listings')
          .select('id, title, provider_name, provider_url, description, category, freetrust_category_id, service_type, price_display, location, location_label, city, country, thumbnail, source, is_awin, awin_deeplink, created_at', selectOptions)
          .order('created_at', { ascending: false })
        externalQuery = externalQuery.or(externalServiceSearchExpression(options.q, options.location))
        // External services have no numeric price column. Keep price-filtered
        // results honest by returning a partial count instead of misfiltering.
        externalQuery = externalQuery.in('source', ['serpapi', 'awin'])
        pushSource('external_services', 'service', () => applyWindow(externalQuery), true)
      } else {
        sources.push(Promise.resolve({ name: 'external_services', type: 'service', rows: [], total: 0, failed: true, external: true }))
      }
    }

    if (sourceEnabled('organisation', options)) {
      let query = db.from('organisations')
        .select('id, slug, name, description, type, sector, location, logo_url, cover_url, is_verified, trust_score, members_count, created_at, status', selectOptions)
        .eq('status', 'active')
        .order('created_at', { ascending: false })
      query = applyText(query, ['name', 'description', 'type', 'sector', 'location'])
      query = applyLocation(query, ['location'])
      pushSource('organisations', 'organisation', () => applyWindow(query))
    }

    if (sourceEnabled('job', options)) {
      let query = db.from('jobs')
        .select('id, title, description, company_name, company_logo, company_logo_url, location, city, region, country, location_label, created_at, status', selectOptions)
        .eq('status', 'active')
        .or(REAL_JOB_SOURCE_FILTER)
        .order('created_at', { ascending: false })
      query = applyText(query, ['title', 'description', 'company_name', 'location', 'city', 'region', 'country', 'location_label'])
      query = applyLocation(query, ['location', 'city', 'region', 'country', 'location_label'])
      pushSource('jobs', 'job', () => applyWindow(query))
    }

    if (sourceEnabled('event', options)) {
      let query = db.from('events')
        .select('id, title, description, category, venue_name, venue_address, city, region, country, location_label, starts_at, ends_at, cover_image_url, ticket_price_eur, created_at, status', selectOptions)
        .eq('status', 'published')
        .or(REAL_EVENT_SOURCE_FILTER)
        .order('created_at', { ascending: false })
      query = applyText(query, ['title', 'description', 'category', 'venue_name', 'venue_address', 'city', 'region', 'country', 'location_label'])
      query = applyLocation(query, ['venue_name', 'venue_address', 'city', 'region', 'country', 'location_label'])
      pushSource('events', 'event', () => applyWindow(query))
    }

    if (sourceEnabled('article', options)) {
      let query = db.from('articles')
        .select('id, title, slug, excerpt, featured_image_url, published_at, created_at, status', selectOptions)
        .eq('status', 'published')
        .order('created_at', { ascending: false })
      query = applyText(query, ['title', 'excerpt'])
      pushSource('articles', 'article', () => applyWindow(query))
    }

    const sourceResults = await Promise.all(sources)
    const rowsBySource = sourceResults.flatMap((source) => source.rows.map((row) => {
      if (source.external && (source.type === 'product' || source.type === 'service')) {
        return createExternalCatalogHit(source.type, row, cleanSnippet(row.description))
      }
      return makeHit(source.type, row)
    }).filter((hit): hit is SearchHit => Boolean(hit)))
    const uniqueHits: SearchHit[] = []
    const seen = new Set<string>()
    for (const hit of rowsBySource) {
      const key = `${hit.type}:${hit.id}`
      if (seen.has(key)) continue
      seen.add(key)
      uniqueHits.push(hit)
    }

    const ranked = rankSearchHits(uniqueHits, options.q, options.sort)
    if (options.mode === 'suggest') {
      const hits = ranked.slice(0, options.limit)
      return NextResponse.json({
        hits,
        total: hits.length,
        totalExact: false,
        query: options.q,
        filter: options.filter,
        sort: options.sort,
        page: 1,
        limit: options.limit,
        hasMore: false,
        partial: sourceResults.some((source) => source.failed),
      }, { headers: NO_STORE_HEADERS })
    }

    const summary = aggregateSearchCounts(sourceResults.map((source) => ({
      type: source.type,
      count: source.total,
      exact: source.countExact,
      failed: source.failed,
    })))
    const windowCapped = sourceResults.some((source) => !source.failed && (
      source.total > source.rows.length || (source.external && source.countExact === false)
    ))
    const pageOffset = (options.page - 1) * options.limit
    if (pageOffset >= MAX_RESULT_WINDOW) {
      return NextResponse.json({
        hits: [], total: summary.total, totalExact: summary.totalExact, query: options.q,
        filter: options.filter, sort: options.sort, message: 'refine_query', page: options.page,
        limit: options.limit, hasMore: false, partial: sourceResults.some((source) => source.failed),
        resultWindowCapped: windowCapped, counts: summary.counts,
      }, { headers: NO_STORE_HEADERS })
    }

    const pageResult = paginateSearchHits(ranked, summary.total, options.page, options.limit, MAX_RESULT_WINDOW)
    const partial = sourceResults.some((source) => source.failed || source.countExact === false)
    return NextResponse.json({
      hits: pageResult.hits,
      total: summary.total,
      totalExact: summary.totalExact,
      query: options.q,
      filter: options.filter,
      sort: options.sort,
      page: options.page,
      limit: options.limit,
      hasMore: pageResult.hasMore,
      partial,
      resultWindowCapped: windowCapped || pageResult.resultWindowCapped,
      ...(partial ? { message: 'partial_results' } : {}),
      counts: summary.counts,
    }, { headers: NO_STORE_HEADERS })
  } catch (error) {
    console.error('[GET /api/search] request failed:', error instanceof Error ? error.message : 'unknown_error')
    return NextResponse.json({
      hits: [], total: 0, totalExact: false, query: options.q, filter: options.filter, sort: options.sort,
      message: 'search_failed', page: options.page, limit: options.limit, hasMore: false, partial: true,
    }, { status: 500, headers: NO_STORE_HEADERS })
  }
}
