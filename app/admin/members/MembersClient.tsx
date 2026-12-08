'use client'

import Link from 'next/link'
import { type FormEvent, useEffect, useState } from 'react'
import styles from './MembersClient.module.css'

type MemberRow = {
  id: string
  name: string
  email: string | null
  username: string | null
  accountType: string | null
  country: string | null
  region: string | null
  city: string | null
  createdAt: string | null
  accountStatus: 'active' | 'deleted'
  verificationStatus: string
  profileSetup: { status: string; completionPercent: number | null; missingItems: string[] }
  trustCoinBalance: number | null
}

type MemberResponse = {
  members: MemberRow[]
  pagination: { page: number; pageSize: number; total: number; totalPages: number }
  warnings: string[]
  notes: string[]
}

function formatDate(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleDateString('en-IE', { dateStyle: 'medium', timeZone: 'Europe/Dublin' })
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  return (words.length > 1
    ? `${words[0][0]}${words[words.length - 1][0]}`
    : words[0]?.slice(0, 2) ?? '?').toUpperCase()
}

function label(value: string): string {
  return value.replace(/[_-]/g, ' ').replace(/\b\w/g, character => character.toUpperCase())
}

function VerificationPill({ value }: { value: string }) {
  const text = value === 'verified'
    ? 'Verified'
    : value === 'submitted'
      ? 'Review pending'
      : value === 'pending'
        ? 'Pending'
        : value === 'draft'
          ? 'Draft'
          : value === 'none'
            ? 'Not started'
            : value === 'rejected'
              ? 'Rejected'
              : 'Unverified'
  const tone = value === 'verified' ? styles.good : value === 'submitted' || value === 'pending' ? styles.warning : value === 'rejected' ? styles.bad : styles.neutral
  return <span className={`${styles.pill} ${tone}`}>{text}</span>
}

