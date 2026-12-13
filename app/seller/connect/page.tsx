'use client'
import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { COUNTRIES_BY_CODE, countryLabel } from '@/lib/countries'
import { STRIPE_CONNECT_COUNTRY_CODES } from '@/lib/stripe/connect-countries'

const STRIPE_CONNECT_COUNTRIES = STRIPE_CONNECT_COUNTRY_CODES
  .map(code => COUNTRIES_BY_CODE[code])
  .sort((a, b) => a.name.localeCompare(b.name))

export default function SellerConnectPage() {
  const [status, setStatus] = useState<'loading' | 'not_started' | 'pending' | 'complete'>('loading')
  const [info, setInfo] = useState<{ charges_enabled?: boolean; payouts_enabled?: boolean; account_id?: string; account_country?: string | null } | null>(null)
  const [redirecting, setRedirecting] = useState(false)
  const [selectedCountry, setSelectedCountry] = useState('')
  const [replacementCountry, setReplacementCountry] = useState('')
  const [replacementConfirmed, setReplacementConfirmed] = useState(false)
  const [replacingAccount, setReplacingAccount] = useState(false)
  const [replacementMessage, setReplacementMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [paypalEmail, setPaypalEmail] = useState('')
  const [paypalSaving, setPaypalSaving] = useState(false)
  const [paypalMessage, setPaypalMessage] = useState<string | null>(null)

  useEffect(() => {
    checkStatus()
    fetch('/api/paypal/seller', { cache: 'no-store' })
      .then(res => res.ok ? res.json() as Promise<{ paypal_email?: string }> : null)
      .then(data => { if (data) setPaypalEmail(data.paypal_email ?? '') })
      .catch(() => {})
  }, [])

  const savePayPalEmail = async () => {
    setPaypalSaving(true)
    setPaypalMessage(null)
    try {
      const res = await fetch('/api/paypal/seller', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paypal_email: paypalEmail }),
      })
      const data = await res.json() as { paypal_email?: string; error?: string }
      if (!res.ok) throw new Error(data.error ?? 'Could not save PayPal email')
      setPaypalEmail(data.paypal_email ?? paypalEmail)
      setPaypalMessage('PayPal payout email saved.')
    } catch (err) {
      setPaypalMessage(err instanceof Error ? err.message : 'Could not save PayPal email')
    } finally {
      setPaypalSaving(false)
    }
  }

  const checkStatus = async () => {
    try {
      setError(null)
      const res = await fetch('/api/stripe/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'status' }) })
      if (res.status === 404) { setStatus('not_started'); return }
      const data = await res.json()
      if (!res.ok) {
        setError(data.error ?? `Could not check Stripe status (HTTP ${res.status})`)
        setStatus('pending')
        return
      }
      setInfo(data)
      setStatus(data.onboarded ? 'complete' : 'pending')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check Stripe status')
      setStatus('pending')
    }
  }

  const startOnboarding = async () => {
    setRedirecting(true)
    try {
      setError(null)
      const countryQuery = status === 'not_started' ? `?country=${encodeURIComponent(selectedCountry)}` : ''
      const res = await fetch(`/api/stripe/connect${countryQuery}`)
      const data = await res.json()
      if (!res.ok) {
        setError(data.error ?? `Could not start Stripe onboarding (HTTP ${res.status})`)
        return
      }
      if (data.url) window.location.href = data.url
      else if (data.onboarded) { setStatus('complete'); setInfo(data); setRedirecting(false) }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start Stripe onboarding')
    } finally {
      setRedirecting(false)
    }
  }

  const startCountryReplacement = async () => {
    if (!replacementCountry || !replacementConfirmed || replacementCountry === info?.account_country) return
    setReplacingAccount(true)
    setReplacementMessage(null)
    setError(null)
    try {
      const res = await fetch('/api/stripe/connect/replace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ country: replacementCountry, confirm: replacementConfirmed }),
      })
      const data = await res.json() as { url?: string; error?: string }
      if (!res.ok) throw new Error(data.error ?? `Could not start country recovery (HTTP ${res.status})`)
      if (data.url) window.location.href = data.url
      else throw new Error('Stripe did not return a new onboarding link. Refresh Seller Payments to retry safely.')
    } catch (err) {
      setReplacementMessage(err instanceof Error ? err.message : 'Could not start country recovery')
    } finally {
      setReplacingAccount(false)
    }
  }

  const openDashboard = async () => {
    setRedirecting(true)
    try {
      setError(null)
      const res = await fetch('/api/stripe/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'dashboard' }) })
      const data = await res.json()
      if (!res.ok) {
        setError(data.error ?? `Could not open Stripe dashboard (HTTP ${res.status})`)
        return
      }
      if (data.url) window.open(data.url, '_blank')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open Stripe dashboard')
    } finally {
      setRedirecting(false)
    }
  }

  return (
    <div style={{ minHeight: 'calc(100vh - 58px)', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontFamily: 'system-ui', paddingTop: 64, display: 'flex', alignItems: 'flex-start', justifyContent: 'center' }}>
      <div style={{ width: '100%', maxWidth: 520, padding: '2rem 1.5rem' }}>

        {/* Header */}
        <Link href="/profile" style={{ color: 'var(--ft-text-tertiary)', textDecoration: 'none', fontSize: '0.85rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem', marginBottom: '1.5rem' }}>
          ← Back to Profile
        </Link>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.5rem' }}>
          <div style={{ width: 44, height: 44, borderRadius: 12, background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 22 }}>💳</div>
          <div>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 800, lineHeight: 1.2 }}>Seller Payments</h1>
            <p style={{ color: 'var(--ft-text-tertiary)', fontSize: '0.85rem', margin: 0 }}>Powered by Stripe Connect</p>
          </div>
        </div>

        <div style={{ marginTop: '1.5rem', background: 'rgba(37,99,235,0.07)', border: '1px solid rgba(96,165,250,0.22)', borderRadius: 16, padding: '1.25rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
            <span style={{ fontSize: 22 }}>🅿️</span>
            <div>
              <div style={{ fontWeight: 800, fontSize: '0.98rem' }}>PayPal payout details</div>
              <div style={{ color: 'var(--ft-text-tertiary)', fontSize: '0.78rem' }}>Optional until PayPal checkout is enabled for FreeTrust.</div>
            </div>
          </div>
          <p style={{ color: 'var(--ft-text-secondary)', fontSize: '0.82rem', lineHeight: 1.55, margin: '0.75rem 0 0.9rem' }}>
            Add the email address of your PayPal account so PayPal orders can be released to you after the buyer confirms delivery.
          </p>
          <div style={{ display: 'flex', gap: 8, alignItems: 'stretch' }}>
            <input
              type="email"
              value={paypalEmail}
              onChange={event => setPaypalEmail(event.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              style={{ flex: 1, minWidth: 0, border: '1px solid rgba(96,165,250,0.28)', background: 'var(--ft-bg)', color: 'var(--ft-text)', borderRadius: 10, padding: '0.75rem 0.8rem', fontSize: 16 }}
            />
            <button onClick={savePayPalEmail} disabled={paypalSaving || !paypalEmail.trim()} style={{ border: 'none', borderRadius: 10, padding: '0 1rem', background: '#2563eb', color: '#fff', fontWeight: 800, cursor: paypalSaving ? 'wait' : 'pointer', opacity: paypalSaving || !paypalEmail.trim() ? 0.55 : 1 }}>
              {paypalSaving ? 'Saving…' : 'Save'}
            </button>
          </div>
          {paypalMessage && <div style={{ marginTop: 8, color: paypalMessage.includes('saved') ? '#34d399' : '#fca5a5', fontSize: '0.78rem' }}>{paypalMessage}</div>}
        </div>

        {status === 'loading' && (
          <div style={{ textAlign: 'center', padding: '3rem', color: 'var(--ft-text-tertiary)' }}>Checking your account…</div>
        )}

        {error && status !== 'loading' && (
          <div style={{ marginTop: '1.25rem', background: 'rgba(248,113,113,0.08)', border: '1px solid rgba(248,113,113,0.28)', borderRadius: 14, padding: '1rem', color: 'var(--ft-danger-text)', fontSize: '0.86rem', lineHeight: 1.55 }}>
            <strong style={{ color: 'var(--ft-danger-text)' }}>Stripe status needs attention.</strong><br />
            {error}
          </div>
        )}

        {status === 'not_started' && (
          <div style={{ marginTop: '2rem' }}>
            <div style={{ background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.1)', borderRadius: 16, padding: '1.75rem', marginBottom: '1.5rem' }}>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: '0.75rem' }}>Start accepting payments</h2>
              <p style={{ color: 'var(--ft-text-tertiary)', fontSize: '0.88rem', lineHeight: 1.7, marginBottom: '1.25rem' }}>
                Connect your bank account through Stripe to receive payments for your services and products. FreeTrust takes a small platform fee — you keep the rest, paid out directly to your bank.
              </p>
              <label htmlFor="stripe-account-country" style={{ display: 'block', fontSize: '0.88rem', fontWeight: 700, marginBottom: 8 }}>
                Country where your Stripe account is based
              </label>
              <select
                id="stripe-account-country"
                required
                value={selectedCountry}
                onChange={event => setSelectedCountry(event.target.value)}
                style={{ width: '100%', minHeight: 48, marginBottom: 8, padding: '0.7rem 0.8rem', borderRadius: 10, border: '1px solid var(--ft-border-strong)', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontSize: 16 }}
              >
                <option value="">Choose your country</option>
                {STRIPE_CONNECT_COUNTRIES.map(country => (
                  <option key={country.code} value={country.code}>{country.flag} {country.name}</option>
                ))}
              </select>
              <p style={{ color: 'var(--ft-text-tertiary)', fontSize: '0.76rem', lineHeight: 1.55, margin: '0 0 1.25rem' }}>
                Choose the country where your Stripe account and payout details are registered. Stripe locks this country when the account is created. FreeTrust supports Stripe Connect payouts in the EEA, United Kingdom, United States, Canada, and Switzerland.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', marginBottom: '1.5rem' }}>
                {[
                  { icon: '🔒', text: 'Bank-grade security via Stripe' },
                  { icon: '⚡', text: 'Fast payouts — 2 business days' },
                  { icon: '🌍', text: 'EEA, UK, US, Canada & Switzerland' },
                  { icon: '📱', text: 'Apple Pay & Google Pay for buyers' },
                ].map(({ icon, text }) => (
                  <div key={text} style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', fontSize: '0.88rem', color: 'var(--ft-text-secondary)' }}>
                    <span>{icon}</span><span>{text}</span>
                  </div>
                ))}
              </div>
              <button onClick={startOnboarding} disabled={redirecting || !selectedCountry} style={{ width: '100%', background: 'linear-gradient(135deg,var(--ft-accent),#0284c7)', border: 'none', borderRadius: 10, padding: '0.85rem', fontSize: '1rem', fontWeight: 800, color: 'var(--ft-bg)', cursor: redirecting || !selectedCountry ? 'not-allowed' : 'pointer', opacity: redirecting || !selectedCountry ? 0.55 : 1 }}>
                {redirecting ? 'Redirecting to Stripe…' : 'Connect Stripe Account →'}
              </button>
            </div>
            <p style={{ textAlign: 'center', fontSize: '0.75rem', color: 'var(--ft-text-faint)' }}>
              You'll be redirected to Stripe to complete identity verification. This takes about 5 minutes.
            </p>
          </div>
        )}

        {status === 'pending' && (
          <div style={{ marginTop: '2rem' }}>
            <div style={{ background: 'rgba(251,191,36,0.06)', border: '1px solid rgba(251,191,36,0.2)', borderRadius: 16, padding: '1.75rem', marginBottom: '1.5rem' }}>
              <div style={{ fontSize: '2rem', marginBottom: '0.75rem' }}>⏳</div>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: '0.5rem', color: 'var(--ft-warning-text)' }}>Onboarding incomplete</h2>
              <p style={{ color: 'var(--ft-text-tertiary)', fontSize: '0.88rem', lineHeight: 1.7 }}>Your Stripe account has been created but needs more information before you can accept payments.</p>
              {info?.account_country && (
                <p style={{ color: 'var(--ft-text-secondary)', fontSize: '0.82rem', lineHeight: 1.55, margin: '0.75rem 0 0' }}>
                  Current Stripe account country: <strong>{countryLabel(info.account_country)}</strong>. Stripe locks this country when an account is created. Continue below only if this is the country where your Stripe account and payout details are registered.
                </p>
              )}
            </div>
            <button onClick={startOnboarding} disabled={redirecting} style={{ width: '100%', background: '#fbbf24', border: 'none', borderRadius: 10, padding: '0.85rem', fontSize: '1rem', fontWeight: 800, color: '#0f172a', cursor: redirecting ? 'not-allowed' : 'pointer', opacity: redirecting ? 0.7 : 1 }}>
              {redirecting ? 'Redirecting…' : info?.account_country ? `Continue with ${countryLabel(info.account_country)} account →` : 'Complete Setup →'}
            </button>

            <div style={{ marginTop: '1.25rem', background: 'var(--ft-surface)', border: '1px solid var(--ft-border-strong)', borderRadius: 16, padding: '1.25rem' }}>
              <h3 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 800 }}>Need a different payout country?</h3>
              <p style={{ color: 'var(--ft-text-tertiary)', fontSize: '0.82rem', lineHeight: 1.6, margin: '0.55rem 0 1rem' }}>
                Stripe cannot change the country on your existing account. If it is wrong, FreeTrust can try to create a new account in your selected country after checking for payments, transfers, balances, orders, and settlement history. If anything is found or cannot be verified, we will stop for manual review. Your existing Stripe account will not be deleted.
              </p>
              <label htmlFor="stripe-replacement-country" style={{ display: 'block', fontSize: '0.84rem', fontWeight: 700, marginBottom: 7 }}>
                Country where your Stripe account and payout details are registered
              </label>
              <select
                id="stripe-replacement-country"
                value={replacementCountry}
                onChange={event => setReplacementCountry(event.target.value)}
                style={{ width: '100%', minHeight: 48, marginBottom: 10, padding: '0.7rem 0.8rem', borderRadius: 10, border: '1px solid var(--ft-border-strong)', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontSize: 16 }}
              >
                <option value="">Choose a payout country</option>
                {STRIPE_CONNECT_COUNTRIES.map(country => (
                  <option key={country.code} value={country.code} disabled={country.code === info?.account_country}>
                    {country.flag} {country.name}{country.code === info?.account_country ? ' (current account)' : ''}
                  </option>
                ))}
              </select>
              <p style={{ color: 'var(--ft-text-faint)', fontSize: '0.74rem', lineHeight: 1.5, margin: '0 0 0.85rem' }}>
                Options are the countries currently eligible for cross-border payouts from FreeTrust’s Ireland-based Stripe platform, not every country where Stripe operates.
              </p>
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 9, color: 'var(--ft-text-secondary)', fontSize: '0.78rem', lineHeight: 1.5, marginBottom: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={replacementConfirmed}
                  onChange={event => setReplacementConfirmed(event.target.checked)}
                  style={{ marginTop: 2, accentColor: '#2563eb' }}
                />
                <span>I confirm this is the country where my Stripe account or legal entity is registered. I understand this creates a new Stripe account; the old account stays at Stripe and cannot be merged.</span>
              </label>
              {replacementMessage && (
                <div role="alert" style={{ marginBottom: 10, background: 'rgba(248,113,113,0.08)', border: '1px solid rgba(248,113,113,0.28)', borderRadius: 10, padding: '0.75rem', color: 'var(--ft-danger-text)', fontSize: '0.8rem', lineHeight: 1.5 }}>
                  {replacementMessage}
                </div>
              )}
              <button
                type="button"
                onClick={startCountryReplacement}
                disabled={replacingAccount || !replacementCountry || !replacementConfirmed || replacementCountry === info?.account_country}
                style={{ width: '100%', background: '#2563eb', border: 'none', borderRadius: 10, padding: '0.8rem', fontSize: '0.9rem', fontWeight: 800, color: '#fff', cursor: replacingAccount ? 'wait' : 'pointer', opacity: replacingAccount || !replacementCountry || !replacementConfirmed || replacementCountry === info?.account_country ? 0.55 : 1 }}
              >
                {replacingAccount ? 'Checking account safety…' : 'Create a new account in this country →'}
              </button>
            </div>
          </div>
        )}

        {status === 'complete' && (
          <div style={{ marginTop: '2rem' }}>
            <div style={{ background: 'rgba(52,211,153,0.06)', border: '1px solid rgba(52,211,153,0.2)', borderRadius: 16, padding: '1.75rem', marginBottom: '1.5rem' }}>
              <div style={{ fontSize: '2rem', marginBottom: '0.75rem' }}>✅</div>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: '0.5rem', color: 'var(--ft-success-text)' }}>Payments active</h2>
              <p style={{ color: 'var(--ft-text-tertiary)', fontSize: '0.88rem', lineHeight: 1.7, marginBottom: '1rem' }}>Your account is fully set up. Buyers can now pay you — funds go straight to your bank after delivery.</p>
              <div style={{ display: 'flex', gap: '0.5rem', fontSize: '0.8rem' }}>
                <span style={{ background: 'rgba(52,211,153,0.1)', border: '1px solid rgba(52,211,153,0.2)', borderRadius: 999, padding: '0.2rem 0.7rem', color: 'var(--ft-success-text)' }}>
                  {info?.charges_enabled ? '✓ Charges enabled' : '✗ Charges disabled'}
                </span>
                <span style={{ background: 'rgba(52,211,153,0.1)', border: '1px solid rgba(52,211,153,0.2)', borderRadius: 999, padding: '0.2rem 0.7rem', color: 'var(--ft-success-text)' }}>
                  {info?.payouts_enabled ? '✓ Payouts enabled' : '✗ Payouts disabled'}
                </span>
              </div>
            </div>
            <button onClick={openDashboard} disabled={redirecting} style={{ width: '100%', background: 'var(--ft-surface)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 10, padding: '0.85rem', fontSize: '1rem', fontWeight: 700, color: 'var(--ft-accent)', cursor: redirecting ? 'not-allowed' : 'pointer' }}>
              {redirecting ? 'Opening…' : 'View Stripe Dashboard →'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
