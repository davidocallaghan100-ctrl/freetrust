'use client'
import React, { useState, useEffect, useMemo } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { REAL_EVENT_SOURCE_FILTER } from '@/lib/dataIntegrity'
import LocationFilter from '@/components/location/LocationFilter'
import LocationBadge from '@/components/location/LocationBadge'
import EventsMap, { type MapEvent } from '@/components/events/EventsMap'
import PriceDisplay from '@/components/currency/PriceDisplay'
import { useCurrency, type CurrencyCode } from '@/context/CurrencyContext'
import { EMPTY_LOCATION, haversineKm, type StructuredLocation, type RadiusValue } from '@/lib/geo'
import { buildCountryOptions } from '@/lib/countries'
import { eventPosterDataUri, isUsableEventImage, stripEventSourceAttribution } from '@/lib/events/display'
import { EVENT_CATEGORIES, EVENT_CATEGORY_COLORS, EVENT_CATEGORY_GRADIENTS, normalizeEventCategory } from '@/lib/events/categories'

type EventMode = 'online' | 'in-person'
type TimeFilter = 'all' | 'this-week' | 'this-month'
type ModeFilter = 'all' | 'online' | 'in-person'
type PriceFilter = 'all' | 'free' | 'paid'
type ViewMode = 'list' | 'map'

interface EventItem {
  id: string
  title: string
  date: Date
  time?: string
  location: string
  mode: EventMode
  price: number | null
  rsvpCount: number
  description: string
  category: string
  organiser?: string
  organiserTrust?: number
  organiserAvatar?: string
  is_platform_curated?: boolean
  external_url?: string | null
  meeting_url?: string | null
  external_source?: string | null
  hasPhysicalVenue?: boolean
  cover_image_url?: string | null
  imageGradient?: string
  // Globalisation fields
  country?: string | null
  city?: string | null
  latitude?: number | null
  longitude?: number | null
  location_label?: string | null
  distance_km?: number | null
  price_eur?: number | null
  currency_code?: string | null
}

const CAT_COLORS = EVENT_CATEGORY_COLORS
const CAT_GRADIENTS = EVENT_CATEGORY_GRADIENTS
const CATEGORIES = EVENT_CATEGORIES

function eventSourceLabel(source?: string | null) {
  const value = (source ?? '').toLowerCase()
  if (value === 'meetup') return 'Meetup'
  if (value === 'ticketmaster') return 'Ticketmaster'
  if (value === 'eventbrite') return 'Eventbrite'
  if (value === 'predicthq') return 'PredictHQ'
  return 'the provider'
}

function attendanceLine(ev: EventItem) {
  if (ev.rsvpCount > 0) return { icon: '👥', text: `${ev.rsvpCount.toLocaleString()} attending`, muted: true }
  if (ev.external_source) return { icon: '🎟', text: `Attendance tracked on ${eventSourceLabel(ev.external_source)}`, muted: true }
  return { icon: '✨', text: 'Be the first to attend!', muted: false }
}

