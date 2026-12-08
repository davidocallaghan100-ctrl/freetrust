'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import styles from '../MembersClient.module.css'
import detailStyles from './MemberDetailClient.module.css'

type MemberDetailResponse = {
  member: {
    id: string
    name: string
    email: string | null
    username: string | null
    accountType: string | null
    country: string | null
    region: string | null
    city: string | null
    createdAt: string | null
    lastSeenAt: string | null
    accountStatus: string
    verificationStatus: string
    onboardingComplete: boolean | null
    profileSetup: { status: string; completionPercent: number | null; missingItems: string[] }
    referralCode: string | null
    referredBy: string | null
    bio: string | null
    location: string | null
    avatarUrl: string | null
    hobbies: string[]
    communicationPreferences: { emailNotifications: string; marketingEmails: string; unsubscribed: string }
    referringMember: { id: string; name: string | null; username: string | null } | null
    trustCoins: { balance: number; lifetime: number } | null
  }
  activity: Record<string, number | null | undefined>
  trackedEvents: { event_type: string; entity_type: string | null; created_at: string }[]
  coverage: Record<string, string>
  warnings: string[]
}

function dateTime(value: string | null): string {
  if (!value) return 'Not recorded'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? 'Not recorded'
    : date.toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Dublin' })
}

function metric(value: number | null | undefined): string {
  return value == null ? 'Unavailable' : value.toLocaleString('en-IE')
}

function label(value: string): string {
  return value.replace(/[_-]/g, ' ').replace(/\b\w/g, character => character.toUpperCase())
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  return (words.length > 1
    ? `${words[0][0]}${words[words.length - 1][0]}`
    : words[0]?.slice(0, 2) ?? '?').toUpperCase()
}

function Metric({ title, value, sub }: { title: string; value: string; sub?: string }) {
  return <div className={detailStyles.metric}><span>{title}</span><strong>{value}</strong>{sub ? <small>{sub}</small> : null}</div>
}

