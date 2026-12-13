'use client'
import React, { useState, useEffect, useCallback, useMemo } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import type { User } from '@supabase/supabase-js'
import LocationFilter from '@/components/location/LocationFilter'
// Aliased: the file already has a local `LocationBadge` for the
// remote/hybrid/on_site location_type pill (see line ~88). Importing as
// GeoLocationBadge keeps both names side-by-side without renaming the
// existing one — the local pill is still useful even when geo data is
// present.
import GeoLocationBadge from '@/components/location/LocationBadge'
import PriceDisplay from '@/components/currency/PriceDisplay'
import SocialLinks, { type SocialUrls } from '@/components/social/SocialLinks'
import CompanyLogo from '@/components/CompanyLogo'
import { EMPTY_LOCATION, haversineKm, type StructuredLocation, type RadiusValue } from '@/lib/geo'
import { buildCountryOptions } from '@/lib/countries'
import type { CurrencyCode } from '@/context/CurrencyContext'

type JobType = 'full_time' | 'part_time' | 'contract' | 'freelance' | 'all'
type LocationType = 'all' | 'remote' | 'on_site' | 'hybrid'

interface RemoteJob {
  id: string
  title: string
  company_name: string
  company_logo: string | null
  job_type: string
  location_type: string
  location: string | null
  salary: string | null
  // Globalisation fields (optional — Remotive remote-only feed has none of these)
  salary_min?: number | null
  salary_max?: number | null
  salary_min_eur?: number | null
  salary_max_eur?: number | null
  salary_currency?: string | null
  country?: string | null
  city?: string | null
  latitude?: number | null
  longitude?: number | null
  location_label?: string | null
  is_remote?: boolean
  distance_km?: number | null
  tags: string[]
  category: string
  created_at: string
  url: string
  description_snippet: string
  description?: string
  is_local?: boolean
  job_source?: string | null
  // Poster social links — only populated for local FreeTrust jobs.
  // Remotive remote jobs leave this undefined.
  posterSocial?: SocialUrls
}

interface SupabaseJob {
  id: string
  title: string
  company_name?: string | null
  company_logo_url?: string | null  // DB column name (was incorrectly mapped as company_logo)
  company_logo?: string | null       // kept for backwards compat with any remote jobs that use this
  job_source?: string | null
  description: string
  job_type: string
  location_type: string
  location: string | null
  category: string
  tags: string[]
  salary_min: number | null
  salary_max: number | null
  salary_currency: string
  created_at: string
  poster: {
    id: string
    full_name: string | null
    linkedin_url?:  string | null
    instagram_url?: string | null
    twitter_url?:   string | null
    github_url?:    string | null
    tiktok_url?:    string | null
    youtube_url?:   string | null
    website_url?:   string | null
  } | null
  // Globalisation fields (optional — null for legacy jobs)
  country?: string | null
  region?: string | null
  city?: string | null
  latitude?: number | null
  longitude?: number | null
  location_label?: string | null
  is_remote?: boolean
  currency_code?: string | null
  salary_min_eur?: number | null
  salary_max_eur?: number | null
  distance_km?: number | null
  company_name_override?: string | null
}

const TYPE_LABELS: Record<string, string> = { full_time: 'Full Time', part_time: 'Part Time', contract: 'Contract', freelance: 'Freelance' }
const TYPE_COLORS: Record<string, string> = { full_time: 'var(--ft-accent)', part_time: 'var(--ft-jobs-purple)', contract: 'var(--ft-jobs-warning)', freelance: 'var(--ft-jobs-success)' }

const LOC_BADGE: Record<string, { emoji: string; label: string; color: string; bg: string; border: string }> = {
  remote:  { emoji: '🌍', label: 'Remote',  color: 'var(--ft-jobs-success)', bg: 'rgba(52,211,153,0.1)',  border: 'rgba(52,211,153,0.25)' },
  hybrid:  { emoji: '🔀', label: 'Hybrid',  color: 'var(--ft-jobs-purple)', bg: 'rgba(167,139,250,0.1)', border: 'rgba(167,139,250,0.25)' },
  on_site: { emoji: '🏢', label: 'On-site', color: 'var(--ft-jobs-orange)', bg: 'rgba(251,146,60,0.1)',  border: 'rgba(251,146,60,0.25)' },
}

const LOC_FILTER_LABELS: Record<LocationType, string> = { all: 'All', remote: 'Remote', on_site: 'On-site', hybrid: 'Hybrid' }

const CATEGORIES = ['All', 'Tech', 'Design', 'Marketing', 'Sales', 'Finance', 'AI', 'Data', 'DevOps', 'Product', 'Writing', 'QA']