function canonicalEventKey(ev: EventItem) {
  const normalise = (value: string | null | undefined) => (value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
  const normaliseTitle = (value: string | null | undefined) => normalise(value)
    .replace(/\b(premium priced seats?|premium seats?|official platinum|vip|early entry|accessible|ticket package|package|presale)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const dateKey = ev.date.toISOString().slice(0, 10)
  const placeKey = normalise(ev.location_label ?? ev.location ?? ev.city ?? ev.country ?? '')
  return `${normaliseTitle(ev.title)}|${placeKey}|${dateKey}`
}

function dedupeEventCards(events: EventItem[]) {
  const seen = new Set<string>()
  const out: EventItem[] = []
  for (const ev of events) {
    const key = canonicalEventKey(ev)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ev)
  }
  return out
}



function formatEventDate(date: Date) {
  return {
    day: date.toLocaleDateString('en-GB', { weekday: 'short' }),
    num: date.getDate(),
    month: date.toLocaleDateString('en-GB', { month: 'short' }),
    year: date.getFullYear(),
    full: date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
  }
}

function isThisWeek(date: Date) {
  const now = new Date()
  const end = new Date(now); end.setDate(now.getDate() + 7)
  return date >= now && date <= end
}

function isThisMonth(date: Date) {
  const now = new Date()
  const end = new Date(now); end.setDate(now.getDate() + 30)
  return date >= now && date <= end
}

function EventCard({ ev, onAttend }: { ev: EventItem; onAttend: (ev: EventItem) => void }) {
  const { day, num, month, year } = formatEventDate(ev.date)
  const catColor = CAT_COLORS[ev.category] ?? 'var(--ft-accent)'
  const gradient = CAT_GRADIENTS[ev.category] ?? ev.imageGradient ?? 'linear-gradient(135deg,#0284c7,#1e40af)'
  const { format: currencyFormat } = useCurrency()
  const imageUrl = isUsableEventImage(ev.cover_image_url)
    ? ev.cover_image_url
    : eventPosterDataUri({ title: ev.title, category: ev.category, startsAt: ev.date.toISOString(), location: ev.location_label ?? ev.location })
  const outboundUrl = ev.external_url ?? ev.meeting_url ?? null
  const attendance = attendanceLine(ev)
  const ctaLabel = outboundUrl
    ? (ev.price && ev.price > 0 ? 'Get Tickets' : 'Attend Event')
    : (ev.price ? `Buy · ${currencyFormat(ev.price_eur ?? ev.price, (ev.currency_code ?? 'EUR') as CurrencyCode)}` : 'RSVP Free')

  return (
    <div onClick={() => { window.location.href = `/events/${ev.id}` }} role="link" tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') window.location.href = `/events/${ev.id}` }} style={{ textDecoration: 'none', color: 'inherit', display: 'block', minWidth: 0, maxWidth: '100%' }}>
    <div style={{ background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.1)', borderRadius: 16, overflow: 'hidden', display: 'flex', flexDirection: 'column', transition: 'transform 0.15s, box-shadow 0.15s', cursor: 'pointer', height: '100%', minWidth: 0, maxWidth: '100%' }}
      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.transform='translateY(-3px)'; (e.currentTarget as HTMLElement).style.boxShadow='0 8px 32px rgba(56,189,248,0.15)' }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.transform=''; (e.currentTarget as HTMLElement).style.boxShadow='' }}>

      {/* Cover / gradient header */}
      <div style={{ height: 120, background: gradient, position: 'relative', flexShrink: 0, overflow: 'hidden' }}>
        <img
          src={imageUrl}
          alt=""
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
          onError={e => { (e.currentTarget as HTMLImageElement).style.display = 'none' }}
        />
        <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, rgba(15,23,42,0.03), rgba(15,23,42,0.56))', pointerEvents: 'none' }} />
        {/* Date stamp */}
        <div style={{ position: 'absolute', top: 12, left: 12, background: 'var(--ft-image-control-bg)', border: '1px solid var(--ft-image-date-border)', backdropFilter: 'blur(8px)', borderRadius: 10, padding: '6px 10px', textAlign: 'center', minWidth: 48 }}>
          <div style={{ fontSize: '0.65rem', fontWeight: 700, color: 'var(--ft-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{day}</div>
          <div style={{ fontSize: '1.5rem', fontWeight: 900, color: 'var(--ft-text)', lineHeight: 1 }}>{num}</div>
          <div style={{ fontSize: '0.65rem', fontWeight: 700, color: 'var(--ft-text-secondary)' }}>{month} {year}</div>
        </div>

        {/* Badges top right */}
        <div style={{ position: 'absolute', top: 12, right: 12, display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-end' }}>
          {ev.mode === 'online'
            ? <span style={{ background: 'rgba(56,189,248,0.9)', color: '#0f172a', fontSize: '0.65rem', fontWeight: 800, padding: '2px 8px', borderRadius: 999 }}>ONLINE</span>
            : <span style={{ background: 'rgba(148,163,184,0.9)', color: '#0f172a', fontSize: '0.65rem', fontWeight: 800, padding: '2px 8px', borderRadius: 999 }}>IN-PERSON</span>
          }
          {ev.price === null || ev.price === 0
            ? <span style={{ background: 'rgba(52,211,153,0.9)', color: '#0f172a', fontSize: '0.65rem', fontWeight: 800, padding: '2px 8px', borderRadius: 999 }}>FREE</span>
            : (
              <span style={{ background: 'rgba(245,158,11,0.92)', color: '#0f172a', fontSize: '0.65rem', fontWeight: 800, padding: '2px 8px', borderRadius: 999 }}>
                {currencyFormat(ev.price_eur ?? ev.price, (ev.currency_code ?? 'EUR') as CurrencyCode)}
              </span>
            )
          }
        </div>

        {/* Category pill bottom */}
        <div style={{ position: 'absolute', bottom: 10, left: 12 }}>
          <span style={{ background: `${catColor}22`, border: `1px solid ${catColor}50`, color: catColor, fontSize: '0.65rem', fontWeight: 700, padding: '2px 8px', borderRadius: 999 }}>{ev.category}</span>
        </div>
      </div>

      {/* Card body */}
      <div style={{ padding: '1rem', flex: 1, display: 'flex', flexDirection: 'column', gap: '0.5rem', minWidth: 0 }}>
        <div style={{ fontSize: '1rem', fontWeight: 800, color: 'var(--ft-text)', lineHeight: 1.3, overflowWrap: 'anywhere' }}>{ev.title}</div>

        {/* Date + time row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.78rem', color: 'var(--ft-accent)', fontWeight: 600, minWidth: 0 }}>
          <span style={{ flexShrink: 0 }}>🗓</span>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{formatEventDate(ev.date).full}{ev.time ? ` · ${ev.time}` : ''}</span>
        </div>

        {/* Location */}
        <div>
          <LocationBadge
            label={ev.location_label ?? ev.location ?? null}
            remote={ev.mode === 'online'}
            distanceKm={ev.distance_km ?? null}
            compact
          />
        </div>

        {/* Description */}
        <p style={{ fontSize: '0.8rem', color: 'var(--ft-text-secondary)', lineHeight: 1.55, margin: 0, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>{ev.description}</p>

        {/* Organiser / Curated badge */}
        {ev.is_platform_curated ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', paddingTop: '0.25rem', borderTop: '1px solid rgba(56,189,248,0.07)', minWidth: 0 }}>
            <span style={{ fontSize: '0.7rem', fontWeight: 700, color: '#a78bfa', background: 'rgba(167,139,250,0.1)', border: '1px solid rgba(167,139,250,0.25)', padding: '2px 8px', borderRadius: 999 }}>📌 Curated by FreeTrust</span>
          </div>
        ) : ev.organiser ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', paddingTop: '0.25rem', borderTop: '1px solid rgba(56,189,248,0.07)', minWidth: 0 }}>
            {ev.organiserAvatar
              ? <img src={ev.organiserAvatar} alt={ev.organiser} style={{ width: 24, height: 24, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
              : <div style={{ width: 24, height: 24, borderRadius: '50%', background: 'var(--ft-border-strong)', flexShrink: 0 }} />
            }
            <span style={{ fontSize: '0.75rem', color: 'var(--ft-text-secondary)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ev.organiser}</span>
            {ev.organiserTrust && <span style={{ marginLeft: 'auto', fontSize: '0.7rem', color: 'var(--ft-accent)', fontWeight: 700, background: 'rgba(56,189,248,0.08)', padding: '1px 6px', borderRadius: 6 }}>₮{ev.organiserTrust.toLocaleString()}</span>}
          </div>
        ) : null}

        {/* Footer: attendees + buttons */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: 'auto', paddingTop: '0.5rem', minWidth: 0, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', fontSize: attendance.muted ? '0.75rem' : '0.72rem', color: attendance.muted ? 'var(--ft-text-tertiary)' : 'var(--ft-accent)' }}>
            <span>{attendance.icon}</span>
            <span>{attendance.text}</span>
          </div>
          {/* Price line — only shown for non-curated paid events */}
          {!ev.is_platform_curated && ev.price != null && ev.price > 0 && (
            <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
              <PriceDisplay
                amountEur={ev.price_eur ?? ev.price}
                sourceCode={(ev.currency_code ?? 'EUR') as CurrencyCode}
                sourceAmount={ev.price}
                size="sm"
                layout="stacked"
              />
            </div>
          )}
          <div style={{ marginLeft: 'auto', display: 'flex', gap: '0.4rem' }}>
            <button
              onClick={e => { e.preventDefault(); e.stopPropagation(); onAttend(ev) }}
              style={{ background: outboundUrl ? 'linear-gradient(135deg,#a78bfa,#7c3aed)' : 'linear-gradient(135deg,var(--ft-accent),#0284c7)', border: 'none', borderRadius: 8, padding: '0.45rem 1rem', fontSize: '0.78rem', fontWeight: 700, color: '#fff', cursor: 'pointer', whiteSpace: 'nowrap', minHeight: 36 }}>
              {outboundUrl ? `🎟 ${ctaLabel} ↗` : ctaLabel}
            </button>
            <button
              onClick={e => { e.preventDefault(); e.stopPropagation(); if (navigator.share) { navigator.share({ title: ev.title, url: `${window.location.origin}/events/${ev.id}` }) } else { navigator.clipboard.writeText(`${window.location.origin}/events/${ev.id}`) } }}
              style={{ background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 8, padding: '0.45rem 0.6rem', fontSize: '0.78rem', color: 'var(--ft-accent)', cursor: 'pointer', minHeight: 36 }}
              title="Share event">
              ↗
            </button>
          </div>
        </div>
      </div>
    </div>
    </div>
  )
}

export default function EventsPage() {
  const router = useRouter()
  const [modeFilter, setModeFilter] = useState<ModeFilter>('all')
  const [priceFilter, setPriceFilter] = useState<PriceFilter>('all')
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all')
  const [catFilter, setCatFilter] = useState('All')
  const [rsvped, setRsvped] = useState<Set<string>>(new Set())
  const [dbEvents, setDbEvents] = useState<EventItem[] | null>(null)
  const [loading, setLoading] = useState(true)
  // Globalisation — location filter + view toggle
  const [filterLoc, setFilterLoc] = useState<StructuredLocation>(EMPTY_LOCATION)
  const [radiusKm, setRadiusKm] = useState<RadiusValue>(0)
  const [countryFilter, setCountryFilter] = useState<string | null>(null)
  const [view, setView] = useState<ViewMode>('list')
  // Surface load failures instead of silently falling back to mock data.
  // Previously a schema mismatch (e.g. a missing globalisation column in
  // production) would throw inside the select, hit `catch { /* use mock */ }`,
  // and leave the user staring at "No upcoming events" with zero clue
  // that anything had gone wrong.
  const [loadError, setLoadError] = useState<string | null>(null)



  useEffect(() => {
    const supabase = createClient()
    async function load() {
      try {
        // Read from the `events` table (the one the publish route writes
        // to + the /api/events route reads from + the new globalisation
        // migration added geo columns to). Previously this page read from
        // community_events which has none of the new fields.
        //
        // Date filter — allow NULL starts_at (events without a fixed start
        // date) AND events that started up to 24 hours ago (recurring /
        // ongoing / just-started events shouldn't disappear the moment
        // their start time passes). Previously `.gte('starts_at', now)`
        // hid both cases, contributing to the "no events showing" report.
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        const { data, error } = await supabase
          .from('events')
          .select('id, title, description, starts_at, ends_at, is_online, meeting_url, attendee_count, is_paid, ticket_price, ticket_price_eur, currency_code, country, region, city, latitude, longitude, location_label, venue_name, venue_address, category, organiser_name, is_platform_curated, external_source, external_url, cover_image_url')
          .eq('status', 'published')
          .or(REAL_EVENT_SOURCE_FILTER)
          .or(`starts_at.is.null,starts_at.gte.${oneDayAgo}`)
          .order('starts_at', { ascending: true, nullsFirst: false })
          .limit(500)
        if (error) {
          // Surface the real Supabase error so schema mismatches, RLS
          // denials, and missing columns are debuggable in the browser
          // console AND in the visible error banner.
          console.error('[events] supabase query failed:', error)
          setLoadError(error.message || 'Failed to load events')
          setDbEvents([])
          return
        }
        if (data) {
          setDbEvents(data.map((e: Record<string, unknown>) => {
            const hasPhysicalVenue = Boolean(
              e.is_online ||
              e.location_label ||
              e.venue_name ||
              e.venue_address ||
              (typeof e.latitude === 'number' && typeof e.longitude === 'number')
            )
            return ({
            id: String(e.id),
            title: String(e.title ?? ''),
            date: new Date(String(e.starts_at ?? Date.now())),
            time: e.starts_at ? new Date(String(e.starts_at)).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : undefined,
            location: (e.location_label as string | null | undefined) ?? (e.venue_name as string | null | undefined) ?? (e.is_online ? 'Online' : 'In Person'),
            mode: e.is_online ? 'online' : 'in-person',
            price: typeof e.ticket_price === 'number' ? (e.ticket_price as number) : null,
            rsvpCount: Number(e.attendee_count ?? 0),
            description: stripEventSourceAttribution(String(e.description ?? '')),
            category: normalizeEventCategory(e.category as string | null | undefined, `${e.title ?? ''} ${e.description ?? ''} ${e.organiser_name ?? ''}`),
            // Globalisation fields
            country:        ((e.country as string | null | undefined) ?? null)?.toUpperCase() ?? null,
            city:           (e.city as string | null | undefined) ?? null,
            latitude:       typeof e.latitude  === 'number' ? (e.latitude as number)  : null,
            longitude:      typeof e.longitude === 'number' ? (e.longitude as number) : null,
            location_label: (e.location_label as string | null | undefined) ?? null,
            price_eur:           typeof e.ticket_price_eur === 'number' ? (e.ticket_price_eur as number) : null,
            currency_code:       (e.currency_code as string | null | undefined) ?? null,
            organiser:           (e.is_platform_curated ? null : (e.organiser_name as string | null | undefined)) ?? undefined,
            is_platform_curated: (e.is_platform_curated as boolean | undefined) ?? false,
            external_source:     (e.external_source as string | null | undefined) ?? null,
            external_url:        (e.external_url as string | null | undefined) ?? null,
            meeting_url:         (e.meeting_url as string | null | undefined) ?? null,
            hasPhysicalVenue,
            cover_image_url:     (e.cover_image_url as string | null | undefined) ?? null,
          })}))
        } else {
          setDbEvents([])
        }
      } catch (err) {
        // Network / runtime error — surface it instead of silently
        // falling back to "No events found" with no explanation.
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[events] load threw:', msg, err)
        setLoadError(msg)
        setDbEvents([])
      }
      finally { setLoading(false) }
    }
    load()
  }, [])

  const events = useMemo(() => dedupeEventCards((dbEvents ?? []).filter(ev => {
    if (ev.mode !== 'online' && ev.hasPhysicalVenue === false) return false
    if (ev.external_source === 'ticketmaster' && /\btest\b/i.test(`${ev.title} ${ev.location_label ?? ev.location ?? ''}`)) return false
    return true
  })), [dbEvents])

  // Country options merged with the global ISO 3166-1 reference list so
  // users can browse events worldwide, not just countries already in the
  // current data. See lib/countries.ts buildCountryOptions.
  const countryOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of events) {
      if (!e.country) continue
      counts.set(e.country, (counts.get(e.country) ?? 0) + 1)
    }
    return buildCountryOptions(counts)
  }, [events])

  // Compute distance_km, then filter
  const filtered = events.map(ev => {
    if (
      filterLoc.latitude != null && filterLoc.longitude != null &&
      ev.latitude != null && ev.longitude != null
    ) {
      return {
        ...ev,
        distance_km: haversineKm(
          { latitude: filterLoc.latitude, longitude: filterLoc.longitude },
          { latitude: ev.latitude, longitude: ev.longitude }
        ),
      }
    }
    return ev
  }).filter(ev => {
    if (modeFilter !== 'all' && ev.mode !== modeFilter) return false
    if (priceFilter === 'free' && ev.price !== null && ev.price > 0) return false
    if (priceFilter === 'paid' && (ev.price === null || ev.price === 0)) return false
    if (timeFilter === 'this-week' && !isThisWeek(ev.date)) return false
    if (timeFilter === 'this-month' && !isThisMonth(ev.date)) return false
    if (catFilter !== 'All' && ev.category !== catFilter) return false
    if (countryFilter && ev.country !== countryFilter) return false
    if (radiusKm > 0 && filterLoc.latitude != null) {
      // Online events always show through — distance is meaningless
      if (ev.mode !== 'online' && (ev.distance_km == null || ev.distance_km > radiusKm)) return false
    }
    return true
  })

  // Sort: local first by distance when a location filter is set
  const sorted = filterLoc.latitude != null
    ? [...filtered].sort((a, b) => {
        const da = typeof a.distance_km === 'number' ? a.distance_km : Number.MAX_VALUE
        const db = typeof b.distance_km === 'number' ? b.distance_km : Number.MAX_VALUE
        return da - db
      })
    : [...filtered].sort((a, b) => {
        if (!countryFilter && modeFilter === 'all') {
          const aIrelandInPerson = a.mode === 'in-person' && a.country === 'IE'
          const bIrelandInPerson = b.mode === 'in-person' && b.country === 'IE'
          if (aIrelandInPerson !== bIrelandInPerson) return aIrelandInPerson ? -1 : 1
        }
        return a.date.getTime() - b.date.getTime()
      })

  // Events shaped for the Leaflet map component
  const mapEvents: MapEvent[] = sorted.map(ev => ({
    id: ev.id,
    title: ev.title,
    latitude: ev.latitude ?? null,
    longitude: ev.longitude ?? null,
    starts_at: ev.date.toISOString(),
    city: ev.city ?? null,
    location_label: ev.location_label ?? null,
  }))

  async function requireAuth(redirectPath: string) {
    const supabase = createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (user) return true
    router.push(`/login?redirect=${encodeURIComponent(redirectPath)}`)
    return false
  }

  async function handleAttend(ev: EventItem) {
    const outboundUrl = ev.external_url ?? ev.meeting_url ?? null
    const detailPath = `/events/${ev.id}`
    if (!(await requireAuth(detailPath))) return
    if (outboundUrl) {
      window.location.assign(outboundUrl)
      return
    }

    try {
      const method = rsvped.has(ev.id) ? 'DELETE' : 'POST'
      const res = await fetch(`/api/events/${ev.id}/rsvp`, { method })
      if (res.status === 401) {
        router.push(`/login?redirect=${encodeURIComponent(detailPath)}`)
        return
      }
      if (res.ok || res.status === 409) {
        setRsvped(prev => {
          const next = new Set(prev)
          if (method === 'DELETE') next.delete(ev.id)
          else next.add(ev.id)
          return next
        })
      }
    } catch {
      // Keep the card usable even if RSVP persistence is temporarily unavailable.
      setRsvped(prev => { const s = new Set(prev); s.has(ev.id) ? s.delete(ev.id) : s.add(ev.id); return s })
    }
  }

  const pillStyle = (active: boolean, color = 'var(--ft-accent)') => ({
    padding: '0.4rem 0.9rem', borderRadius: 999, fontSize: '0.8rem', fontWeight: active ? 700 : 500,
    cursor: 'pointer', border: `1px solid ${active ? color : 'rgba(148,163,184,0.2)'}`,
    background: active ? `${color}18` : 'transparent', color: active ? color : 'var(--ft-text-secondary)',
    whiteSpace: 'nowrap' as const, minHeight: 36,
  })

  return (
    <div style={{ minHeight: 'calc(100vh - 58px)', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontFamily: 'system-ui', paddingTop: 64, paddingBottom: 80 }}>
      <style>{`
        .ev-grid { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 1.25rem; }
        .ev-grid > * { min-width: 0; max-width: 100%; }
        .ev-filter-bar { display: flex; gap: 0.5rem; flex-wrap: wrap; }
        .ev-filter-row { display: flex; gap: 0.5rem; overflow-x: auto; scrollbar-width: none; padding-bottom: 4px; -webkit-overflow-scrolling: touch; }
        .ev-filter-row::-webkit-scrollbar { display: none; }
        .ev-create-btn { background: linear-gradient(135deg,var(--ft-accent),#0284c7); color: #fff; padding: 0.6rem 1.25rem; border-radius: 10px; font-weight: 700; font-size: 0.88rem; text-decoration: none; flex-shrink: 0; min-height: 44px; display: flex; align-items: center; white-space: nowrap; }
        @media (max-width: 1024px) { .ev-grid { grid-template-columns: repeat(2,minmax(0,1fr)) !important; } }
        @media (max-width: 640px) {
          .ev-grid { grid-template-columns: minmax(0,1fr) !important; }
          .ev-header-row { flex-direction: column !important; align-items: flex-start !important; }
          .ev-create-btn { width: 100%; justify-content: center; }
        }
      `}</style>

      {/* Header */}
      <div style={{ maxWidth: 1100, margin: '0 auto', padding: '0 1.25rem 1.5rem' }}>
        <div className="ev-header-row" style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1.5rem' }}>
          <div>
            <h1 style={{ fontSize: 'clamp(1.6rem,4vw,2.2rem)', fontWeight: 900, margin: '0 0 0.25rem', letterSpacing: '-0.5px' }}>🌍 Events</h1>
            <p style={{ color: 'var(--ft-text-tertiary)', margin: 0, fontSize: '0.9rem' }}>{sorted.length} upcoming event{sorted.length !== 1 ? 's' : ''}</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {/* List / Map view toggle */}
            <div style={{ display: 'flex', background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 10, overflow: 'hidden' }}>
              <button
                onClick={() => setView('list')}
                style={{
                  padding: '8px 14px', border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 700,
                  background: view === 'list' ? 'var(--ft-accent)' : 'transparent',
                  color: view === 'list' ? 'var(--ft-bg)' : 'var(--ft-text-secondary)',
                  fontFamily: 'inherit',
                }}
              >📋 List</button>
              <button
                onClick={() => setView('map')}
                style={{
                  padding: '8px 14px', border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 700,
                  background: view === 'map' ? 'var(--ft-accent)' : 'transparent',
                  color: view === 'map' ? 'var(--ft-bg)' : 'var(--ft-text-secondary)',
                  fontFamily: 'inherit',
                }}
              >🗺 Map</button>
            </div>
            <Link href="/events/create" className="ev-create-btn">
              + Create Event
            </Link>
          </div>
        </div>

        {/* Globalisation — location filter */}
        <div style={{ marginBottom: '0.9rem' }}>
          <LocationFilter
            location={filterLoc}
            onLocationChange={setFilterLoc}
            radiusKm={radiusKm}
            onRadiusChange={setRadiusKm}
            country={countryFilter}
            onCountryChange={setCountryFilter}
            countryOptions={countryOptions}
          />
        </div>

        {/* Filters */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginBottom: '1.5rem' }}>
          {/* Mode + Price + Time */}
          <div className="ev-filter-row">
            {(['all','online','in-person'] as ModeFilter[]).map(f => (
              <button key={f} onClick={() => setModeFilter(f)} style={pillStyle(modeFilter === f)}>
                {f === 'all' ? 'All Formats' : f === 'online' ? '💻 Online' : '📍 In-Person'}
              </button>
            ))}
            <div style={{ width: 1, background: 'rgba(148,163,184,0.2)', margin: '0 4px', flexShrink: 0 }} />
            {(['all','free','paid'] as PriceFilter[]).map(f => (
              <button key={f} onClick={() => setPriceFilter(f)} style={pillStyle(priceFilter === f, f === 'free' ? '#34d399' : f === 'paid' ? '#f59e0b' : 'var(--ft-accent)')}>
                {f === 'all' ? 'Any Price' : f === 'free' ? '🟢 Free' : '💳 Paid'}
              </button>
            ))}
            <div style={{ width: 1, background: 'rgba(148,163,184,0.2)', margin: '0 4px', flexShrink: 0 }} />
            {(['all','this-week','this-month'] as TimeFilter[]).map(f => (
              <button key={f} onClick={() => setTimeFilter(f)} style={pillStyle(timeFilter === f)}>
                {f === 'all' ? 'All Upcoming' : f === 'this-week' ? 'This Week' : 'This Month'}
              </button>
            ))}
          </div>

          {/* Category pills */}
          <div className="ev-filter-row">
            {CATEGORIES.map(c => (
              <button key={c} onClick={() => setCatFilter(c)} style={pillStyle(catFilter === c, CAT_COLORS[c] ?? 'var(--ft-accent)')}>
                {c}
              </button>
            ))}
          </div>
        </div>

        {/* Load error banner — visible whenever the events query failed,
            so schema drift / RLS / missing columns are surfaced instead
            of producing a silent "No events found" dead-end. */}
        {loadError && !loading && (
          <div
            role="alert"
            style={{
              background: 'rgba(248,113,113,0.08)',
              border: '1px solid rgba(248,113,113,0.25)',
              borderRadius: 12,
              padding: '0.85rem 1rem',
              marginBottom: '1rem',
              color: 'var(--ft-danger-text)',
              fontSize: '0.85rem',
              lineHeight: 1.5,
              display: 'flex',
              alignItems: 'flex-start',
              gap: '0.65rem',
            }}
          >
            <span style={{ flexShrink: 0, fontSize: '1.1rem' }}>⚠️</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 700, marginBottom: '0.2rem', color: 'var(--ft-danger)' }}>
                Couldn&rsquo;t load events
              </div>
              <div style={{ wordBreak: 'break-word' }}>{loadError}</div>
            </div>
          </div>
        )}

        {/* Grid or empty state */}
        {loading ? (
          <div className="ev-grid">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} style={{ background: 'var(--ft-surface)', borderRadius: 16, height: 340, opacity: 0.5 }}>
                <div style={{ height: 120, background: 'var(--ft-border-strong)', borderRadius: '16px 16px 0 0' }} />
                <div style={{ padding: '1rem' }}>
                  <div style={{ height: 14, background: 'var(--ft-border-strong)', borderRadius: 6, marginBottom: 8, width: '80%' }} />
                  <div style={{ height: 12, background: 'var(--ft-border-strong)', borderRadius: 6, width: '60%' }} />
                </div>
              </div>
            ))}
          </div>
        ) : sorted.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '4rem 1rem' }}>
            <div style={{ fontSize: '3.5rem', marginBottom: '1rem' }}>📅</div>
            <h2 style={{ fontSize: '1.4rem', fontWeight: 800, marginBottom: '0.5rem', color: 'var(--ft-text)' }}>No events found</h2>
            <p style={{ color: 'var(--ft-text-tertiary)', marginBottom: '1.5rem', fontSize: '0.95rem' }}>
              {catFilter !== 'All' || modeFilter !== 'all' || priceFilter !== 'all' || timeFilter !== 'all' || filterLoc.latitude != null || countryFilter
                ? 'Try adjusting your filters — or be the first to create an event in this category.'
                : 'No upcoming events yet — why not create one?'}
            </p>
            <Link href="/events/create" style={{ display: 'inline-block', background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', color: '#fff', padding: '0.75rem 1.75rem', borderRadius: 10, fontWeight: 700, textDecoration: 'none', fontSize: '0.95rem' }}>
              Create an Event →
            </Link>
          </div>
        ) : view === 'map' ? (
          <EventsMap
            events={mapEvents}
            height={520}
            center={filterLoc.latitude != null && filterLoc.longitude != null
              ? { lat: filterLoc.latitude, lng: filterLoc.longitude, zoom: 8 }
              : undefined}
          />
        ) : (
          <div className="ev-grid">
            {sorted.map(ev => (
              <EventCard key={ev.id} ev={ev} onAttend={handleAttend} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
