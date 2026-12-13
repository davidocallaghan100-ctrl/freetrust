'use client'

import { useEffect, useState, type FormEvent } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import SearchBar from '@/components/SearchBar'
import type { SearchFilter, SearchHitType, SearchSort } from '@/lib/search/searchCore'

interface SearchHit {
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

interface SearchResponse {
  hits: SearchHit[]
  total: number
  totalExact?: boolean
  query: string
  filter?: SearchFilter
  sort?: SearchSort
  page?: number
  limit?: number
  hasMore?: boolean
  partial?: boolean
  resultWindowCapped?: boolean
  message?: string | null
  counts?: Partial<Record<SearchHitType, number>>
}

const FILTERS: { key: SearchFilter; label: string; icon: string; countKey?: SearchHitType }[] = [
  { key: 'all', label: 'All', icon: '⌕' },
  { key: 'products', label: 'Products', icon: '📦', countKey: 'product' },
  { key: 'services', label: 'Services', icon: '🛠', countKey: 'service' },
  { key: 'organisations', label: 'Organisations', icon: '🏢', countKey: 'organisation' },
  { key: 'jobs', label: 'Jobs', icon: '💼', countKey: 'job' },
  { key: 'events', label: 'Events', icon: '📅', countKey: 'event' },
  { key: 'articles', label: 'Articles', icon: '✍️', countKey: 'article' },
]

const TYPE_LABELS: Record<SearchHitType, string> = {
  product: 'Product',
  service: 'Service',
  organisation: 'Organisation',
  job: 'Job',
  event: 'Event',
  article: 'Article',
}

const TYPE_ICONS: Record<SearchHitType, string> = {
  product: '📦',
  service: '🛠',
  organisation: '🏢',
  job: '💼',
  event: '📅',
  article: '✍️',
}

function normaliseFilter(value: string | null): SearchFilter {
  return FILTERS.some((filter) => filter.key === value) ? value as SearchFilter : 'all'
}

function normaliseSort(value: string | null): SearchSort {
  return value === 'newest' ? 'newest' : 'relevance'
}

function normalisePage(value: string | null): number {
  const parsed = Number(value ?? 1)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 1000 ? parsed : 1
}

function formatDate(value?: string | null): string | null {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime())
    ? parsed.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
    : null
}

function Highlight({ text, query }: { text?: string | null; query: string }) {
  if (!text || !query.trim()) return text ? <>{text}</> : null
  const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp(`(${escaped})`, 'ig'))
  return <>{parts.map((part, index) => part.toLowerCase() === query.trim().toLowerCase()
    ? <mark className="ft-search-mark" key={index}>{part}</mark>
    : <span key={index}>{part}</span>)}</>
}