export default function MemberDetailClient({ memberId }: { memberId: string }) {
  const [payload, setPayload] = useState<MemberDetailResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      setLoading(true)
      setError('')
      try {
        const response = await fetch(`/api/admin/members/${encodeURIComponent(memberId)}`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        const body = await response.json() as MemberDetailResponse & { error?: string }
        if (!response.ok) {
          throw new Error(body.error ?? (response.status === 404 ? 'Member record not found.' : `Member profile could not be loaded (${response.status}).`))
        }
        setPayload(body)
      } catch (cause) {
        if (controller.signal.aborted) return
        setPayload(null)
        setError(cause instanceof Error ? cause.message : 'Member profile could not be loaded.')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void load()
    return () => controller.abort()
  }, [memberId])

  const member = payload?.member
  const location = member ? [member.city, member.region, member.country].filter(Boolean).join(', ') : ''
  const setupLabel = member?.profileSetup.status === 'legacy_or_untracked'
    ? 'Legacy / not scored'
    : member?.profileSetup.status === 'needs_attention'
      ? `${member.profileSetup.completionPercent ?? '—'}% complete`
      : member?.profileSetup.status === 'deleted'
        ? 'Deleted profile'
        : 'Complete'

  return (
    <main className={`${styles.page} ${detailStyles.detailPage}`} id="main-content">
      <div className={styles.topline}>
        <Link className={styles.back} href="/admin/members">← Back to Member CRM</Link>
        <span className={styles.access}>David-only · Read only</span>
      </div>
      {loading && !payload ? <div className={styles.empty}>Loading member profile…</div> : null}
      {error ? <div className={styles.error} role="alert">{error}</div> : null}

      {member ? (
        <>
          <header className={detailStyles.profileHero}>
            <div className={detailStyles.heroIdentity}>
              <div className={detailStyles.avatar} aria-hidden="true">{initials(member.name)}</div>
              <div className={detailStyles.identityText}>
                <div className={detailStyles.eyebrow}>MEMBER PROFILE · READ ONLY</div>
                <h1>{member.name}</h1>
                <p>{member.email ?? 'No email on profile'}{member.username ? ` · @${member.username}` : ''}</p>
                <div className={detailStyles.badges}>
                  <span className={`${styles.pill} ${member.verificationStatus === 'verified' ? styles.good : styles.neutral}`}>{label(member.verificationStatus)}</span>
                  <span className={`${styles.pill} ${member.accountStatus === 'deleted' ? styles.bad : styles.neutral}`}>{label(member.accountStatus)} profile</span>
                  <span className={`${styles.pill} ${styles.neutral}`}>{member.accountType ? label(member.accountType) : 'Account type not recorded'}</span>
                </div>
              </div>
            </div>
            <div className={detailStyles.heroMeta}>
              <span>Member ID</span><code>{member.id}</code>
              <span>Registered</span><strong>{dateTime(member.createdAt)}</strong>
              <span>Last seen</span><strong>{dateTime(member.lastSeenAt)}</strong>
            </div>
          </header>

          {payload.warnings.map(warning => <div className={styles.warningBanner} role="status" key={warning}>{warning}</div>)}

          <section className={detailStyles.section} aria-labelledby="journey-heading" aria-busy={loading}>
            <div className={detailStyles.sectionHeader}>
              <div><h2 id="journey-heading">Member journey</h2><p>Counts are source-backed records, not measures of financial value.</p></div>
            </div>
            <div className={detailStyles.metricsGrid}>
              <Metric title="Profile setup" value={setupLabel} sub={member.profileSetup.status === 'legacy_or_untracked' ? 'Legacy signups are not assigned a score' : `${member.profileSetup.missingItems.length} required items missing`} />
              <Metric title="Products" value={metric(payload.activity.products)} sub={`${metric(payload.activity.activeProducts)} active`} />
              <Metric title="Services" value={metric(payload.activity.services)} sub={`${metric(payload.activity.activeServices)} active`} />
              <Metric title="Buyer orders" value={metric(payload.activity.buyerOrders)} />
              <Metric title="Direct seller orders" value={metric(payload.activity.directSellerOrders)} />
              <Metric title="Seller basket items" value={metric(payload.activity.sellerBasketItems)} sub="Item rows, not parent orders" />
              <Metric title="Reviews given" value={metric(payload.activity.reviewsGiven)} />
              <Metric title="Reviews received" value={metric(payload.activity.reviewsReceived)} />
              <Metric title="Feed posts" value={metric(payload.activity.feedPosts)} />
              <Metric title="Feed comments" value={metric(payload.activity.feedComments)} />
              <Metric title="Referrals" value={metric(payload.activity.referrals)} sub={`${metric(payload.activity.completedReferrals)} completed`} />
              <Metric title="TrustCoins" value={member.trustCoins ? `₮${member.trustCoins.balance.toLocaleString('en-IE')}` : 'Unavailable'} sub={member.trustCoins ? `Lifetime earned: ₮${member.trustCoins.lifetime.toLocaleString('en-IE')}` : 'No balance row available'} />
            </div>
          </section>

          <div className={detailStyles.twoColumns}>
            <section className={detailStyles.section} aria-labelledby="profile-heading">
              <div className={detailStyles.sectionHeader}><div><h2 id="profile-heading">Profile details</h2><p>Current profile fields only</p></div></div>
              <dl className={detailStyles.definitionList}>
                <div><dt>Location</dt><dd>{member.location || location || 'Not set'}</dd></div>
                <div><dt>Hobbies</dt><dd>{member.hobbies.length ? member.hobbies.join(', ') : 'Not recorded'}</dd></div>
                <div><dt>Referral code</dt><dd>{member.referralCode ?? 'Not recorded'}</dd></div>
                <div>
                  <dt>Referred by</dt>
                  <dd>
                    {member.referringMember
                      ? <><Link href={`/admin/members/${member.referringMember.id}`}>{member.referringMember.name ?? 'Member unavailable'}</Link>{member.referringMember.username ? ` · @${member.referringMember.username}` : ''}</>
                      : member.referredBy ? 'Referrer record unavailable' : 'No referrer recorded'}
                  </dd>
                </div>
                <div><dt>Profile bio</dt><dd>{member.bio || 'Not set'}</dd></div>
              </dl>
            </section>

            <section className={detailStyles.section} aria-labelledby="communication-heading">
              <div className={detailStyles.sectionHeader}><div><h2 id="communication-heading">Communication preferences</h2><p>Preference fields are informational only</p></div></div>
              <dl className={detailStyles.definitionList}>
                <div><dt>Email notifications</dt><dd>{label(member.communicationPreferences.emailNotifications)}</dd></div>
                <div><dt>Marketing emails</dt><dd>{label(member.communicationPreferences.marketingEmails)}</dd></div>
                <div><dt>Email unsubscribed</dt><dd>{label(member.communicationPreferences.unsubscribed)}</dd></div>
              </dl>
              <p className={detailStyles.caution}>No communication is sent from this screen. Unrecorded values remain “Not recorded”; they are not treated as consent.</p>
            </section>
          </div>

          {member.profileSetup.missingItems.length ? (
            <section className={detailStyles.section} aria-labelledby="setup-heading">
              <div className={detailStyles.sectionHeader}><div><h2 id="setup-heading">Profile setup items to review</h2><p>Computed using the shared signup-completion rules</p></div></div>
              <div className={detailStyles.missingItems}>{member.profileSetup.missingItems.map(item => <span key={item}>{label(item)}</span>)}</div>
            </section>
          ) : null}

          <section className={detailStyles.section} aria-labelledby="history-heading">
            <div className={detailStyles.sectionHeader}>
              <div><h2 id="history-heading">Tracked activity</h2><p>Only events recorded with this member as the actor</p></div>
              <span className={detailStyles.historyCount}>{payload.trackedEvents.length} recent events · maximum 50</span>
            </div>
            {payload.trackedEvents.length ? (
              <ol className={detailStyles.timeline}>
                {payload.trackedEvents.map((event, index) => (
                  <li key={`${event.created_at}-${index}`}>
                    <span className={detailStyles.timelineDot} aria-hidden="true" />
                    <div><strong>{label(event.event_type)}</strong><small>{event.entity_type ? label(event.entity_type) : 'Event'} · {dateTime(event.created_at)}</small></div>
                  </li>
                ))}
              </ol>
            ) : <div className={detailStyles.empty}>No actor-attributed analytics events were returned. This does not prove the member had no activity; many platform actions are not logged to this table.</div>}
          </section>

          <section className={detailStyles.section} aria-labelledby="coverage-heading">
            <div className={detailStyles.sectionHeader}><div><h2 id="coverage-heading">Data coverage notes</h2><p>Unavailable metrics are intentionally not inferred</p></div></div>
            <ul className={detailStyles.coverageList}>
              {Object.entries(payload.coverage).map(([key, value]) => <li key={key}><strong>{label(key)}:</strong> {value}</li>)}
            </ul>
          </section>
        </>
      ) : null}
    </main>
  )
}
