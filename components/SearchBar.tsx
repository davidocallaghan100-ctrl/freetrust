'use client'

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { useDirection } from '@/hooks/useDirection'

type SearchHitType = 'product' | 'service' | 'organisation' | 'job' | 'event' | 'article'
interface SearchHit {
  id: string
  type: SearchHitType
  title: string
  subtitle?: string
  url: string
  external?: boolean
  sourceLabel?: string | null
}

interface SearchResults {
  hits: SearchHit[]
  total: number
}

interface SearchBarProps {
  variant?: 'global' | 'page'
  initialQuery?: string
  onSearch?: (query: string) => void
  placeholder?: string
  homepageActions?: {
    marketplaceLabel: string
    askAgentLabel: string
    rotatingExamples: string[]
  }
}

const TYPE_LABELS: Record<SearchHitType, string> = {
  product: 'Products',
  service: 'Services',
  organisation: 'Organisations',
  job: 'Jobs',
  event: 'Events',
  article: 'Articles',
}

const TYPE_ICONS: Record<SearchHitType, string> = {
  product: '📦',
  service: '🛠',
  organisation: '🏢',
  job: '💼',
  event: '📅',
  article: '✍️',
}

export default function SearchBar({ variant = 'global', initialQuery = '', onSearch, placeholder, homepageActions }: SearchBarProps) {
  const router = useRouter()
  const t = useTranslations('search')
  const dir = useDirection()
  const [query, setQuery] = useState(initialQuery)
  const [results, setResults] = useState<SearchHit[]>([])
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [inputFocused, setInputFocused] = useState(false)
  const [reducedMotion, setReducedMotion] = useState(false)
  const [exampleIndex, setExampleIndex] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestRef = useRef<AbortController | null>(null)
  const rotatingExamples = homepageActions?.rotatingExamples ?? []

  useEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)')
    const updatePreference = () => setReducedMotion(preference.matches)
    updatePreference()
    preference.addEventListener('change', updatePreference)
    return () => preference.removeEventListener('change', updatePreference)
  }, [])

  useEffect(() => {
    if (rotatingExamples.length < 2 || inputFocused || query.trim() || reducedMotion) {
      return
    }
    const interval = window.setInterval(() => {
      setExampleIndex((index) => (index + 1) % rotatingExamples.length)
    }, 3200)
    return () => window.clearInterval(interval)
  }, [inputFocused, query, reducedMotion, rotatingExamples.length])

  const stopSuggestions = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = null
    requestRef.current?.abort()
    requestRef.current = null
    setLoading(false)
  }, [])

  useEffect(() => {
    setQuery(initialQuery)
    setResults([])
    setOpen(false)
    setActiveIndex(-1)
    stopSuggestions()
  }, [initialQuery, stopSuggestions])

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
  }, [])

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
    if (hit.external) window.location.assign(hit.url)
    else router.push(hit.url)
  }

  const goToSearchPage = (value: string) => {
    const cleanQuery = value.trim()
    if (!cleanQuery) return
    stopSuggestions()
    setQuery(cleanQuery)
    setResults([])
    setOpen(false)
    setActiveIndex(-1)
    if (onSearch) onSearch(cleanQuery)
    else router.push(`/search?q=${encodeURIComponent(cleanQuery)}`)
  }

  const grouped = results.reduce<Record<string, SearchHit[]>>((accumulator, hit) => {
    const label = TYPE_LABELS[hit.type]
    if (!accumulator[label]) accumulator[label] = []
    accumulator[label].push(hit)
    return accumulator
  }, {})
  const flatResults = Object.values(grouped).flat()
  const activeDescendant = activeIndex >= 0 ? `freetrust-search-option-${activeIndex}` : undefined
  const resolvedPlaceholder = placeholder || t('placeholder')
  const showRotatingPlaceholder = Boolean(homepageActions && !inputFocused && !query.trim() && rotatingExamples.length > 0)

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    const selected = flatResults[activeIndex]
    if (open && selected) goToResult(selected)
    else goToSearchPage(query)
  }

  const goToAgent = () => {
    const cleanQuery = query.trim()
    stopSuggestions()
    setOpen(false)
    setActiveIndex(-1)
    const params = new URLSearchParams()
    if (cleanQuery) params.set('prompt', cleanQuery)
    const suffix = params.toString()
    router.push(suffix ? `/agents?${suffix}` : '/agents')
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      stopSuggestions()
      setOpen(false)
      setActiveIndex(-1)
      return
    }
    if (event.key === 'ArrowDown' && flatResults.length > 0) {
      event.preventDefault()
      setOpen(true)
      setActiveIndex((index) => (index + 1) % flatResults.length)
    } else if (event.key === 'ArrowUp' && flatResults.length > 0) {
      event.preventDefault()
      setActiveIndex((index) => index <= 0 ? flatResults.length - 1 : index - 1)
    }
  }

  const isPageVariant = variant === 'page'

  return (
    <div
      ref={containerRef}
      style={{
        position: isPageVariant ? 'relative' : 'fixed',
        top: isPageVariant ? undefined : '58px',
        left: isPageVariant ? undefined : 0,
        right: isPageVariant ? undefined : 0,
        width: isPageVariant ? '100%' : undefined,
        background: isPageVariant ? 'transparent' : 'var(--ft-bg)',
        borderBottom: isPageVariant ? 'none' : '1px solid var(--ft-border)',
        zIndex: isPageVariant ? 1 : 90,
        padding: isPageVariant ? 0 : '8px 16px',
      }}
    >
      <div style={{ maxWidth: isPageVariant ? 700 : 600, margin: '0 auto', position: 'relative' }}>
        <form onSubmit={handleSubmit} role="search" style={{ display: isPageVariant ? 'flex' : 'block', flexDirection: homepageActions ? 'column' : undefined, alignItems: homepageActions ? 'stretch' : 'center', gap: homepageActions ? 12 : 8 }}>
          <div style={{ position: 'relative', flex: isPageVariant && !homepageActions ? 1 : undefined, minWidth: isPageVariant ? 0 : undefined }}>
            <span aria-hidden="true" style={{ position: 'absolute', left: dir === 'rtl' ? undefined : 12, right: dir === 'rtl' ? 12 : undefined, top: '50%', transform: 'translateY(-50%)', fontSize: 14, color: 'var(--ft-text-tertiary)', pointerEvents: 'none' }}>
              {loading ? '⏳' : '🔍'}
            </span>
            <input
              type="search"
              value={query}
              onChange={handleChange}
              onFocus={() => { setInputFocused(true); if (query.trim().length >= 2) setOpen(true) }}
              onBlur={() => setInputFocused(false)}
              onKeyDown={handleKeyDown}
              placeholder={showRotatingPlaceholder ? ' ' : resolvedPlaceholder}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="search"
              role="combobox"
              aria-label={resolvedPlaceholder}
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls="freetrust-search-suggestions"
              aria-activedescendant={activeDescendant}
              aria-busy={loading}
              style={{ width: '100%', minHeight: homepageActions ? 54 : 44, background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: open ? '14px 14px 0 0' : homepageActions ? 14 : 10, padding: dir === 'rtl' ? '10px 40px 10px 48px' : '10px 48px 10px 40px', fontSize: 16, color: 'var(--ft-text)', outline: 'none', boxSizing: 'border-box', boxShadow: homepageActions ? '0 8px 28px rgba(0,0,0,.16)' : undefined }}
              onFocusCapture={(event) => { event.currentTarget.style.borderColor = 'var(--ft-accent)' }}
              onBlurCapture={(event) => { event.currentTarget.style.borderColor = 'var(--ft-border-strong)' }}
            />
            {showRotatingPlaceholder && (
              <span
                key={exampleIndex}
                className="freetrust-search-placeholder"
                aria-hidden="true"
                style={{ position: 'absolute', top: '50%', left: dir === 'rtl' ? undefined : 40, right: dir === 'rtl' ? 40 : 48, transform: 'translateY(-50%)', overflow: 'hidden', color: 'var(--ft-text-tertiary)', fontSize: 14, lineHeight: 1.3, whiteSpace: 'nowrap', textOverflow: 'ellipsis', pointerEvents: 'none', animation: reducedMotion ? 'none' : 'freetrust-search-placeholder 3.2s ease both' }}
              >{rotatingExamples[exampleIndex] ?? rotatingExamples[0]}</span>
            )}
            {query && (
              <button
                type="button"
                onClick={() => { stopSuggestions(); setQuery(''); setResults([]); setOpen(false); setActiveIndex(-1) }}
                aria-label="Clear search"
                style={{ position: 'absolute', right: dir === 'rtl' ? undefined : 6, left: dir === 'rtl' ? 6 : undefined, top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 0, borderRadius: 8, cursor: 'pointer', color: 'var(--ft-text-tertiary)', fontSize: 16, minWidth: 36, minHeight: 36, padding: 2 }}
              >✕</button>
            )}
          </div>
          {isPageVariant && !homepageActions && (
            <button type="submit" style={{ minHeight: 44, flexShrink: 0, border: 0, borderRadius: 12, padding: '10px 18px', color: 'var(--ft-bg)', background: 'var(--ft-accent)', fontSize: 14, fontWeight: 800, fontFamily: 'inherit', cursor: 'pointer' }}>
              Search
            </button>
          )}
          {isPageVariant && homepageActions && (
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button type="button" onClick={() => goToSearchPage(query)} style={{ minHeight: 48, flex: '1 1 180px', border: 0, borderRadius: 12, padding: '11px 20px', color: 'var(--ft-bg)', background: 'var(--ft-accent)', fontSize: 14, fontWeight: 800, fontFamily: 'inherit', cursor: 'pointer', boxShadow: '0 8px 24px rgba(0,194,203,.22)' }}>
                {homepageActions.marketplaceLabel}
              </button>
              <button type="button" onClick={goToAgent} style={{ minHeight: 48, flex: '1 1 180px', border: '1px solid rgba(0,194,203,.55)', borderRadius: 12, padding: '11px 20px', color: 'var(--ft-text)', background: 'rgba(0,194,203,.08)', fontSize: 14, fontWeight: 800, fontFamily: 'inherit', cursor: 'pointer' }}>
                <span aria-hidden="true" style={{ marginInlineEnd: 7 }}>✦</span>{homepageActions.askAgentLabel}
              </button>
            </div>
          )}
        </form>

        {open && (loading || results.length > 0 || query.trim().length >= 2) && (
          <div id="freetrust-search-suggestions" role="listbox" aria-label="Search suggestions" style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderTop: 0, borderRadius: '0 0 12px 12px', boxShadow: '0 8px 32px rgba(0,0,0,.24)', maxHeight: 'min(380px, calc(100vh - 148px))', overflowY: 'auto', zIndex: 91 }}>
            {loading && results.length === 0 ? (
              <div role="status" aria-live="polite" style={{ padding: 14, color: 'var(--ft-text-tertiary)', fontSize: 13 }}>Searching FreeTrust and external catalogues…</div>
            ) : results.length > 0 ? (
              <>
                {Object.entries(grouped).map(([label, hits]) => (
                  <div key={label} role="group" aria-label={label}>
                    <div aria-hidden="true" style={{ padding: '7px 14px 3px', fontSize: 10, fontWeight: 700, color: 'var(--ft-text-faint)', textTransform: 'uppercase', letterSpacing: '.08em' }}>{label}</div>
                    {hits.map((hit) => {
                      const index = flatResults.indexOf(hit)
                      const contents = (
                        <>
                          <span aria-hidden="true" style={{ fontSize: 16, width: 20, textAlign: 'center', flexShrink: 0 }}>{TYPE_ICONS[hit.type]}</span>
                          <span style={{ flex: 1, minWidth: 0 }}>
                            <span style={{ display: 'block', fontSize: 13, fontWeight: 650, color: 'var(--ft-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hit.title}</span>
                            {hit.subtitle && <span style={{ display: 'block', fontSize: 11, color: 'var(--ft-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hit.subtitle}</span>}
                          </span>
                          {hit.sourceLabel && <span style={{ flexShrink: 0, fontSize: 10, color: 'var(--ft-text-tertiary)' }}>{hit.sourceLabel}</span>}
                        </>
                      )
                      const commonProps = {
                        key: `${hit.type}-${hit.id}`,
                        id: `freetrust-search-option-${index}`,
                        role: 'option' as const,
                        'aria-selected': index === activeIndex,
                        href: hit.url,
                        onClick: () => { stopSuggestions(); setOpen(false); setActiveIndex(-1); setQuery('') },
                        onMouseEnter: () => setActiveIndex(index),
                        style: { display: 'flex', alignItems: 'center', gap: 10, minHeight: 44, padding: '7px 14px', textDecoration: 'none', background: index === activeIndex ? 'rgba(56,189,248,.12)' : 'transparent' },
                      }
                      return hit.external ? (
                        <a {...commonProps} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
                          {contents}
                        </a>
                      ) : (
                        <Link {...commonProps}>
                          {contents}
                        </Link>
                      )
                    })}
                  </div>
                ))}
                <div style={{ borderTop: '1px solid var(--ft-border-strong)', padding: '8px 14px' }}>
                  <button type="button" onClick={() => goToSearchPage(query)} style={{ width: '100%', background: 'transparent', border: 0, cursor: 'pointer', color: 'var(--ft-accent)', fontSize: 13, fontWeight: 700, fontFamily: 'inherit', textAlign: dir === 'rtl' ? 'right' : 'left', minHeight: 40, padding: 0 }}>
                    🔍 {t('seeAll', { query: query.trim() })}
                  </button>
                </div>
              </>
            ) : (
              <div role="status" aria-live="polite" style={{ padding: 14, color: 'var(--ft-text-tertiary)', fontSize: 13, textAlign: 'center' }}>
                {t('noResults', { query: query.trim() })}
                <button type="button" onClick={() => goToSearchPage(query)} style={{ display: 'block', width: '100%', minHeight: 44, marginTop: 8, background: 'transparent', border: 0, color: 'var(--ft-accent)', font: 'inherit', fontWeight: 700, cursor: 'pointer' }}>
                  {t('seeAll', { query: query.trim() })}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      <style>{`@keyframes freetrust-search-placeholder { 0% { opacity: 0; transform: translateY(calc(-50% + 5px)); } 12%, 84% { opacity: 1; transform: translateY(-50%); } 100% { opacity: 0; transform: translateY(calc(-50% - 4px)); } } @media (prefers-reduced-motion: reduce) { .freetrust-search-placeholder { animation: none !important; } }`}</style>
    </div>
  )
}