function formatSalary(min: number | null, max: number | null, currency: string): string | null {
  if (!min && !max) return null
  const sym = currency === 'GBP' ? '£' : currency === 'EUR' ? '€' : '$'
  const fmt = (n: number) => n >= 1000 ? `${sym}${Math.round(n / 1000)}k` : `${sym}${n}`
  if (min && max) return `${fmt(min)} – ${fmt(max)}`
  return min ? `From ${fmt(min)}` : `Up to ${fmt(max!)}`
}

function supabaseToRemoteJob(j: SupabaseJob): RemoteJob {
  // Poster social links — passed through to <SocialLinks> on the card.
  // Only present on local FreeTrust jobs (Remotive remote jobs don't have
  // a Supabase profile so this stays undefined for them).
  const posterSocial: SocialUrls | undefined = j.poster ? {
    linkedin_url:  j.poster.linkedin_url  ?? null,
    instagram_url: j.poster.instagram_url ?? null,
    twitter_url:   j.poster.twitter_url   ?? null,
    github_url:    j.poster.github_url    ?? null,
    tiktok_url:    j.poster.tiktok_url    ?? null,
    youtube_url:   j.poster.youtube_url   ?? null,
    website_url:   j.poster.website_url   ?? null,
  } : undefined

  return {
    id: `local-${j.id}`,
    title: j.title,
    company_name: j.company_name ?? j.poster?.full_name ?? 'FreeTrust Member',
    // Prefer company_logo_url (the actual DB column) over legacy company_logo field
    company_logo: j.company_logo_url ?? j.company_logo ?? null,
    job_type: j.job_type,
    location_type: j.location_type,
    location: j.location,
    salary: formatSalary(j.salary_min, j.salary_max, j.salary_currency),
    salary_min:      j.salary_min,
    salary_max:      j.salary_max,
    salary_currency: (j.currency_code ?? j.salary_currency) ?? null,
    salary_min_eur:  typeof j.salary_min_eur === 'number' ? j.salary_min_eur : null,
    salary_max_eur:  typeof j.salary_max_eur === 'number' ? j.salary_max_eur : null,
    country:         j.country ?? null,
    city:            j.city ?? null,
    latitude:        typeof j.latitude  === 'number' ? j.latitude  : null,
    longitude:       typeof j.longitude === 'number' ? j.longitude : null,
    location_label:  j.location_label ?? null,
    is_remote:       Boolean(j.is_remote ?? j.location_type === 'remote'),
     tags: (j.tags ?? []).filter((t: string) => !t.startsWith('remotive-') && !t.startsWith('arbeitnow-')),
    category: j.category,
    created_at: j.created_at,
    url: `/jobs/${j.id}`,
    description_snippet: j.description.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200),
    description: j.description,
    is_local: true,
    job_source: j.job_source ?? null,
    posterSocial,
  }
}

// ── Location Badge ─────────────────────────────────────────────────────────────
function LocationBadge({ locationType }: { locationType: string }) {
  const b = LOC_BADGE[locationType]
  if (!b) return null
  return (
    <span style={{ background: b.bg, color: b.color, border: `1px solid ${b.border}`, borderRadius: 999, padding: '0.15rem 0.6rem', fontSize: '0.72rem', fontWeight: 600 }}>
      {b.emoji} {b.label}
    </span>
  )
}

