export type SearchHitType = 'product' | 'service' | 'organisation' | 'job' | 'event' | 'article'
export type SearchSort = 'relevance' | 'newest'
export type SearchFilter = 'all' | 'products' | 'services' | 'organisations' | 'jobs' | 'events' | 'articles'

export interface SearchHit {
  id: string
  type: SearchHitType
  title: string
  subtitle?: string
  snippet?: string
  url: string
  createdAt?: string | null
  thumbnailUrl?: string | null
  category?: string | null
  external?: boolean
  sourceLabel?: string | null
}

export interface SearchOptions {
  q: string
  filter: SearchFilter
  sort: SearchSort
  page: number
  limit: number
  mode: 'search' | 'suggest'
  location: string
  priceMin: number | null
  priceMax: number | null
}

export interface SearchCountSource {
  type: SearchHitType
  count: number
  exact?: boolean
  failed?: boolean
}

const ALLOWED_FILTERS = new Set<SearchFilter>([
  'all', 'products', 'services', 'organisations', 'jobs', 'events', 'articles',
])
const ALLOWED_SORTS = new Set<SearchSort>(['relevance', 'newest'])

export function normalizeSearchText(value: string, maxLength = 120): string {
  return value
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    // Keep user input from changing a PostgREST `.or()` expression or ILIKE pattern.
    .replace(/[%,()\\"'`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim()
}

function parseBoundedInteger(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null) return fallback
  if (!/^\d+$/.test(value.trim())) throw new Error('invalid_integer')
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error('integer_out_of_range')
  return parsed
}

function parseOptionalPrice(value: string | null): number | null {
  if (value === null || value.trim() === '') return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) throw new Error('invalid_price')
  return parsed
}

export function parseSearchOptions(params: URLSearchParams): SearchOptions {
  const rawFilter = (params.get('filter') ?? 'all').trim().toLowerCase() as SearchFilter
  if (!ALLOWED_FILTERS.has(rawFilter)) throw new Error('invalid_filter')

  const rawSort = (params.get('sort') ?? 'relevance').trim().toLowerCase() as SearchSort
  if (!ALLOWED_SORTS.has(rawSort)) throw new Error('invalid_sort')

  const rawMode = (params.get('mode') ?? 'search').trim().toLowerCase()
  if (rawMode !== 'search' && rawMode !== 'suggest') throw new Error('invalid_mode')
  const mode = rawMode as SearchOptions['mode']

  const priceMin = parseOptionalPrice(params.get('priceMin'))
  const priceMax = parseOptionalPrice(params.get('priceMax'))
  if (priceMin !== null && priceMax !== null && priceMin > priceMax) throw new Error('invalid_price_range')
  if ((priceMin !== null || priceMax !== null) && rawFilter !== 'products' && rawFilter !== 'services') {
    throw new Error('price_filter_requires_product_or_service')
  }

  return {
    q: normalizeSearchText(params.get('q') ?? ''),
    filter: rawFilter,
    sort: rawSort,
    page: mode === 'suggest' ? 1 : parseBoundedInteger(params.get('page'), 1, 1, 1000),
    limit: mode === 'suggest'
      ? parseBoundedInteger(params.get('limit'), 8, 1, 12)
      : parseBoundedInteger(params.get('limit'), 30, 1, 50),
    mode,
    location: normalizeSearchText(params.get('location') ?? '', 80),
    priceMin,
    priceMax,
  }
}

export function searchOr(fields: string[], value: string): string {
  const safe = normalizeSearchText(value)
  if (!safe) return ''
  const pattern = `%${safe}%`
  return fields.map((field) => `${field}.ilike.${pattern}`).join(',')
}

export function hasIndexableTrigram(value: string): boolean {
  return /[\p{L}\p{N}]{3}/u.test(normalizeSearchText(value))
}

export function externalServiceSearchExpression(query: string, location: string): string {
  const textMatches = searchOr(
    ['title', 'provider_name', 'description', 'category', 'freetrust_category_id', 'location', 'source'],
    query,
  )
  const locationMatches = searchOr(['location', 'location_label', 'city', 'country'], location)
  if (!locationMatches) return textMatches

  // Supabase/PostgREST serializes repeated `.or()` calls as duplicate `or`
  // query parameters. Use one nested expression for both required conditions.
  return `and(or(${textMatches}),or(service_type.in.(remote,both),${locationMatches}))`
}

export function fullTextSearchExpression(supplementalFields: string[], value: string): string {
  const safe = normalizeSearchText(value)
  if (!safe) return ''
  const indexed = `search_vector.wfts(english).${safe}`
  const supplemental = searchOr(supplementalFields, safe)
  return supplemental ? `${indexed},${supplemental}` : indexed
}

export function resolveSourceCount(rowCount: number, reportedCount: number | null | undefined) {
  const safeRows = Number.isFinite(rowCount) ? Math.max(0, Math.floor(rowCount)) : 0
  if (typeof reportedCount === 'number' && Number.isSafeInteger(reportedCount) && reportedCount >= safeRows) {
    return { total: reportedCount, countExact: true }
  }
  const safeReported = typeof reportedCount === 'number' && Number.isSafeInteger(reportedCount) && reportedCount >= 0
    ? reportedCount
    : 0
  return { total: Math.max(safeRows, safeReported), countExact: false }
}

export function resolveWindowedSourceCount(rowCount: number, maxWindow: number) {
  const safeRows = Number.isFinite(rowCount) ? Math.max(0, Math.floor(rowCount)) : 0
  const safeWindow = Number.isFinite(maxWindow) ? Math.max(0, Math.floor(maxWindow)) : 0
  const hasMore = safeRows > safeWindow
  return {
    total: hasMore ? safeWindow + 1 : safeRows,
    countExact: !hasMore,
  }
}

export function aggregateSearchCounts(sources: SearchCountSource[]) {
  const counts: Record<SearchHitType, number> = {
    product: 0,
    service: 0,
    organisation: 0,
    job: 0,
    event: 0,
    article: 0,
  }
  let totalExact = true

  for (const source of sources) {
    counts[source.type] += Number.isFinite(source.count) ? Math.max(0, Math.floor(source.count)) : 0
    if (source.failed || source.exact === false) totalExact = false
  }

  return {
    counts,
    total: Object.values(counts).reduce((sum, count) => sum + count, 0),
    totalExact,
  }
}

export function paginateSearchHits<T>(hits: T[], total: number, page: number, limit: number, maxWindow = 500) {
  const windowHits = hits.slice(0, Math.max(0, maxWindow))
  const offset = Math.max(0, page - 1) * Math.max(1, limit)
  const pageHits = windowHits.slice(offset, offset + Math.max(1, limit))
  return {
    hits: pageHits,
    hasMore: offset + pageHits.length < windowHits.length,
    resultWindowCapped: total > windowHits.length,
  }
}
