'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'

type OwnerType = 'business' | 'organisation'
type ManagedEntity = {
  ownerType: OwnerType
  ownerId: string
  label: string
  availablePlans?: Array<'professional' | 'business'>
}
type Subscription = {
  plan?: 'professional' | 'business' | string | null
  status?: string | null
  billingInterval?: 'month' | 'year' | string | null
  currentPeriodEnd?: string | null
  cancelAtPeriodEnd?: boolean | null
  scheduledChange?: {
    plan: 'professional' | 'business'
    billingInterval: 'month' | 'year'
    effectiveAt: string | null
  } | null
}

function displayDate(value?: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('en-IE', { dateStyle: 'medium' })
}

function planLabel(plan?: string | null) {
  if (plan === 'professional') return 'Professional'
  if (plan === 'business') return 'Business'
  return 'Free account'
}

export default function UpgradePage() {
  const [entities, setEntities] = useState<ManagedEntity[]>([])
  const [selectedKey, setSelectedKey] = useState('')
  const [selectedPlan, setSelectedPlan] = useState<'professional' | 'business'>('professional')
  const [subscription, setSubscription] = useState<Subscription | null>(null)
  const [billingInterval, setBillingInterval] = useState<'month' | 'year'>('month')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const selectedEntity = useMemo(
    () => entities.find(entity => `${entity.ownerType}:${entity.ownerId}` === selectedKey) ?? null,
    [entities, selectedKey],
  )
  const targetPlan = selectedPlan
  const isManageableSubscription = ['active', 'trialing', 'past_due'].includes(subscription?.status ?? '')
  const professionalPrice = billingInterval === 'year' ? 190 : 19
  const businessPrice = billingInterval === 'year' ? 490 : 49

  const loadSubscription = useCallback(async (entity: ManagedEntity) => {
    setSubscription(null)
    const query = new URLSearchParams({ ownerType: entity.ownerType, ownerId: entity.ownerId })
    const response = await fetch(`/api/billing/subscription?${query}`, { cache: 'no-store' })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload.error ?? 'Could not load the current subscription.')
    const nextSubscription = payload.subscription ?? null
    setSubscription(nextSubscription)
    if (nextSubscription?.plan === 'professional' || nextSubscription?.plan === 'business') {
      setSelectedPlan(nextSubscription.plan)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError('')
      try {
        const response = await fetch('/api/billing/entities', { cache: 'no-store' })
        const payload = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(payload.error ?? 'Sign in to manage a FreeTrust plan.')
        const next = Array.isArray(payload.entities) ? payload.entities as ManagedEntity[] : []
        if (cancelled) return
        setEntities(next)
        const first = next[0]
        if (first) {
          setSelectedKey(`${first.ownerType}:${first.ownerId}`)
          setSelectedPlan(first.availablePlans?.[0] ?? 'professional')
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load billing details.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [loadSubscription])

  useEffect(() => {
    if (!selectedEntity) return
    let cancelled = false
    setError('')
    loadSubscription(selectedEntity).catch(err => {
      if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the current subscription.')
    })
    return () => { cancelled = true }
  }, [loadSubscription, selectedEntity])

  const manageBilling = async () => {
    if (!selectedEntity) return
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/billing/portal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerType: selectedEntity.ownerType, ownerId: selectedEntity.ownerId }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error ?? 'Billing portal is unavailable.')
      if (typeof payload.url !== 'string') throw new Error('Stripe did not return a billing portal URL.')
      window.location.assign(payload.url)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open billing settings.')
      setBusy(false)
    }
  }

  const startOrChangePlan = async (plan: 'professional' | 'business' = targetPlan) => {
    if (!selectedEntity) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(isManageableSubscription ? '/api/billing/change' : '/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerType: selectedEntity.ownerType,
          ownerId: selectedEntity.ownerId,
          plan,
          billingInterval,
        }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error ?? 'Could not start secure checkout.')
      if (typeof payload.url === 'string') {
        window.location.assign(payload.url)
      } else if (payload.subscription) {
        setSubscription(payload.subscription as Subscription)
        const effectiveAt = typeof payload.effectiveAt === 'string' ? displayDate(payload.effectiveAt) : null
        setNotice(payload.scheduled && effectiveAt
          ? `Your ${plan === 'professional' ? 'Professional' : 'Business'} plan change is scheduled for ${effectiveAt}.`
          : 'Your subscription change was confirmed by Stripe.')
        setBusy(false)
      } else {
        throw new Error('Stripe did not return a Checkout or subscription confirmation.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start secure checkout.')
      setBusy(false)
    }
  }

  return (
    <main className="ft-upgrade-page">
      <style>{`
        .ft-upgrade-page{min-height:100vh;background:var(--ft-bg);color:var(--ft-text);padding:clamp(1rem,3vw,2.5rem);padding-top:calc(var(--guest-top-inset,0px) + 1.5rem);font-family:system-ui,sans-serif}
        .ft-upgrade-wrap{max-width:1060px;margin:0 auto}
        .ft-upgrade-hero{padding:clamp(1.25rem,4vw,2.5rem);border:1px solid rgba(56,189,248,.18);border-radius:24px;background:radial-gradient(circle at 85% 10%,rgba(13,148,136,.19),transparent 18rem),linear-gradient(145deg,rgba(15,23,42,.96),rgba(7,17,31,.96));margin-bottom:1.2rem}
        .ft-upgrade-kicker{color:var(--ft-accent);font-size:.72rem;font-weight:850;letter-spacing:.12em;text-transform:uppercase}
        .ft-upgrade-title{font-size:clamp(1.65rem,4vw,2.55rem);line-height:1.08;letter-spacing:-.045em;margin:.55rem 0 .7rem}
        .ft-upgrade-sub{max-width:680px;color:var(--ft-text-secondary);line-height:1.65;margin:0}
        .ft-upgrade-controls{display:flex;align-items:end;justify-content:space-between;gap:1rem;flex-wrap:wrap;padding:1rem;background:var(--ft-surface);border:1px solid var(--ft-border-strong);border-radius:16px;margin:1rem 0}
        .ft-upgrade-field{display:grid;gap:.4rem;min-width:min(100%,280px);flex:1}.ft-upgrade-field label{font-size:.76rem;color:var(--ft-text-tertiary);font-weight:750}
        .ft-upgrade-field select{font:inherit;font-size:16px;color:var(--ft-text);background:var(--ft-bg);border:1px solid var(--ft-border-strong);border-radius:10px;min-height:46px;padding:.65rem .8rem;width:100%}
        .ft-upgrade-toggle{display:flex;gap:4px;background:var(--ft-bg);border:1px solid var(--ft-border-strong);padding:4px;border-radius:12px}.ft-upgrade-toggle button{font:inherit;border:0;border-radius:9px;padding:.65rem .9rem;min-height:44px;background:transparent;color:var(--ft-text-secondary);font-weight:750;cursor:pointer}.ft-upgrade-toggle button[aria-pressed="true"]{background:rgba(56,189,248,.16);color:var(--ft-accent)}
        .ft-upgrade-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1rem;align-items:stretch}.ft-upgrade-grid.personal{grid-template-columns:repeat(2,minmax(0,1fr))}.ft-upgrade-card{display:flex;flex-direction:column;background:var(--ft-surface);border:1px solid var(--ft-border-strong);border-radius:18px;padding:1.25rem;min-width:0}.ft-upgrade-card.featured{border-color:rgba(56,189,248,.5);box-shadow:0 16px 44px rgba(2,132,199,.12)}.ft-upgrade-card h2{font-size:1.1rem;margin:0}.ft-upgrade-price{font-size:2rem;font-weight:900;letter-spacing:-.05em;margin:1rem 0 .2rem}.ft-upgrade-price small{font-size:.85rem;color:var(--ft-text-tertiary);font-weight:600;letter-spacing:0}.ft-upgrade-card p{color:var(--ft-text-secondary);line-height:1.55;font-size:.85rem}.ft-upgrade-features{display:grid;gap:.65rem;padding:0;margin:1rem 0 1.25rem;list-style:none;color:var(--ft-text-secondary);font-size:.82rem;line-height:1.45;flex:1}.ft-upgrade-features li:before{content:'✓';color:#34d399;font-weight:900;margin-right:.55rem}.ft-upgrade-action{display:flex;align-items:center;justify-content:center;text-align:center;min-height:46px;border:1px solid rgba(56,189,248,.28);border-radius:10px;background:rgba(56,189,248,.1);color:var(--ft-accent);font:inherit;font-size:.86rem;font-weight:800;text-decoration:none;padding:.55rem .75rem;cursor:pointer}.ft-upgrade-action.primary{background:var(--ft-accent);color:#04111f;border-color:transparent}.ft-upgrade-action:disabled{opacity:.6;cursor:wait}.ft-upgrade-status,.ft-upgrade-alert{padding:.85rem 1rem;border-radius:12px;border:1px solid var(--ft-border-strong);background:var(--ft-surface);color:var(--ft-text-secondary);font-size:.84rem;line-height:1.5;margin:.85rem 0}.ft-upgrade-alert{border-color:rgba(248,113,113,.35);color:#fecaca}.ft-upgrade-links{display:flex;flex-wrap:wrap;gap:.7rem;margin-top:1rem}.ft-upgrade-links a{min-height:44px;display:inline-flex;align-items:center;color:var(--ft-accent);font-weight:700;font-size:.83rem;text-decoration:none}
        @media(max-width:760px){.ft-upgrade-grid,.ft-upgrade-grid.personal{grid-template-columns:1fr}.ft-upgrade-card{padding:1.1rem}.ft-upgrade-controls{align-items:stretch}.ft-upgrade-toggle{width:100%}.ft-upgrade-toggle button{flex:1}}
      `}</style>

      <div className="ft-upgrade-wrap">
        <section className="ft-upgrade-hero">
          <div className="ft-upgrade-kicker">FreeTrust plans</div>
          <h1 className="ft-upgrade-title">Upgrade Your FreeTrust Account</h1>
          <p className="ft-upgrade-sub">Choose a plan for a business or organisation you manage. Paid access is activated only after Stripe confirms payment server-side.</p>
        </section>

        {loading ? <div className="ft-upgrade-status">Loading your managed accounts…</div> : null}
        {!loading && entities.length > 0 ? (
          <section className="ft-upgrade-controls" aria-label="Plan options">
            <div className="ft-upgrade-field">
              <label htmlFor="ft-upgrade-entity">Business or organisation</label>
              <select
                id="ft-upgrade-entity"
                value={selectedKey}
                onChange={event => {
                  setSelectedKey(event.target.value)
                  setSubscription(null)
                  setSelectedPlan('professional')
                  setError('')
                }}
              >
                {entities.map(entity => (
                  <option key={`${entity.ownerType}:${entity.ownerId}`} value={`${entity.ownerType}:${entity.ownerId}`}>
                    {entity.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="ft-upgrade-field" style={{ flex: '0 1 auto' }}>
              <label>Billing frequency</label>
              <div className="ft-upgrade-toggle" role="group" aria-label="Billing frequency">
                <button type="button" aria-pressed={billingInterval === 'month'} onClick={() => setBillingInterval('month')}>Monthly</button>
                <button type="button" aria-pressed={billingInterval === 'year'} onClick={() => setBillingInterval('year')}>Annual · 2 months free</button>
              </div>
            </div>
          </section>
        ) : null}

        {error ? <div className="ft-upgrade-alert" role="alert">{error}</div> : null}
        {notice ? <div className="ft-upgrade-status" role="status">{notice}</div> : null}
        {subscription ? (
          <div className="ft-upgrade-status" aria-live="polite">
            Current plan for <strong>{selectedEntity?.label}</strong>: <strong>{planLabel(subscription.plan)}</strong>
            {subscription.status ? ` · ${subscription.status.replaceAll('_', ' ')}` : ''}
            {subscription.currentPeriodEnd ? ` · access through ${displayDate(subscription.currentPeriodEnd)}` : ''}
            {subscription.cancelAtPeriodEnd ? ' · cancellation scheduled' : ''}
            {subscription.scheduledChange?.effectiveAt ? ` · plan change effective ${displayDate(subscription.scheduledChange.effectiveAt)}` : ''}
            {isManageableSubscription ? <button className="ft-upgrade-action" type="button" onClick={manageBilling} disabled={busy} style={{ marginTop: '.65rem' }}>{busy ? 'Opening…' : 'Manage billing'}</button> : null}
          </div>
        ) : null}

        {!loading && !entities.length ? <div className="ft-upgrade-status">Sign in and create or manage a FreeTrust business or organisation to choose a subscription.</div> : null}

        {selectedEntity ? (
          <section className="ft-upgrade-grid" aria-label="Subscription plans">
            <article className="ft-upgrade-card">
              <h2>Free account</h2>
              <div className="ft-upgrade-price">€0<small> / month</small></div>
              <p>Core FreeTrust community and marketplace access.</p>
              <ul className="ft-upgrade-features">
                <li>Personal and business profiles remain available on FreeTrust</li>
                <li>Products, services, marketplace and messaging</li>
                <li>Standard newsfeed visibility</li>
                <li>Basic, aggregate analytics</li>
              </ul>
              <Link className="ft-upgrade-action" href="/dashboard/analytics">View analytics</Link>
            </article>

            <article className={`ft-upgrade-card${targetPlan === 'professional' ? ' featured' : ''}`}>
              <h2>Professional</h2>
              <div className="ft-upgrade-price">€{professionalPrice}<small> / {billingInterval === 'year' ? 'year' : 'month'}</small></div>
              <p>For a business or organisation growing its profile, services, and audience.</p>
              <ul className="ft-upgrade-features">
                <li>Advanced profile and engagement analytics</li>
                <li>Privacy-controlled profile visitor history</li>
                <li>Service performance insights</li>
                <li>Professional subscription badge and enhanced promotion tools</li>
              </ul>
              <button className={`ft-upgrade-action${targetPlan === 'professional' ? ' primary' : ''}`} type="button" onClick={() => {
                setSelectedPlan('professional')
                if (subscription?.plan !== 'professional') void startOrChangePlan('professional')
              }} disabled={busy || subscription?.plan === 'professional'}>
                {busy ? 'Connecting to Stripe…' : subscription?.plan === 'professional' ? 'Current plan' : isManageableSubscription ? 'Switch to Professional' : 'Choose Professional'}
              </button>
            </article>

            <article className={`ft-upgrade-card${targetPlan === 'business' ? ' featured' : ''}`}>
              <h2>Business</h2>
              <div className="ft-upgrade-price">€{businessPrice}<small> / {billingInterval === 'year' ? 'year' : 'month'}</small></div>
              <p>For businesses and organisations working with an authorised team.</p>
              <ul className="ft-upgrade-features">
                <li>Professional features for the selected entity</li>
                <li>Business profile, product, service and enquiry analytics</li>
                <li>Shared access for authorised owners and administrators</li>
                <li>Campaign and audience performance insights</li>
              </ul>
              <button className={`ft-upgrade-action${targetPlan === 'business' ? ' primary' : ''}`} type="button" onClick={() => {
                setSelectedPlan('business')
                if (subscription?.plan !== 'business') void startOrChangePlan('business')
              }} disabled={busy || subscription?.plan === 'business'}>
                {busy ? 'Connecting to Stripe…' : subscription?.plan === 'business' ? 'Current plan' : isManageableSubscription ? 'Switch to Business' : 'Choose Business'}
              </button>
            </article>
          </section>
        ) : null}

        <nav className="ft-upgrade-links" aria-label="Plan features">
          <Link href="/dashboard/analytics">Analytics dashboard →</Link>
          <Link href="/dashboard/visitors">Profile visitors →</Link>
          <Link href="/promote">Promote your business →</Link>
          <Link href="/dashboard/business">Business dashboard →</Link>
        </nav>
        <p style={{ color: 'var(--ft-text-tertiary)', fontSize: '.75rem', lineHeight: 1.55, marginTop: '1.25rem' }}>
          Annual plans are billed once yearly at the price shown. Taxes are handled by Stripe Checkout where applicable. Cancelling keeps paid features through the confirmed billing period, subject to payment and refund status.
        </p>
      </div>
    </main>
  )
}