export default function MembersClient() {
  const [searchDraft, setSearchDraft] = useState('')
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('active')
  const [verification, setVerification] = useState('all')
  const [accountType, setAccountType] = useState('all')
  const [page, setPage] = useState(1)
  const [payload, setPayload] = useState<MemberResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ page: String(page), pageSize: '25', status, verification, accountType })
    if (search) params.set('q', search)

    async function load() {
      setLoading(true)
      setError('')
      try {
        const response = await fetch(`/api/admin/members?${params.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        const body = await response.json() as MemberResponse & { error?: string }
        if (!response.ok) {
          throw new Error(body.error ?? (response.status === 403 ? 'Admin access is required.' : `Member records could not be loaded (${response.status}).`))
        }
        setPayload(body)
      } catch (cause) {
        if (controller.signal.aborted) return
        setPayload(null)
        setError(cause instanceof Error ? cause.message : 'Member records could not be loaded.')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }

    void load()
    return () => controller.abort()
  }, [page, search, status, verification, accountType])

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPage(1)
    setSearch(searchDraft.trim())
  }

  const pagination = payload?.pagination
  const start = pagination && pagination.total > 0 ? (pagination.page - 1) * pagination.pageSize + 1 : 0
  const end = pagination ? Math.min(pagination.page * pagination.pageSize, pagination.total) : 0

  return (
    <main className={styles.page} id="main-content">
      <div className={styles.topline}>
        <Link className={styles.back} href="/admin">← Admin overview</Link>
        <span className={styles.access}>David-only · Read only</span>
      </div>

      <header className={styles.header}>
        <div>
          <div className={styles.eyebrow}>MEMBER INTELLIGENCE</div>
          <h1>Member CRM</h1>
          <p>Find a member and inspect profile, verification, marketplace, and tracked-activity records.</p>
        </div>
        <div className={styles.headerMeta}>
          <span className={styles.liveDot} aria-hidden="true" />
          <span>Private admin workspace</span>
        </div>
      </header>

      <section className={styles.filters} aria-label="Member filters">
        <form onSubmit={submitSearch} className={styles.searchForm}>
          <label htmlFor="member-search">Search members</label>
          <div className={styles.searchRow}>
            <input
              id="member-search"
              type="search"
              value={searchDraft}
              onChange={event => setSearchDraft(event.target.value)}
              placeholder="Name, username, or email"
              autoComplete="off"
              spellCheck={false}
              maxLength={120}
            />
            <button type="submit">Search</button>
          </div>
        </form>
        <label className={styles.filterField}>
          Account status
          <select value={status} onChange={event => { setStatus(event.target.value); setPage(1) }}>
            <option value="active">Active profiles</option>
            <option value="deleted">Deleted profiles</option>
            <option value="all">All profiles</option>
          </select>
        </label>
        <label className={styles.filterField}>
          Verification
          <select value={verification} onChange={event => { setVerification(event.target.value); setPage(1) }}>
            <option value="all">All states</option>
            <option value="verified">Verified</option>
            <option value="submitted">Submitted</option>
            <option value="unverified">Unverified</option>
            <option value="rejected">Rejected</option>
          </select>
        </label>
        <label className={styles.filterField}>
          Account type
          <select value={accountType} onChange={event => { setAccountType(event.target.value); setPage(1) }}>
            <option value="all">All types</option>
            <option value="individual">Individual</option>
            <option value="business">Business</option>
          </select>
        </label>
      </section>

      <div className={styles.resultBar} aria-live="polite">
        <div>
          <strong>{pagination ? pagination.total.toLocaleString('en-IE') : '—'}</strong>
          <span>matching member records</span>
        </div>
        <span>{loading ? 'Refreshing records…' : pagination ? `Showing ${start}–${end}` : 'Awaiting data'}</span>
      </div>

      {error ? <div className={styles.error} role="alert">{error}</div> : null}
      {payload?.warnings.map(warning => <div className={styles.warningBanner} role="status" key={warning}>{warning}</div>)}
      {loading && !payload ? <div className={styles.empty}>Loading member records…</div> : null}

      {!loading && payload?.members.length === 0 ? (
        <div className={styles.empty}>
          <h2>No members match these filters</h2>
          <p>Clear the search or choose another account status or verification filter.</p>
        </div>
      ) : null}

      {payload?.members.length ? (
        <section className={styles.list} aria-label="Member records" aria-busy={loading}>
          {payload.members.map(member => {
            const location = [member.city, member.region, member.country].filter(Boolean).join(', ')
            const setupLabel = member.profileSetup.status === 'legacy_or_untracked'
              ? 'Legacy · unmeasured'
              : member.profileSetup.status === 'needs_attention'
                ? `${member.profileSetup.completionPercent ?? '—'}% set up`
                : member.profileSetup.status === 'deleted'
                  ? 'Deleted'
                  : 'Complete'

            return (
              <article className={styles.memberCard} key={member.id}>
                <div className={styles.identity}>
                  <div className={styles.avatar} aria-hidden="true">{initials(member.name)}</div>
                  <div className={styles.nameBlock}>
                    <Link href={`/admin/members/${member.id}`} className={styles.memberName}>{member.name}</Link>
                    <span>{member.email ?? 'No email on profile'}</span>
                    {member.username ? <small>@{member.username}</small> : null}
                  </div>
                </div>
                <div className={styles.cell}>
                  <span className={styles.cellLabel}>Verification</span>
                  <VerificationPill value={member.verificationStatus} />
                </div>
                <div className={styles.cell}>
                  <span className={styles.cellLabel}>Account</span>
                  <strong>{member.accountType ? label(member.accountType) : 'Not recorded'}</strong>
                  <span className={`${styles.pill} ${member.accountStatus === 'deleted' ? styles.bad : styles.neutral}`}>
                    {member.accountStatus === 'deleted' ? 'Deleted' : 'Active profile'}
                  </span>
                </div>
                <div className={styles.cell}>
                  <span className={styles.cellLabel}>Joined</span>
                  <strong>{formatDate(member.createdAt)}</strong>
                </div>
                <div className={styles.cell}>
                  <span className={styles.cellLabel}>Location</span>
                  <strong>{location || 'Not set'}</strong>
                </div>
                <div className={styles.cell}>
                  <span className={styles.cellLabel}>TrustCoins</span>
                  <strong>{member.trustCoinBalance == null ? 'Unavailable' : `₮${member.trustCoinBalance.toLocaleString('en-IE')}`}</strong>
                </div>
                <div className={styles.cell}>
                  <span className={styles.cellLabel}>Profile setup</span>
                  <strong>{setupLabel}</strong>
                </div>
                <Link href={`/admin/members/${member.id}`} className={styles.viewLink} aria-label={`View ${member.name}`}>
                  View profile <span aria-hidden="true">→</span>
                </Link>
              </article>
            )
          })}
        </section>
      ) : null}

      <nav className={styles.pagination} aria-label="Member result pages">
        <button type="button" onClick={() => setPage(current => Math.max(1, current - 1))} disabled={!pagination || pagination.page <= 1 || loading}>
          Previous
        </button>
        <span>{pagination ? `Page ${pagination.page} of ${pagination.totalPages}` : 'Page —'}</span>
        <button type="button" onClick={() => setPage(current => current + 1)} disabled={!pagination || pagination.page >= pagination.totalPages || loading}>
          Next
        </button>
      </nav>

      <details className={styles.coverage}>
        <summary>Data coverage and limits</summary>
        <ul>{payload?.notes.map(note => <li key={note}>{note}</li>)}</ul>
        <p>Historical login history, per-member transaction value, and Trust Score are not inferred here. Open a member for source coverage and tracked-activity limits.</p>
      </details>
    </main>
  )
}
