'use client'

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { useDirection } from '@/hooks/useDirection'

interface SearchHit {
  id: string
  type: string
  title: string
  subtitle?: string
  url: string
}

interface SearchResults {
  hits: SearchHit[]
  total: number
}

const TYPE_LABELS: Record<string, string> = {
  member: 'People',
  post: 'Posts',
  service: 'Services',
  product: 'Products',
  job: 'Jobs',
  event: 'Events',
  article: 'Articles',
  org: 'Organisations',
  organisation: 'Organisations',
  business: 'Businesses',
  community: 'Communities',
  grassroots: 'Community offers',
  rent_share: 'Rent & Share',
  external_product: 'Partner products',
  external_service: 'Partner services',
  affiliate_product: 'Affiliate products',
  affiliate_service: 'Affiliate services',
}

function typeIcon(type: string) {
  return ({
    member: '👤',
    post: '📰',
    service: '🛠',
    product: '📦',
    job: '💼',
    event: '📅',
    article: '✍️',
    org: '🏢',
    organisation: '🏢',
    business: '🏬',
    community: '👥',
    grassroots: '🌱',
    rent_share: '🏠',
    external_product: '🛍',
    external_service: '🤝',
    affiliate_product: '🛍',
    affiliate_service: '🤝',
  } as Record<string, string>)[type] ?? '🔎'
}

function typeLabel(type: string) {
  return TYPE_LABELS[type] ?? 'FreeTrust results'
}