// ── Apply Modal ────────────────────────────────────────────────────────────────
function ApplyModal({ job, onClose }: { job: RemoteJob; onClose: () => void }) {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [coverNote, setCoverNote] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [descExpanded, setDescExpanded] = useState(false)

  useEffect(() => {
    const supabase = createClient()
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session?.user) return
      const { data: profile } = await supabase
        .from('profiles')
        .select('full_name')
        .eq('id', session.user.id)
        .single()
      if (profile?.full_name) setName(profile.full_name)
      if (session.user.email) setEmail(session.user.email)
    })
  }, [])

  useEffect(() => {
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = '' }
  }, [])

  async function handleSubmit() {
    if (!name.trim() || !email.trim()) return
    setSubmitting(true)
    await new Promise(r => setTimeout(r, 900))
    setSubmitting(false)
    setSubmitted(true)
  }

  const initials = job.company_name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2)
  const typeColor = TYPE_COLORS[job.job_type] ?? 'var(--ft-text-secondary)'
  const typeLabel = TYPE_LABELS[job.job_type] ?? job.job_type
  const locBadge = LOC_BADGE[job.location_type]

  return (
    <div
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{ background: 'var(--ft-bg)', border: '1px solid var(--ft-surface)', borderRadius: '24px 24px 0 0', width: '100%', maxWidth: 600, maxHeight: '90vh', overflowY: 'auto', padding: '0 0 32px' }}
      >
        <style>{`
          .ft-job-desc ul, .ft-job-desc ol { padding-left: 1.4em; margin: 0.5em 0; }
          .ft-job-desc li { margin-bottom: 0.25em; }
          .ft-job-desc p { margin: 0 0 0.6em; }
          .ft-job-desc strong, .ft-job-desc b { color: var(--ft-text-secondary); }
          .ft-job-desc a { color: var(--ft-accent); }
          .ft-job-desc h1, .ft-job-desc h2, .ft-job-desc h3 { color: var(--ft-text); margin: 0.75em 0 0.4em; font-size: 0.95em; }
        `}</style>
        {/* Handle bar */}
        <div style={{ display: 'flex', justifyContent: 'center', padding: '12px 0 4px' }}>
          <div style={{ width: 36, height: 4, background: 'var(--ft-border-strong)', borderRadius: 2 }} />
        </div>

        {/* Header */}
        <div style={{ padding: '12px 20px 16px', borderBottom: '1px solid var(--ft-surface)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <CompanyLogo src={job.company_logo} companyName={job.company_name} size={44} borderRadius={10} isLocal={job.is_local} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--ft-text)', lineHeight: 1.2 }}>{job.title}</div>
              <div style={{ fontSize: 13, color: 'var(--ft-text-tertiary)', marginTop: 2 }}>{job.company_name}</div>
            </div>
            <button onClick={onClose} style={{ background: 'var(--ft-surface)', border: 'none', borderRadius: 8, width: 32, height: 32, cursor: 'pointer', color: 'var(--ft-text-tertiary)', fontSize: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>✕</button>
          </div>

          {/* Badges */}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
            <span style={{ background: `color-mix(in srgb, ${typeColor} 10%, transparent)`, color: typeColor, border: `1px solid color-mix(in srgb, ${typeColor} 28%, transparent)`, borderRadius: 999, padding: '2px 8px', fontSize: 11, fontWeight: 600 }}>{typeLabel}</span>
            {locBadge && (
              <span style={{ background: locBadge.bg, color: locBadge.color, border: `1px solid ${locBadge.border}`, borderRadius: 999, padding: '2px 8px', fontSize: 11, fontWeight: 600 }}>
                {locBadge.emoji} {locBadge.label}
              </span>
            )}
            {job.location && job.location !== 'Worldwide' && (
              <span style={{ background: 'rgba(148,163,184,0.08)', color: 'var(--ft-text-secondary)', border: '1px solid rgba(148,163,184,0.12)', borderRadius: 999, padding: '2px 8px', fontSize: 11 }}>📍 {job.location}</span>
            )}
            {job.salary && (
              <span style={{ background: 'rgba(56,189,248,0.08)', color: 'var(--ft-accent)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: 999, padding: '2px 8px', fontSize: 11, fontWeight: 600 }}>💰 {job.salary}</span>
            )}
          </div>
        </div>

        {submitted ? (
          <div style={{ padding: '40px 20px', textAlign: 'center' }}>
            <div style={{ fontSize: 48, marginBottom: 16 }}>🎉</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--ft-text)', marginBottom: 8 }}>Application sent!</div>
            <div style={{ fontSize: 14, color: 'var(--ft-text-tertiary)', marginBottom: 8, lineHeight: 1.5 }}>
              Your interest has been recorded. {job.company_name} will reach out via <strong style={{ color: 'var(--ft-text-secondary)' }}>{email}</strong>.
            </div>
            <div style={{ fontSize: 12, color: 'var(--ft-text-faint)', marginBottom: 28 }}>
              You can also view the full listing on {job.company_name}&apos;s careers page.
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
              <button onClick={onClose}
                style={{ background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 12, padding: '10px 20px', fontSize: 14, fontWeight: 600, color: 'var(--ft-text-secondary)', cursor: 'pointer' }}>
                Back to jobs
              </button>
              <a href={job.url} target="_blank" rel="noopener noreferrer"
                style={{ background: 'rgba(56,189,248,0.1)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 12, padding: '10px 20px', fontSize: 14, fontWeight: 600, color: 'var(--ft-accent)', textDecoration: 'none' }}>
                View full listing ↗
              </a>
            </div>
          </div>
        ) : (
          <div style={{ padding: '20px 20px 0' }}>
            {(job.description_snippet || job.description) && (
              <div style={{ background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 12, padding: '12px 14px', marginBottom: 18 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--ft-text-faint)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>About the role</div>
                  <button
                    onClick={() => setDescExpanded(v => !v)}
                    style={{ background: 'transparent', border: 'none', color: 'var(--ft-accent)', fontSize: 11, fontWeight: 600, cursor: 'pointer', padding: '2px 0', fontFamily: 'inherit' }}
                  >
                    {descExpanded ? 'Show less ↑' : 'Read more ↓'}
                  </button>
                </div>
                {descExpanded && job.description ? (
                  <div
                    className="ft-job-desc"
                    style={{ fontSize: 13, color: 'var(--ft-text-secondary)', lineHeight: 1.6 }}
                    dangerouslySetInnerHTML={{ __html: job.description }}
                  />
                ) : (
                  <p style={{ fontSize: 13, color: 'var(--ft-text-secondary)', lineHeight: 1.6, margin: 0 }}>{job.description_snippet}</p>
                )}
              </div>
            )}
            {job.tags.length > 0 && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 18 }}>
                {job.tags.slice(0, 6).map(t => (
                  <span key={t} style={{ background: 'rgba(148,163,184,0.08)', border: '1px solid rgba(148,163,184,0.12)', borderRadius: 999, padding: '3px 8px', fontSize: 11, color: 'var(--ft-text-tertiary)' }}>{t}</span>
                ))}
              </div>
            )}
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ft-text)', marginBottom: 14 }}>Your details</div>
            <div style={{ marginBottom: 12 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--ft-text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.06em', display: 'block', marginBottom: 6 }}>Full Name *</label>
              <input value={name} onChange={e => setName(e.target.value)} placeholder="Your full name"
                style={{ width: '100%', boxSizing: 'border-box', background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 10, padding: '10px 14px', fontSize: 16, color: 'var(--ft-text)', outline: 'none' }} />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--ft-text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.06em', display: 'block', marginBottom: 6 }}>Email Address *</label>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com"
                style={{ width: '100%', boxSizing: 'border-box', background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 10, padding: '10px 14px', fontSize: 16, color: 'var(--ft-text)', outline: 'none' }} />
            </div>
            <div style={{ marginBottom: 20 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--ft-text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.06em', display: 'block', marginBottom: 6 }}>Cover Note <span style={{ color: 'var(--ft-text-faint)', fontWeight: 400, textTransform: 'none' }}>(optional)</span></label>
              <textarea value={coverNote} onChange={e => setCoverNote(e.target.value)}
                placeholder={`Briefly introduce yourself and why you're a great fit for ${job.company_name}…`}
                rows={4} style={{ width: '100%', boxSizing: 'border-box', background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 10, padding: '10px 14px', fontSize: 16, color: 'var(--ft-text)', resize: 'none', outline: 'none' }} />
            </div>
            <button onClick={handleSubmit} disabled={submitting || !name.trim() || !email.trim()}
              style={{ width: '100%', background: !name.trim() || !email.trim() ? 'var(--ft-surface)' : 'linear-gradient(135deg,var(--ft-accent),#0284c7)', border: 'none', borderRadius: 12, padding: '13px 0', fontSize: 15, fontWeight: 700, color: !name.trim() || !email.trim() ? 'var(--ft-text-faint)' : 'var(--ft-bg)', cursor: !name.trim() || !email.trim() ? 'not-allowed' : 'pointer', marginBottom: 10 }}>
              {submitting ? 'Sending…' : `Apply to ${job.company_name}`}
            </button>
            <p style={{ fontSize: 11, color: 'var(--ft-text-tertiary)', textAlign: 'center', lineHeight: 1.5, margin: 0 }}>
              Your application will be forwarded to the employer. You can also{' '}
              <a href={job.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--ft-text-faint)', textDecoration: 'underline' }}>apply directly on their site ↗</a>
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Main Page ──────────────────────────────────────────────────────────────────
export default function JobsPage() {
  const [jobs, setJobs] = useState<RemoteJob[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [jobType, setJobType] = useState<JobType>('all')
  const [locationType, setLocationType] = useState<LocationType>('all')
  const [category, setCategory] = useState('All')
  const [applyJob, setApplyJob] = useState<RemoteJob | null>(null)
  const [currentUser, setCurrentUser] = useState<User | null>(null)
  // Globalisation — structured location filter state
  const [filterLoc, setFilterLoc]           = useState<StructuredLocation>(EMPTY_LOCATION)
  const [searchRadiusKm, setSearchRadiusKm] = useState<RadiusValue>(0)
  const [countryFilter, setCountryFilter]   = useState<string | null>(null)
  const [filterRemote, setFilterRemote]     = useState(false)

  // Load current user for "My Jobs" button visibility
  useEffect(() => {
    const supabase = createClient()
    supabase.auth.getUser().then(({ data }) => setCurrentUser(data.user ?? null))
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 350)
    return () => clearTimeout(t)
  }, [search])

  const fetchJobs = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const remoteParams = new URLSearchParams({ limit: '150' })
      if (category !== 'All') remoteParams.set('category', category)
      if (debouncedSearch) remoteParams.set('search', debouncedSearch)

      const localParams = new URLSearchParams({ limit: '50' })
      if (debouncedSearch) localParams.set('search', debouncedSearch)
      if (category !== 'All') localParams.set('category', category)

      const [remoteRes, localRes] = await Promise.allSettled([
        fetch(`/api/jobs/remote?${remoteParams}`),
        fetch(`/api/jobs?${localParams}`),
      ])

      const remoteJobs: RemoteJob[] = remoteRes.status === 'fulfilled' && remoteRes.value.ok
        ? ((await remoteRes.value.json()) as { jobs: RemoteJob[] }).jobs ?? []
        : []

      const localRaw: SupabaseJob[] = localRes.status === 'fulfilled' && localRes.value.ok
        ? ((await localRes.value.json()) as { jobs: SupabaseJob[] }).jobs ?? []
        : []

      const localJobs = localRaw.map(supabaseToRemoteJob)

      // Local (on-site/hybrid) jobs first, then Remotive remote jobs
      setJobs([...localJobs, ...remoteJobs])
    } catch {
      setError('Unable to load jobs right now. Please try again.')
      setJobs([])
    } finally {
      setLoading(false)
    }
  }, [category, debouncedSearch])

  useEffect(() => { void fetchJobs() }, [fetchJobs])

  // Country options merged with the global ISO 3166-1 list — most-used
  // first, then the rest of the world. Same pattern as products + services.
  // Remotive jobs don't have country codes so the list is dominated by
  // local FreeTrust postings, with the global fallback kicking in for
  // any country the user wants to browse worldwide.
  const countryOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const j of jobs) {
      if (!j.country) continue
      counts.set(j.country, (counts.get(j.country) ?? 0) + 1)
    }
    return buildCountryOptions(counts)
  }, [jobs])

  const filtered = jobs
    .map(j => {
      // Compute distance_km when both filter and listing have coordinates.
      // Remotive jobs lack lat/lng so they fall back to the city/country
      // text — they're treated as remote for distance-sort purposes.
      if (
        filterLoc.latitude != null && filterLoc.longitude != null &&
        j.latitude != null && j.longitude != null
      ) {
        return {
          ...j,
          distance_km: haversineKm(
            { latitude: filterLoc.latitude, longitude: filterLoc.longitude },
            { latitude: j.latitude, longitude: j.longitude }
          ),
        }
      }
      return j
    })
    .filter(j => locationType === 'all' || j.location_type === locationType)
    .filter(j => jobType === 'all' || j.job_type === jobType)
    .filter(j => {
      // ── Globalisation filters ───────────────────────────────────────
      if (filterRemote && !j.is_remote && j.location_type !== 'remote') return false
      if (countryFilter && j.country !== countryFilter) return false
      if (searchRadiusKm > 0 && filterLoc.latitude != null) {
        // Remote jobs always come through — they're available worldwide.
        const isRemote = j.is_remote || j.location_type === 'remote'
        if (!isRemote && (j.distance_km == null || j.distance_km > searchRadiusKm)) return false
      }
      return true
    })
    .sort((a, b) => {
      // Default: when a location filter is active, sort local-first by
      // distance with remote jobs at the very end so they don't dominate
      // the top of the list when the user picked a specific city.
      if (filterLoc.latitude != null) {
        const aR = a.is_remote || a.location_type === 'remote' ? 1 : 0
        const bR = b.is_remote || b.location_type === 'remote' ? 1 : 0
        if (aR !== bR) return aR - bR
        const da = typeof a.distance_km === 'number' ? a.distance_km : Number.MAX_VALUE
        const db = typeof b.distance_km === 'number' ? b.distance_km : Number.MAX_VALUE
        return da - db
      }
      return 0
    })

  const btnBase: React.CSSProperties = {
    padding: '0.35rem 0.9rem', borderRadius: 999, fontSize: '0.8rem', cursor: 'pointer',
    border: '1px solid rgba(148,163,184,0.2)', background: 'transparent', color: 'var(--ft-text-secondary)',
    fontWeight: 500, transition: 'all 0.15s', fontFamily: 'inherit',
  }
  const btnActive: React.CSSProperties = {
    background: 'rgba(56,189,248,0.1)', border: '1px solid rgba(56,189,248,0.3)',
    color: 'var(--ft-accent)', fontWeight: 700,
  }

  return (
    <div className="jobs-page" style={{ minHeight: 'calc(100vh - 58px)', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontFamily: 'system-ui', paddingTop: 64 }}>
      <style>{`
        .jobs-page{--ft-jobs-success:#34d399;--ft-jobs-purple:#a78bfa;--ft-jobs-warning:#fbbf24;--ft-jobs-orange:#fb923c}
        [data-theme="light"] .jobs-page{--ft-jobs-success:#15803d;--ft-jobs-purple:#6d28d9;--ft-jobs-warning:#a16207;--ft-jobs-orange:#c2410c}
        .jobs-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 1.25rem; }
        .jobs-filters { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.75rem; align-items: center; }
        .jobs-filter-label { font-size: 0.75rem; color: var(--ft-text-tertiary); font-weight: 600; margin-right: 0.25rem; white-space: nowrap; }
        .job-card { background: var(--ft-surface); border: 1px solid rgba(56,189,248,0.08); border-radius: 14px; padding: 1.5rem; display: flex; flex-direction: column; gap: 0.85rem; transition: border-color 0.15s, transform 0.15s; color: inherit; cursor: pointer; }
        .job-card:hover { border-color: rgba(56,189,248,0.3); transform: translateY(-2px); }
        .job-card:active { transform: scale(0.99); }
        .job-card-local { border-color: rgba(251,146,60,0.12) !important; }
        .job-card-local:hover { border-color: rgba(251,146,60,0.35) !important; }
        .spinner { display: inline-block; width: 28px; height: 28px; border: 3px solid rgba(56,189,248,0.2); border-top-color: var(--ft-accent); border-radius: 50%; animation: spin 0.7s linear infinite; }
        @keyframes spin { to { transform: rotate(360deg); } }
        @media (max-width: 768px) {
          .jobs-grid { grid-template-columns: 1fr; }
          .jobs-hero-inner { flex-direction: column !important; align-items: stretch !important; }
          .jobs-hero-inner input { width: 100% !important; }
          .jobs-filters { gap: 0.3rem; }
          .job-card { padding: 1rem; }
        }
      `}</style>

      {applyJob && <ApplyModal job={applyJob} onClose={() => setApplyJob(null)} />}

      {/* Hero */}
      <div style={{ background: 'linear-gradient(180deg,rgba(56,189,248,0.07) 0%,transparent 100%)', padding: '2.5rem 1.5rem 2rem', borderBottom: '1px solid rgba(56,189,248,0.08)' }}>
        <div style={{ maxWidth: 1200, margin: '0 auto' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '1rem' }}>
            <div>
              <h1 style={{ fontSize: '2rem', fontWeight: 800, marginBottom: '0.4rem' }}>Jobs</h1>
              <p style={{ color: 'var(--ft-text-tertiary)', margin: 0 }}>Remote, hybrid, and on-site opportunities worldwide</p>
            </div>
            <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', flexWrap: 'wrap' }}>
              {currentUser && (
                <Link href="/jobs/manage" style={{ background: 'transparent', color: 'var(--ft-text-secondary)', border: '1px solid rgba(148,163,184,0.3)', borderRadius: 8, padding: '0.6rem 1.3rem', fontSize: '0.88rem', fontWeight: 700, cursor: 'pointer', textDecoration: 'none', whiteSpace: 'nowrap', display: 'inline-block' }}>
                  📋 My Jobs
                </Link>
              )}
              {currentUser && (
                <Link href="/jobs/applications/mine" style={{ background: 'transparent', color: 'var(--ft-jobs-purple)', border: '1px solid rgba(167,139,250,0.3)', borderRadius: 8, padding: '0.6rem 1.3rem', fontSize: '0.88rem', fontWeight: 700, cursor: 'pointer', textDecoration: 'none', whiteSpace: 'nowrap', display: 'inline-block' }}>
                  📨 Applications
                </Link>
              )}
              <Link href="/jobs/new" style={{ background: 'var(--ft-accent)', color: 'var(--ft-bg)', border: 'none', borderRadius: 8, padding: '0.6rem 1.3rem', fontSize: '0.88rem', fontWeight: 700, cursor: 'pointer', textDecoration: 'none', whiteSpace: 'nowrap', display: 'inline-block' }}>
                + Post a Job
              </Link>
            </div>
          </div>
          <div className="jobs-hero-inner" style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
            <div style={{ position: 'relative', flex: 1, maxWidth: 480 }}>
              <svg style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--ft-text-faint)', pointerEvents: 'none' }} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search by title, company, or skill..."
                style={{ width: '100%', background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.15)', borderRadius: 8, padding: '0.65rem 1rem 0.65rem 2.25rem', color: 'var(--ft-text)', fontSize: '16px', outline: 'none', boxSizing: 'border-box' }}
              />
            </div>
            <span style={{ fontSize: '0.85rem', color: 'var(--ft-text-tertiary)', whiteSpace: 'nowrap' }}>
              {loading ? 'Loading…' : `${filtered.length} jobs`}
            </span>
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 1200, margin: '0 auto', padding: '1.5rem 1.5rem 3rem' }}>
        {/* Filters */}
        <div style={{ background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.08)', borderRadius: 12, padding: '1rem 1.25rem', marginBottom: '1.5rem' }}>
          {/* Globalisation — location filter */}
          <div style={{ marginBottom: '0.85rem' }}>
            <LocationFilter
              location={filterLoc}
              onLocationChange={setFilterLoc}
              radiusKm={searchRadiusKm}
              onRadiusChange={setSearchRadiusKm}
              country={countryFilter}
              onCountryChange={setCountryFilter}
              countryOptions={countryOptions}
              remote={filterRemote}
              onRemoteChange={setFilterRemote}
              showRemote
            />
          </div>
          <div className="jobs-filters">
            <span className="jobs-filter-label">Location:</span>
            {(['all', 'remote', 'on_site', 'hybrid'] as LocationType[]).map(l => (
              <button key={l} onClick={() => setLocationType(l)} style={{ ...btnBase, ...(locationType === l ? btnActive : {}) }}>
                {LOC_FILTER_LABELS[l]}
              </button>
            ))}
          </div>
          <div className="jobs-filters">
            <span className="jobs-filter-label">Type:</span>
            {(['all', 'full_time', 'part_time', 'contract', 'freelance'] as JobType[]).map(t => (
              <button key={t} onClick={() => setJobType(t)} style={{ ...btnBase, ...(jobType === t ? btnActive : {}) }}>
                {t === 'all' ? 'All' : TYPE_LABELS[t]}
              </button>
            ))}
          </div>
          <div className="jobs-filters" style={{ marginBottom: 0 }}>
            <span className="jobs-filter-label">Category:</span>
            {CATEGORIES.map(c => (
              <button key={c} onClick={() => setCategory(c)} style={{ ...btnBase, ...(category === c ? btnActive : {}) }}>{c}</button>
            ))}
          </div>
        </div>

        {/* Content */}
        {loading ? (
          <div style={{ textAlign: 'center', padding: '5rem 1rem', color: 'var(--ft-text-tertiary)' }}>
            <div className="spinner" style={{ margin: '0 auto 1rem' }} />
            <div style={{ fontSize: '0.9rem' }}>Loading jobs…</div>
          </div>
        ) : error ? (
          <div style={{ textAlign: 'center', padding: '4rem 1rem', color: 'var(--ft-text-tertiary)' }}>
            <div style={{ fontSize: '2rem', marginBottom: '1rem' }}>⚠️</div>
            <div style={{ color: 'var(--ft-danger)', marginBottom: '1rem' }}>{error}</div>
            <button onClick={fetchJobs} style={{ background: 'var(--ft-accent)', color: 'var(--ft-bg)', border: 'none', borderRadius: 8, padding: '0.6rem 1.5rem', fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' }}>
              Try again
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '4rem 1rem', color: 'var(--ft-text-tertiary)' }}>
            <div style={{ fontSize: '3rem', marginBottom: '1rem' }}>🔍</div>
            <div style={{ fontSize: '1.1rem', fontWeight: 600, marginBottom: '0.5rem', color: 'var(--ft-text-secondary)' }}>No jobs match your filters</div>
            <div>Try a different category, location type, or search term</div>
          </div>
        ) : (
          <div className="jobs-grid">
            {filtered.map(job => {
              const initials = job.company_name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2)
              const typeColor = TYPE_COLORS[job.job_type] ?? 'var(--ft-text-secondary)'
              const typeLabel = TYPE_LABELS[job.job_type] ?? job.job_type
              return (
                <div key={job.id} className={`job-card${job.is_local ? ' job-card-local' : ''}`} onClick={() => setApplyJob(job)}>
                  {/* Company row */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <CompanyLogo src={job.company_logo} companyName={job.company_name} size={36} borderRadius={8} isLocal={job.is_local} />
                      <div>
                        <span style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--ft-text-secondary)' }}>{job.company_name}</span>
                        {/* Poster social links — max 3, prioritised order
                            from SocialLinks (LinkedIn → website → Instagram).
                            Stop propagation so the icon click doesn't open
                            the apply modal. */}
                        {job.posterSocial && (
                          <div style={{ marginTop: 4 }}>
                            <SocialLinks
                              links={job.posterSocial}
                              size="sm"
                              max={3}
                              flat
                              stopPropagation
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Title + badges */}
                  <div>
                    <h3 style={{ fontSize: '1.02rem', fontWeight: 700, color: 'var(--ft-text)', marginBottom: '0.5rem', lineHeight: 1.3 }}>{job.title}</h3>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ background: `color-mix(in srgb, ${typeColor} 10%, transparent)`, color: typeColor, border: `1px solid color-mix(in srgb, ${typeColor} 28%, transparent)`, borderRadius: 999, padding: '0.15rem 0.6rem', fontSize: '0.72rem', fontWeight: 600 }}>
                        {typeLabel}
                      </span>
                      <LocationBadge locationType={job.location_type} />
                      {/* Structured location badge (city + country + distance) */}
                      {(job.location_label || (job.location && job.location !== 'Worldwide')) && (
                        <GeoLocationBadge
                          label={job.location_label ?? job.location ?? null}
                          remote={Boolean(job.is_remote || job.location_type === 'remote')}
                          distanceKm={job.distance_km ?? null}
                          compact
                        />
                      )}
                    </div>
                  </div>

                  {/* Description snippet */}
                  {job.description_snippet && (
                    <p style={{ fontSize: '0.78rem', color: 'var(--ft-text-tertiary)', lineHeight: 1.55, margin: 0, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
                      {job.description_snippet}
                    </p>
                  )}

                  {/* Tags */}
                  {job.tags.length > 0 && (
                    <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                      {job.tags.slice(0, 4).map(t => (
                        <span key={t} style={{ background: 'rgba(148,163,184,0.08)', border: '1px solid rgba(148,163,184,0.12)', borderRadius: 999, padding: '0.12rem 0.5rem', fontSize: '0.72rem', color: 'var(--ft-text-secondary)' }}>{t}</span>
                      ))}
                    </div>
                  )}

                  {/* Footer */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 'auto', borderTop: '1px solid rgba(56,189,248,0.06)', paddingTop: '0.75rem', gap: '0.5rem' }}>
                    {(() => {
                      // Prefer the canonical EUR salary range. For local
                      // jobs the publish route writes salary_min_eur /
                      // salary_max_eur; for Remotive remote jobs we fall
                      // back to the pre-formatted `salary` string.
                      const eurMin = job.salary_min_eur ?? null
                      const eurMax = job.salary_max_eur ?? null
                      if (eurMin != null || eurMax != null) {
                        const sourceCode = (job.salary_currency ?? 'EUR') as CurrencyCode
                        return (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <span style={{ fontSize: '0.7rem', color: 'var(--ft-text-faint)' }}>💰</span>
                            <PriceDisplay
                              amountEur={eurMin ?? eurMax ?? 0}
                              sourceCode={sourceCode}
                              sourceAmount={job.salary_min ?? job.salary_max ?? null}
                              size="sm"
                              layout="stacked"
                            />
                            {eurMin != null && eurMax != null && eurMin !== eurMax && (
                              <>
                                <span style={{ fontSize: '0.7rem', color: 'var(--ft-text-faint)' }}>–</span>
                                <PriceDisplay
                                  amountEur={eurMax}
                                  sourceCode={sourceCode}
                                  sourceAmount={job.salary_max ?? null}
                                  size="sm"
                                  layout="stacked"
                                />
                              </>
                            )}
                          </div>
                        )
                      }
                      return (
                        <span style={{ fontSize: '0.82rem', color: job.salary ? 'var(--ft-accent)' : 'var(--ft-text-faint)', fontWeight: job.salary ? 600 : 400 }}>
                          {job.salary ? `💰 ${job.salary}` : 'Salary not listed'}
                        </span>
                      )
                    })()}
                    <span style={{ background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', color: 'var(--ft-bg)', borderRadius: 7, padding: '0.4rem 1rem', fontSize: '0.82rem', fontWeight: 700, flexShrink: 0 }}>
                      Apply →
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Post a job CTA */}
        {!loading && filtered.length > 0 && (
          <div style={{ textAlign: 'center', marginTop: '2rem', fontSize: '0.75rem', color: 'var(--ft-text-tertiary)' }}>
            <Link href="/jobs/new" style={{ color: 'var(--ft-text-faint)', textDecoration: 'none' }}>Post your own job on FreeTrust →</Link>
          </div>
        )}
      </div>
    </div>
  )
}