function SearchResultCard({ hit, query }: { hit: SearchHit; query: string }) {
  const date = formatDate(hit.createdAt)
  const content = (
    <>
      <div className="ft-search-result__copy">
        <div className="ft-search-result__meta">
          <span className={`ft-search-type ft-search-type--${hit.type}`}>
            <span aria-hidden="true">{TYPE_ICONS[hit.type]}</span>{TYPE_LABELS[hit.type]}
          </span>
          {hit.sourceLabel && <span className="ft-search-result__source">{hit.sourceLabel}</span>}
          {hit.category && <span>{hit.category}</span>}
          {date && <time dateTime={hit.createdAt ?? undefined}>{date}</time>}
        </div>
        <h2><Highlight text={hit.title} query={query} /></h2>
        {hit.subtitle && <p className="ft-search-result__subtitle"><Highlight text={hit.subtitle} query={query} /></p>}
        {hit.snippet && <p className="ft-search-result__snippet"><Highlight text={hit.snippet} query={query} /></p>}
        <span className="ft-search-result__open">{hit.external ? `Visit ${hit.sourceLabel?.toLowerCase() ?? 'external listing'}` : `View ${TYPE_LABELS[hit.type].toLowerCase()}`} <span aria-hidden="true">→</span></span>
      </div>
      {hit.thumbnailUrl && (
        <img
          className="ft-search-result__image"
          src={hit.thumbnailUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
        />
      )}
    </>
  )
  return hit.external
    ? <a href={hit.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="ft-search-result">{content}</a>
    : <Link href={hit.url} className="ft-search-result">{content}</Link>
}

export default function SearchPageClient() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const query = searchParams.get('q') ?? ''
  const filter = normaliseFilter(searchParams.get('filter'))
  const sort = normaliseSort(searchParams.get('sort'))
  const location = searchParams.get('location') ?? ''
  const page = normalisePage(searchParams.get('page'))

  const [locationDraft, setLocationDraft] = useState(location)
  const [data, setData] = useState<SearchResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => setLocationDraft(location), [location])

  useEffect(() => {
    const cleanQuery = query.trim()
    if (cleanQuery.length < 2) {
      setData(null)
      setFailed(false)
      setLoading(false)
      return
    }

    const controller = new AbortController()
    const params = new URLSearchParams({ q: cleanQuery, filter, sort, page: String(page), limit: '30' })
    if (location.trim()) params.set('location', location.trim())

    setLoading(true)
    setFailed(false)
    setData(null)

    void fetch(`/api/search?${params.toString()}`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        const result = await response.json() as SearchResponse
        if (!response.ok) throw new Error(result.message ?? 'search_failed')
        if (!controller.signal.aborted) setData(result)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
  }, [query, filter, sort, location, page])

  const pushSearch = (nextQuery: string, nextFilter: SearchFilter, nextSort: SearchSort, nextLocation: string, nextPage = 1) => {
    const params = new URLSearchParams()
    if (nextQuery.trim()) params.set('q', nextQuery.trim())
    if (nextFilter !== 'all') params.set('filter', nextFilter)
    if (nextSort !== 'relevance') params.set('sort', nextSort)
    if (nextLocation.trim()) params.set('location', nextLocation.trim())
    if (nextPage > 1) params.set('page', String(nextPage))
    const suffix = params.toString()
    router.push(suffix ? `/search?${suffix}` : '/search', { scroll: false })
  }

  const applyLocation = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    pushSearch(query, filter, sort, locationDraft, 1)
  }

  const currentCount = (key: SearchFilter) => {
    if (!data) return null
    if (key === 'all') return data.total
    const type = FILTERS.find((item) => item.key === key)?.countKey
    return type ? data.counts?.[type] ?? 0 : null
  }

  const summaryLabel = data
    ? `${data.totalExact === false ? 'At least ' : ''}${data.total.toLocaleString()} result${data.total === 1 ? '' : 's'}`
    : ''

  return (
    <div className="ft-search-page">
      <header className="ft-search-hero">
        <div className="ft-search-hero__inner">
          <div className="ft-search-eyebrow"><span aria-hidden="true">✦</span> TRUSTED DISCOVERY</div>
          <h1>Find what you&apos;re looking for.</h1>
          <p>Search FreeTrust products, services, organisations, jobs, events and articles, plus external retailer and provider listings.</p>
          <div className="ft-search-hero__bar">
            <SearchBar
              variant="page"
              initialQuery={query}
              onSearch={(nextQuery) => pushSearch(nextQuery, filter, sort, location, 1)}
            />
          </div>
        </div>
        <div className="ft-search-hero__arcs" aria-hidden="true"><span /><span /></div>
      </header>

      <main className="ft-search-content">
        <section className="ft-search-controls" aria-label="Search filters">
          <nav className="ft-search-filters" aria-label="Search categories">
            {FILTERS.map((item) => {
              const count = currentCount(item.key)
              const countLabel = count !== null && count !== undefined
                ? `${data?.totalExact === false ? ' ≥' : ' '}${count.toLocaleString()}`
                : ''
              return (
                <button
                  type="button"
                  key={item.key}
                  className={`ft-search-filter${filter === item.key ? ' is-active' : ''}`}
                  aria-pressed={filter === item.key}
                  onClick={() => pushSearch(query, item.key, sort, location, 1)}
                >
                  <span aria-hidden="true">{item.icon}</span>{item.label}{countLabel && <span className="ft-search-filter__count">{countLabel}</span>}
                </button>
              )
            })}
          </nav>

          <div className="ft-search-refinements">
            <div className="ft-search-sort" role="group" aria-label="Sort search results">
              <span aria-hidden="true">↕</span>
              <button type="button" aria-pressed={sort === 'relevance'} onClick={() => pushSearch(query, filter, 'relevance', location, 1)}>Most relevant</button>
              <span className="ft-search-sort__divider" aria-hidden="true">|</span>
              <button type="button" aria-pressed={sort === 'newest'} onClick={() => pushSearch(query, filter, 'newest', location, 1)}>Newest</button>
            </div>

            <form className="ft-search-location" onSubmit={applyLocation} role="search">
              <label htmlFor="ft-search-location-input"><span aria-hidden="true">⌖</span><span className="ft-search-location__label">Location</span></label>
              <input
                id="ft-search-location-input"
                type="search"
                value={locationDraft}
                onChange={(event) => setLocationDraft(event.target.value)}
                placeholder="City or region"
                autoComplete="off"
                aria-label="Filter results by location"
              />
              <button type="submit" aria-label="Apply location filter">Apply</button>
              {location && <button type="button" className="ft-search-location__clear" onClick={() => { setLocationDraft(''); pushSearch(query, filter, sort, '', 1) }}>Clear</button>}
            </form>
          </div>
          {location && <p className="ft-search-filter-note">{filter === 'articles' ? 'Articles do not have a confirmed location field, so this location filter will return no article matches.' : 'Location is applied only where a source has confirmed location data; external product listings and articles without location data are omitted.'}</p>}
        </section>

        <section className="ft-search-results" aria-label="Search results" aria-live="polite">
          {query.trim().length < 2 ? (
            <div className="ft-search-empty">
              <span aria-hidden="true">⌕</span>
              <h2>Start with a search</h2>
              <p>Use a couple of words to explore verified FreeTrust listings and published content.</p>
            </div>
          ) : loading ? (
            <div className="ft-search-skeletons" role="status" aria-label="Searching FreeTrust and external catalogues">
              {[0, 1, 2].map((item) => <div key={item} className="ft-search-skeleton" />)}
            </div>
          ) : failed ? (
            <div className="ft-search-empty ft-search-empty--error">
              <span aria-hidden="true">!</span>
              <h2>Search is temporarily unavailable</h2>
              <p>Your search could not be completed. Please try again in a moment.</p>
              <button type="button" onClick={() => pushSearch(query, filter, sort, location, page)}>Try again</button>
            </div>
          ) : data ? (
            <>
              <div className="ft-search-results__heading">
                <div>
                  <p className="ft-search-results__eyebrow">{filter === 'all' ? 'FreeTrust discovery' : FILTERS.find((item) => item.key === filter)?.label}</p>
                  <h2>{summaryLabel} <span>for</span> &ldquo;{query.trim()}&rdquo;</h2>
                  {data.partial && <p className="ft-search-partial">Some sources are only partially counted or unavailable, so results may be incomplete.</p>}
                </div>
                {data.resultWindowCapped && <span className="ft-search-cap-note">Large result set · refine your search for more</span>}
              </div>

              {data.message === 'refine_query' && (
                <div className="ft-search-notice" role="status">This search has reached its result window. Add a category or location to narrow it down.</div>
              )}

              {data.hits.length > 0 ? (
                <div className="ft-search-result-list">
                  {data.hits.map((hit) => <SearchResultCard key={`${hit.type}-${hit.id}`} hit={hit} query={query} />)}
                </div>
              ) : (
                <div className="ft-search-empty">
                  <span aria-hidden="true">⌕</span>
                  <h2>No results for &ldquo;{query.trim()}&rdquo;</h2>
                  <p>Try a different phrase, broaden the location, or choose another category.</p>
                </div>
              )}

              {(page > 1 || data.hasMore) && (
                <nav className="ft-search-pagination" aria-label="Search result pages">
                  <button type="button" disabled={page <= 1} onClick={() => pushSearch(query, filter, sort, location, Math.max(1, page - 1))}>← Previous</button>
                  <span>Page {page}</span>
                  <button type="button" disabled={!data.hasMore} onClick={() => pushSearch(query, filter, sort, location, page + 1)}>Next →</button>
                </nav>
              )}
            </>
          ) : null}
        </section>
      </main>

      <style jsx global>{`
        .ft-search-loading-page { min-height: 70vh; background: var(--ft-bg); }
        .ft-search-page { min-height: calc(100vh - 58px); background: var(--ft-bg); color: var(--ft-text); padding-bottom: 28px; }
        .ft-search-hero { position: relative; overflow: hidden; isolation: isolate; padding: clamp(34px, 6vw, 72px) 22px 42px; background: radial-gradient(ellipse at 76% 36%, rgba(0,194,203,.18), transparent 34%), linear-gradient(135deg, #091321 0%, #0b1728 54%, #08111e 100%); border-bottom: 1px solid rgba(127,247,255,.14); }
        .ft-search-hero__inner { position: relative; z-index: 2; width: min(100%, 900px); margin: 0 auto; }
        .ft-search-eyebrow { display: inline-flex; align-items: center; gap: 8px; color: #79f3ef; font-size: 11px; font-weight: 900; letter-spacing: .14em; }
        .ft-search-hero h1 { max-width: 760px; margin: 14px 0 10px; color: #f8fafc; font-size: clamp(34px, 5.4vw, 64px); line-height: .99; letter-spacing: -.055em; }
        .ft-search-hero p { max-width: 700px; margin: 0; color: #aab8ca; font-size: clamp(15px, 1.7vw, 19px); line-height: 1.55; }
        .ft-search-hero__bar { max-width: 740px; margin-top: 28px; }
        .ft-search-hero__arcs { position: absolute; z-index: 1; left: 22%; right: -13%; bottom: -190px; height: 270px; pointer-events: none; }
        .ft-search-hero__arcs span { position: absolute; inset: 0; border: 1px solid rgba(0,210,215,.4); border-radius: 50%; transform: rotate(-3deg); box-shadow: 0 -10px 30px rgba(0,194,203,.08); }
        .ft-search-hero__arcs span + span { inset: 36px -28px -34px; border-color: rgba(0,210,215,.2); }
        .ft-search-content { width: min(100%, 1000px); margin: 0 auto; padding: 26px clamp(14px, 3vw, 30px) 68px; }
        .ft-search-controls { padding-bottom: 18px; border-bottom: 1px solid var(--ft-border-strong); }
        .ft-search-filters { display: flex; gap: 8px; overflow-x: auto; padding: 2px 0 12px; scrollbar-width: thin; scrollbar-color: var(--ft-border-strong) transparent; }
        .ft-search-filter { display: inline-flex; align-items: center; justify-content: center; gap: 7px; flex: 0 0 auto; min-height: 44px; padding: 8px 14px; border: 1px solid var(--ft-border-strong); border-radius: 999px; color: var(--ft-text-secondary); background: transparent; font-size: 13px; font-weight: 750; white-space: nowrap; transition: color .15s ease, background .15s ease, border-color .15s ease; }
        .ft-search-filter:hover { color: var(--ft-text); border-color: rgba(0,194,203,.6); }
        .ft-search-filter.is-active { color: #04131c; background: linear-gradient(110deg, #25d3d3, #00b8c5); border-color: transparent; box-shadow: 0 8px 22px rgba(0,194,203,.17); }
        .ft-search-filter__count { color: inherit; opacity: .78; font-size: 11px; font-weight: 850; }
        .ft-search-refinements { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px 20px; }
        .ft-search-sort { display: flex; align-items: center; gap: 10px; color: var(--ft-text-tertiary); font-size: 13px; }
        .ft-search-sort button { min-height: 44px; padding: 7px 4px; border-radius: 8px; color: var(--ft-text-secondary); font-size: 13px; font-weight: 700; }
        .ft-search-sort button[aria-pressed="true"] { color: var(--ft-text); }
        .ft-search-sort__divider { color: var(--ft-border-strong); }
        .ft-search-location { display: flex; align-items: center; gap: 8px; min-height: 40px; }
        .ft-search-location label { display: inline-flex; align-items: center; gap: 6px; color: var(--ft-text-secondary); font-size: 13px; font-weight: 750; }
        .ft-search-location label > span:first-child { color: #43d7d3; font-size: 18px; }
        .ft-search-location input { width: min(210px, 35vw); min-width: 100px; height: 44px; box-sizing: border-box; border: 1px solid var(--ft-border-strong); border-radius: 10px; background: var(--ft-surface); color: var(--ft-text); padding: 7px 10px; font-size: 16px; outline: none; }
        .ft-search-location input:focus { border-color: #15c6cb; box-shadow: 0 0 0 3px rgba(0,194,203,.12); }
        .ft-search-location button { min-height: 44px; padding: 0 12px; border-radius: 10px; color: #04131c; background: #27d1d1; font-size: 12px; font-weight: 850; }
        .ft-search-location button.ft-search-location__clear { min-height: 44px; color: var(--ft-text-secondary); background: transparent; padding: 0 4px; }
        .ft-search-filter-note { margin: 10px 0 0; color: var(--ft-text-tertiary); font-size: 12px; }
        .ft-search-results { padding-top: 22px; }
        .ft-search-results__heading { display: flex; align-items: end; justify-content: space-between; flex-wrap: wrap; gap: 10px 20px; margin-bottom: 18px; }
        .ft-search-results__eyebrow { margin: 0 0 4px; color: #30caca; font-size: 11px; font-weight: 850; letter-spacing: .1em; text-transform: uppercase; }
        .ft-search-results__heading h2 { margin: 0; color: var(--ft-text); font-size: clamp(19px, 2.5vw, 24px); line-height: 1.35; letter-spacing: -.025em; overflow-wrap: anywhere; }
        .ft-search-results__heading h2 span { color: var(--ft-text-tertiary); font-weight: 500; }
        .ft-search-partial { margin: 6px 0 0; color: #fbbf24; font-size: 12px; }
        .ft-search-cap-note { color: var(--ft-text-tertiary); font-size: 12px; }
        .ft-search-notice { margin-bottom: 16px; border: 1px solid rgba(245,158,11,.25); border-radius: 12px; background: rgba(245,158,11,.07); padding: 12px 14px; color: #fcd34d; font-size: 13px; }
        .ft-search-result-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
        .ft-search-result { display: flex; align-items: stretch; justify-content: space-between; gap: 18px; width: 100%; min-width: 0; max-width: 100%; min-height: 138px; border: 1px solid var(--ft-border-strong); border-radius: 18px; background: linear-gradient(145deg, var(--ft-surface), color-mix(in srgb, var(--ft-surface) 76%, #0b2031)); padding: 17px; color: inherit; transition: transform .16s ease, border-color .16s ease, box-shadow .16s ease; }
        .ft-search-result:hover { transform: translateY(-2px); border-color: rgba(0,194,203,.5); box-shadow: 0 16px 36px rgba(0,0,0,.18); }
        .ft-search-result__copy { display: flex; flex-direction: column; align-items: flex-start; min-width: 0; flex: 1; }
        .ft-search-result__meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; color: var(--ft-text-tertiary); font-size: 11px; }
        .ft-search-type { display: inline-flex; align-items: center; gap: 5px; border-radius: 999px; background: rgba(0,194,203,.11); color: #65e4e1; padding: 4px 8px; font-weight: 800; }
        .ft-search-type--product { color: #67e8f9; background: rgba(34,211,238,.1); }
        .ft-search-type--service { color: #6ee7b7; background: rgba(52,211,153,.1); }
        .ft-search-type--organisation { color: #c4b5fd; background: rgba(167,139,250,.12); }
        .ft-search-type--job { color: #93c5fd; background: rgba(96,165,250,.12); }
        .ft-search-type--event { color: #fbbf24; background: rgba(251,191,36,.1); }
        .ft-search-type--article { color: #f9a8d4; background: rgba(244,114,182,.1); }
        .ft-search-result__source { border: 1px solid rgba(148,163,184,.24); border-radius: 999px; padding: 3px 7px; color: var(--ft-text-secondary); background: rgba(148,163,184,.08); font-size: 10px; font-weight: 750; }
        .ft-search-result h2 { margin: 10px 0 3px; color: var(--ft-text); font-size: 19px; line-height: 1.25; letter-spacing: -.02em; }
        .ft-search-result__subtitle, .ft-search-result__snippet { max-width: 700px; margin: 2px 0 0; color: var(--ft-text-secondary); font-size: 13px; line-height: 1.5; }
        .ft-search-result h2, .ft-search-result__subtitle, .ft-search-result__snippet { overflow-wrap: anywhere; }
        .ft-search-result__snippet { margin-top: 5px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .ft-search-result__open { display: inline-flex; gap: 6px; align-items: center; margin-top: auto; padding-top: 10px; color: #39d1d0; font-size: 12px; font-weight: 850; }
        .ft-search-result__image { width: 136px; min-width: 136px; min-height: 104px; align-self: center; aspect-ratio: 4 / 3; border-radius: 12px; background: var(--ft-bg); object-fit: cover; }
        .ft-search-mark { border-radius: 3px; background: rgba(20,184,166,.23); color: #99f6e4; font-weight: 800; padding: 0 2px; }
        .ft-search-empty { display: grid; justify-items: center; gap: 8px; border: 1px dashed var(--ft-border-strong); border-radius: 18px; padding: 52px 18px; text-align: center; }
        .ft-search-empty > span { display: grid; place-items: center; width: 46px; height: 46px; border: 1px solid rgba(0,194,203,.25); border-radius: 15px; background: rgba(0,194,203,.08); color: #53dcda; font-size: 28px; }
        .ft-search-empty h2 { margin: 4px 0 0; color: var(--ft-text); font-size: 19px; }
        .ft-search-empty p { max-width: 480px; margin: 0; color: var(--ft-text-secondary); font-size: 14px; }
        .ft-search-empty--error > span { color: #fca5a5; border-color: rgba(248,113,113,.25); background: rgba(248,113,113,.08); }
        .ft-search-empty--error button { margin-top: 8px; min-height: 42px; padding: 0 18px; border-radius: 999px; background: #27d1d1; color: #04131c; font-weight: 850; }
        .ft-search-skeletons { display: grid; gap: 12px; }
        .ft-search-skeleton { min-height: 138px; border: 1px solid var(--ft-border-strong); border-radius: 18px; background: linear-gradient(100deg, var(--ft-surface), color-mix(in srgb, var(--ft-surface) 72%, #243c4e), var(--ft-surface)); background-size: 220% 100%; animation: ft-search-shimmer 1.3s ease-in-out infinite; }
        @keyframes ft-search-shimmer { to { background-position: -220% 0; } }
        .ft-search-pagination { display: flex; align-items: center; justify-content: center; gap: 18px; margin: 22px 0 4px; color: var(--ft-text-secondary); font-size: 13px; }
        .ft-search-pagination button { min-height: 42px; padding: 0 15px; border: 1px solid var(--ft-border-strong); border-radius: 999px; color: var(--ft-text); background: var(--ft-surface); font-size: 13px; font-weight: 750; }
        .ft-search-pagination button:disabled { opacity: .45; cursor: not-allowed; }
        @media (max-width: 640px) {
          .ft-search-hero { padding: 31px 17px 32px; }
          .ft-search-content { padding: 18px 12px 54px; }
          .ft-search-refinements { align-items: stretch; }
          .ft-search-location { width: 100%; flex-wrap: wrap; }
          .ft-search-location input { flex: 1; width: auto; }
          .ft-search-result { min-height: 0; gap: 12px; padding: 14px; border-radius: 15px; }
          .ft-search-result h2 { font-size: 17px; }
          .ft-search-result__image { width: 92px; min-width: 92px; min-height: 86px; aspect-ratio: 1; }
          .ft-search-result__snippet { font-size: 12px; }
          .ft-search-empty { padding: 42px 16px; }
          .ft-search-pagination { gap: 10px; }
          .ft-search-pagination button { padding: 0 12px; }
        }
        [data-theme="light"] .ft-search-hero { background: radial-gradient(ellipse at 76% 36%, rgba(2,132,199,.09), transparent 34%), linear-gradient(135deg,#eff6ff 0%,#fff 54%,#f8fafc 100%); border-bottom-color: #dbeafe; }
        [data-theme="light"] .ft-search-hero__arcs span { border-color: rgba(2,132,199,.24); box-shadow: 0 -10px 30px rgba(2,132,199,.06); }
        [data-theme="light"] .ft-search-hero__arcs span + span { border-color: rgba(2,132,199,.14); }
        [data-theme="light"] .ft-search-eyebrow,
        [data-theme="light"] .ft-search-results__eyebrow,
        [data-theme="light"] .ft-search-location label > span:first-child { color: var(--ft-accent); }
        [data-theme="light"] .ft-search-hero h1 { color: var(--ft-text); }
        [data-theme="light"] .ft-search-hero p { color: var(--ft-text-secondary); }
        [data-theme="light"] .ft-search-filter:hover { border-color: #93c5fd; }
        [data-theme="light"] .ft-search-filter.is-active { color: #fff; background: var(--ft-action-gradient); box-shadow: 0 8px 22px rgba(2,132,199,.16); }
        [data-theme="light"] .ft-search-location input:focus { border-color: var(--ft-accent); box-shadow: 0 0 0 3px rgba(2,132,199,.12); }
        [data-theme="light"] .ft-search-location button:not(.ft-search-location__clear) { color: #fff; background: var(--ft-action-gradient); }
        [data-theme="light"] .ft-search-partial { color: var(--ft-warning-text); }
        [data-theme="light"] .ft-search-notice { border-color: #fde68a; background: #fffbeb; color: #92400e; }
        [data-theme="light"] .ft-search-result { border-color: var(--ft-border-strong); background: var(--ft-card-bg); box-shadow: 0 8px 24px rgba(15,23,42,.035); }
        [data-theme="light"] .ft-search-result:hover { border-color: #93c5fd; box-shadow: 0 14px 30px rgba(15,23,42,.08); }
        [data-theme="light"] .ft-search-type { color: #075985; background: #e0f2fe; }
        [data-theme="light"] .ft-search-type--product { color: #075985; background: #e0f2fe; }
        [data-theme="light"] .ft-search-type--service { color: #166534; background: #dcfce7; }
        [data-theme="light"] .ft-search-type--organisation { color: #5b21b6; background: #ede9fe; }
        [data-theme="light"] .ft-search-type--job { color: #1d4ed8; background: #dbeafe; }
        [data-theme="light"] .ft-search-type--event { color: #92400e; background: #fef3c7; }
        [data-theme="light"] .ft-search-type--article { color: #9d174d; background: #fce7f3; }
        [data-theme="light"] .ft-search-result__source { border-color: var(--ft-border-strong); color: var(--ft-text-secondary); background: #f8fafc; }
        [data-theme="light"] .ft-search-result__open { color: var(--ft-accent); }
        [data-theme="light"] .ft-search-result__image { background: var(--ft-surface); }
        [data-theme="light"] .ft-search-mark { background: #ccfbf1; color: #115e59; }
        [data-theme="light"] .ft-search-empty > span { border-color: #bfdbfe; background: #eff6ff; color: var(--ft-accent); }
        [data-theme="light"] .ft-search-empty--error > span { color: var(--ft-danger-text); border-color: #fecdd3; background: #fff1f2; }
        [data-theme="light"] .ft-search-empty--error button { color: #fff; background: var(--ft-action-gradient); }
        [data-theme="light"] .ft-search-skeleton { background: linear-gradient(100deg,#f1f5f9,#e2e8f0,#f1f5f9); background-size: 220% 100%; }
        @media (prefers-reduced-motion: reduce) {
          .ft-search-result, .ft-search-skeleton { transition: none; animation: none; }
        }
      `}</style>
    </div>
  )
}