export default function SearchBar() {
  const router = useRouter()
  const t = useTranslations('search')
  const dir = useDirection()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchHit[]>([])
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const containerRef = useRef<HTMLDivElement>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestRef = useRef<AbortController | null>(null)

  const stopSuggestions = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = null
    requestRef.current?.abort()
    requestRef.current = null
    setLoading(false)
  }, [])

  useEffect(() => {
    const handler = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        stopSuggestions()
        setOpen(false)
        setActiveIndex(-1)
      }
    }
    document.addEventListener('pointerdown', handler)
    return () => document.removeEventListener('pointerdown', handler)
  }, [stopSuggestions])

  useEffect(() => () => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    requestRef.current?.abort()
  }, [stopSuggestions])

  const doSearch = useCallback(async (value: string, signal: AbortSignal) => {
    try {
      const params = new URLSearchParams({ q: value.trim(), limit: '8', mode: 'suggest' })
      const response = await fetch(`/api/search?${params.toString()}`, { cache: 'no-store', signal })
      if (!response.ok) throw new Error('Search suggestions unavailable')
      const data = (await response.json()) as SearchResults
      if (signal.aborted) return
      setResults(Array.isArray(data.hits) ? data.hits : [])
      setActiveIndex(-1)
      setOpen(true)
    } catch {
      if (signal.aborted) return
      setResults([])
      setActiveIndex(-1)
      setOpen(true)
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [])

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value
    setQuery(value)
    setActiveIndex(-1)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    requestRef.current?.abort()

    if (value.trim().length < 2) {
      setResults([])
      setOpen(false)
      setLoading(false)
      return
    }

    setLoading(true)
    debounceRef.current = setTimeout(() => {
      const controller = new AbortController()
      requestRef.current = controller
      void doSearch(value, controller.signal)
    }, 250)
  }

  const goToResult = (hit: SearchHit) => {
    stopSuggestions()
    setOpen(false)
    setActiveIndex(-1)
    setQuery('')
    router.push(hit.url)
  }

  const goToSearchPage = (value: string) => {
    const cleanQuery = value.trim()
    if (!cleanQuery) return
    stopSuggestions()
    setOpen(false)
    setActiveIndex(-1)
    router.push(`/search?q=${encodeURIComponent(cleanQuery)}`)
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    const selected = flatResults[activeIndex]
    if (open && selected) {
      goToResult(selected)
      return
    }
    goToSearchPage(query)
  }

  const grouped = results.reduce<Record<string, SearchHit[]>>((accumulator, hit) => {
    const label = typeLabel(hit.type)
    if (!accumulator[label]) accumulator[label] = []
    accumulator[label].push(hit)
    return accumulator
  }, {})
  const flatResults = Object.values(grouped).flat()
  const activeDescendant = activeIndex >= 0 ? `freetrust-search-option-${activeIndex}` : undefined

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      stopSuggestions()
      setOpen(false)
      setActiveIndex(-1)
      return
    }
    if (!open || flatResults.length === 0) {
      if (event.key === 'ArrowDown' && results.length > 0) {
        setOpen(true)
        setActiveIndex(0)
      }
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(index => (index + 1) % flatResults.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(index => index <= 0 ? flatResults.length - 1 : index - 1)
    }
  }

  return (
    <div
      ref={containerRef}
      style={{
        position: 'fixed',
        top: '58px',
        left: 0,
        right: 0,
        background: 'var(--ft-bg)',
        borderBottom: '1px solid var(--ft-border)',
        zIndex: 90,
        padding: '8px 16px',
      }}
    >
      <div style={{ maxWidth: '600px', margin: '0 auto', position: 'relative' }}>
        <form onSubmit={handleSubmit} role="search">
          <div style={{ position: 'relative' }}>
            <span aria-hidden="true" style={{ position: 'absolute', left: dir === 'rtl' ? undefined : '12px', right: dir === 'rtl' ? '12px' : undefined, top: '50%', transform: 'translateY(-50%)', fontSize: '14px', color: 'var(--ft-text-tertiary)', pointerEvents: 'none' }}>
              {loading ? '⏳' : '🔍'}
            </span>
            <input
              type="search"
              value={query}
              onChange={handleChange}
              onFocus={() => { if (query.trim().length >= 2) setOpen(true) }}
              onKeyDown={handleKeyDown}
              placeholder={t('placeholder')}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="search"
              role="combobox"
              aria-label={t('placeholder')}
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls="freetrust-search-suggestions"
              aria-activedescendant={activeDescendant}
              aria-busy={loading}
              style={{
                width: '100%',
                minHeight: 44,
                background: 'var(--ft-surface)',
                border: '1px solid var(--ft-border-strong)',
                borderRadius: open && (results.length > 0 || loading) ? '10px 10px 0 0' : '10px',
                padding: dir === 'rtl' ? '8px 36px 8px 44px' : '8px 44px 8px 36px',
                fontSize: '16px',
                color: 'var(--ft-text)',
                outline: 'none',
                transition: 'border-color 0.2s',
                boxSizing: 'border-box',
              }}
              onFocusCapture={event => (event.target.style.borderColor = 'var(--ft-accent)')}
              onBlurCapture={event => (event.target.style.borderColor = 'var(--ft-border-strong)')}
            />
            {query && (
              <button
                type="button"
                onClick={() => { stopSuggestions(); setQuery(''); setResults([]); setOpen(false); setActiveIndex(-1) }}
                aria-label="Clear search"
                style={{ position: 'absolute', right: dir === 'rtl' ? undefined : '6px', left: dir === 'rtl' ? '6px' : undefined, top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: '0', borderRadius: 8, cursor: 'pointer', color: 'var(--ft-text-tertiary)', fontSize: '16px', lineHeight: 1, minWidth: 36, minHeight: 36, padding: '2px' }}
              >✕</button>
            )}
          </div>
        </form>

        {open && (loading || results.length > 0 || query.trim().length >= 2) && (
          <div
            id="freetrust-search-suggestions"
            role="listbox"
            aria-label="Search suggestions"
            style={{
              position: 'absolute',
              top: '100%',
              left: 0,
              right: 0,
              background: 'var(--ft-surface)',
              border: '1px solid var(--ft-border-strong)',
              borderTop: 'none',
              borderRadius: '0 0 12px 12px',
              boxShadow: '0 8px 32px rgba(0,0,0,0.24)',
              maxHeight: 'min(380px, calc(100vh - 148px))',
              overflowY: 'auto',
              zIndex: 91,
            }}
          >
            {loading && results.length === 0 ? (
              <div role="status" aria-live="polite" style={{ padding: '14px', color: 'var(--ft-text-tertiary)', fontSize: '13px' }}>
                Searching FreeTrust…
              </div>
            ) : results.length > 0 ? (
              <>
                {Object.entries(grouped).map(([label, hits]) => (
                  <div key={label} role="group" aria-label={label}>
                    <div aria-hidden="true" style={{ padding: '7px 14px 3px', fontSize: '10px', fontWeight: 700, color: 'var(--ft-text-faint)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                      {label}
                    </div>
                    {hits.map(hit => {
                      const index = flatResults.indexOf(hit)
                      const selected = index === activeIndex
                      return (
                        <Link
                          key={`${hit.type}-${hit.id}`}
                          id={`freetrust-search-option-${index}`}
                          role="option"
                          aria-selected={selected}
                          href={hit.url}
                          onClick={() => { stopSuggestions(); setOpen(false); setActiveIndex(-1); setQuery('') }}
                          onMouseEnter={() => setActiveIndex(index)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '10px',
                            minHeight: 44,
                            padding: '7px 14px',
                            textDecoration: 'none',
                            background: selected ? 'rgba(56,189,248,0.12)' : 'transparent',
                            transition: 'background 0.12s',
                          }}
                        >
                          <span aria-hidden="true" style={{ fontSize: '16px', width: '20px', textAlign: 'center', flexShrink: 0 }}>{typeIcon(hit.type)}</span>
                          <span style={{ flex: 1, minWidth: 0 }}>
                            <span style={{ display: 'block', fontSize: '13px', fontWeight: 650, color: 'var(--ft-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hit.title}</span>
                            {hit.subtitle && <span style={{ display: 'block', fontSize: '11px', color: 'var(--ft-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hit.subtitle}</span>}
                          </span>
                        </Link>
                      )
                    })}
                  </div>
                ))}

                <div style={{ borderTop: '1px solid var(--ft-border-strong)', padding: '8px 14px' }}>
                  <button
                    type="button"
                    onClick={() => goToSearchPage(query)}
                    style={{ width: '100%', background: 'transparent', border: '0', cursor: 'pointer', color: 'var(--ft-accent)', fontSize: '13px', fontWeight: 700, fontFamily: 'inherit', textAlign: dir === 'rtl' ? 'right' : 'left', minHeight: 40, padding: 0 }}
                  >
                    🔍 {t('seeAll', { query: query.trim() })}
                  </button>
                </div>
              </>
            ) : (
              <div role="status" aria-live="polite" style={{ padding: '14px', color: 'var(--ft-text-tertiary)', fontSize: '13px', textAlign: 'center' }}>
                {t('noResults', { query: query.trim() })}
                <button
                  type="button"
                  onClick={() => goToSearchPage(query)}
                  style={{ display: 'block', width: '100%', minHeight: 44, marginTop: 8, background: 'transparent', border: '0', color: 'var(--ft-accent)', font: 'inherit', fontWeight: 700, cursor: 'pointer' }}
                >
                  {t('seeAll', { query: query.trim() })}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
