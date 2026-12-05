import type { SearchSort } from './searchCore'

export interface SearchRankable {
  id?: string
  title: string
  subtitle?: string | null
  snippet?: string | null
  category?: string | null
  createdAt?: string | null
  external?: boolean
}

function normalize(value: unknown): string {
  return typeof value === 'string'
    ? value.normalize('NFKC').toLocaleLowerCase().replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
    : ''
}

export function scoreSearchHit(hit: SearchRankable, query: string): number {
  const q = normalize(query)
  if (!q) return 0
  const title = normalize(hit.title)
  const subtitle = normalize(hit.subtitle)
  const snippet = normalize(hit.snippet)
  const category = normalize(hit.category)
  const tokens = Array.from(new Set(q.split(' ').filter((token) => token.length > 1)))
  const titleMatches = tokens.filter((token) => title.includes(token)).length
  let score = title === q ? 100 : title.startsWith(q) ? 70 : title.includes(q) ? 48 : 0
  score += titleMatches * 12
  score += tokens.filter((token) => subtitle.includes(token)).length * 4
  score += tokens.filter((token) => category.includes(token)).length * 5
  score += tokens.filter((token) => snippet.includes(token)).length * 2
  if (tokens.length > 0 && titleMatches === tokens.length) score += 12
  return score
}

function timestamp(value: string | null | undefined): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export function rankSearchHits<T extends SearchRankable>(hits: T[], query: string, sort: SearchSort = 'relevance'): T[] {
  return [...hits].sort((left, right) => {
    // FreeTrust's own listings are the primary result set; partner catalogues
    // supplement them but never displace them from the top of the results.
    if (Boolean(left.external) !== Boolean(right.external)) return left.external ? 1 : -1
    if (sort === 'newest') {
      const byDate = timestamp(right.createdAt) - timestamp(left.createdAt)
      if (byDate !== 0) return byDate
    }
    const byRelevance = scoreSearchHit(right, query) - scoreSearchHit(left, query)
    if (byRelevance !== 0) return byRelevance
    const byDate = timestamp(right.createdAt) - timestamp(left.createdAt)
    if (byDate !== 0) return byDate
    const byTitle = left.title.localeCompare(right.title, 'en')
    return byTitle || String(left.id ?? '').localeCompare(String(right.id ?? ''), 'en')
  })
}
