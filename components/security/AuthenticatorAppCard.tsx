'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'

type TotpFactor = {
  id: string
  friendly_name?: string
  status: string
}

export default function AuthenticatorAppCard() {
  const supabase = useRef(createClient()).current
  const [factor, setFactor] = useState<TotpFactor | null>(null)
  const [loading, setLoading] = useState(true)
  const [working, setWorking] = useState(false)
  const [enrollmentId, setEnrollmentId] = useState<string | null>(null)
  const [qrCode, setQrCode] = useState<string | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [enrollCode, setEnrollCode] = useState('')
  const [removeCode, setRemoveCode] = useState('')
  const [removeOpen, setRemoveOpen] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')

  const loadFactor = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const { data, error: listError } = await supabase.auth.mfa.listFactors()
      if (listError) throw listError
      const activeFactor = (data?.totp ?? []).find(item => item.status === 'verified')
      setFactor(activeFactor ? {
        id: activeFactor.id,
        friendly_name: activeFactor.friendly_name ?? undefined,
        status: activeFactor.status,
      } : null)
    } catch {
      setError('Could not load authenticator status. Please refresh and try again.')
    } finally {
      setLoading(false)
    }
  }, [supabase])

  useEffect(() => {
    void loadFactor()
  }, [loadFactor])

  const startSetup = async () => {
    setWorking(true)
    setError('')
    setSuccess('')
    try {
      const { data, error: enrollError } = await supabase.auth.mfa.enroll({
        factorType: 'totp',
        friendlyName: 'Authenticator app',
      })
      if (enrollError || !data) throw enrollError ?? new Error('No authenticator setup was returned.')
      setEnrollmentId(data.id)
      setQrCode(data.totp.qr_code)
      setSecret(data.totp.secret)
      setEnrollCode('')
    } catch {
      setError('Could not start authenticator setup. Please try again.')
    } finally {
      setWorking(false)
    }
  }

  const verifySetup = async () => {
    if (!enrollmentId || !/^\d{6}$/.test(enrollCode)) return
    setWorking(true)
    setError('')
    try {
      const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({
        factorId: enrollmentId,
      })
      if (challengeError || !challenge?.id) {
        setError('Could not request a verification code. Please try again.')
        return
      }

      const { error: verifyError } = await supabase.auth.mfa.verify({
        factorId: enrollmentId,
        challengeId: challenge.id,
        code: enrollCode,
      })
      if (verifyError) {
        setError('That code was not accepted. Check the code in your authenticator app and try again.')
        return
      }

      setEnrollmentId(null)
      setQrCode(null)
      setSecret(null)
      setEnrollCode('')
      setSuccess('Authenticator app enabled. You will be asked for a code when you sign in.')
      await loadFactor()
    } catch {
      setError('Could not verify that code. Please try again.')
    } finally {
      setWorking(false)
    }
  }

  const cancelSetup = async () => {
    const pendingId = enrollmentId
    setEnrollmentId(null)
    setQrCode(null)
    setSecret(null)
    setEnrollCode('')
    setError('')
    if (!pendingId) return

    // Best-effort cleanup of the unverified factor created by this setup attempt.
    try {
      await supabase.auth.mfa.unenroll({ factorId: pendingId })
    } catch {
      // An abandoned, unverified factor does not enable MFA or change sign-in.
    }
  }

  const removeAuthenticator = async () => {
    if (!factor || !/^\d{6}$/.test(removeCode)) return
    setWorking(true)
    setError('')
    setSuccess('')
    try {
      // Prove possession first. A successful verify elevates this session to AAL2.
      const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({
        factorId: factor.id,
      })
      if (challengeError || !challenge?.id) {
        setError('Could not request a verification code. Please try again.')
        return
      }

      const { error: verifyError } = await supabase.auth.mfa.verify({
        factorId: factor.id,
        challengeId: challenge.id,
        code: removeCode,
      })
      if (verifyError) {
        setError('That code was not accepted. The authenticator was not removed.')
        return
      }

      const { error: unenrollError } = await supabase.auth.mfa.unenroll({ factorId: factor.id })
      if (unenrollError) throw unenrollError
      setFactor(null)
      setRemoveCode('')
      setRemoveOpen(false)
      setSuccess('Authenticator app removed.')
    } catch {
      setError('Could not remove the authenticator. Please try again.')
    } finally {
      setWorking(false)
    }
  }

  return (
    <section className="card" aria-labelledby="authenticator-card-title">
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 260px', minWidth: 0 }}>
          <h2 id="authenticator-card-title" className="section-title">Authenticator app (2-step verification)</h2>
          <p className="section-desc" style={{ marginBottom: 14 }}>
            Use a time-based code from an authenticator app when you sign in. This stays off until you set it up.
          </p>
        </div>
        <span style={{ color: factor ? 'var(--settings-success, #34d399)' : 'var(--ft-text-tertiary, #94a3b8)', background: factor ? 'rgba(52,211,153,0.1)' : 'rgba(148,163,184,0.1)', border: `1px solid ${factor ? 'rgba(52,211,153,0.28)' : 'rgba(148,163,184,0.2)'}`, borderRadius: 999, padding: '5px 10px', fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap' }}>
          {loading ? 'Checking…' : factor ? 'On' : 'Off'}
        </span>
      </div>

      {success && <div role="status" style={{ marginBottom: 14, padding: '10px 12px', borderRadius: 8, color: 'var(--settings-success, #6ee7b7)', background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.2)', fontSize: 13, lineHeight: 1.5 }}>{success}</div>}
      {error && <div role="alert" style={{ marginBottom: 14, padding: '10px 12px', borderRadius: 8, color: 'var(--settings-danger, #fca5a5)', background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.22)', fontSize: 13, lineHeight: 1.5 }}>{error}</div>}

      {loading ? (
        <div style={{ color: 'var(--ft-text-tertiary, #64748b)', fontSize: 13 }}>Checking authenticator status…</div>
      ) : enrollmentId && qrCode ? (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12 }}>
          <p style={{ margin: 0, color: 'var(--ft-text-secondary, #cbd5e1)', fontSize: 13, lineHeight: 1.5 }}>Scan this QR code with your authenticator app, then enter its current 6-digit code.</p>
          {/* Supabase returns the QR as a data URL. It remains in memory only for this setup flow. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={qrCode} alt="Authenticator setup QR code" width={180} height={180} style={{ borderRadius: 10, background: '#fff', padding: 8, maxWidth: '100%' }} />
          {secret && (
            <div style={{ width: '100%', background: 'var(--ft-bg, #0f172a)', border: '1px solid var(--ft-border-strong, #334155)', borderRadius: 8, padding: '10px 12px', color: 'var(--ft-text-secondary, #94a3b8)', fontSize: 12, lineHeight: 1.5, overflowWrap: 'anywhere' }}>
              Manual setup key: <strong style={{ color: 'var(--ft-text, #f1f5f9)', userSelect: 'all' }}>{secret}</strong>
            </div>
          )}
          <label style={{ width: '100%', color: 'var(--ft-text-secondary, #cbd5e1)', fontSize: 13 }} htmlFor="authenticator-enroll-code">6-digit code
            <input
              id="authenticator-enroll-code"
              className="field-input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              value={enrollCode}
              onChange={event => setEnrollCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              style={{ display: 'block', width: 'min(220px, 100%)', marginTop: 6, fontSize: 16, letterSpacing: '0.2em' }}
            />
          </label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, width: '100%' }}>
            <button type="button" className="save-btn" onClick={verifySetup} disabled={working || enrollCode.length !== 6}>
              {working ? 'Checking…' : 'Confirm authenticator'}
            </button>
            <button type="button" onClick={cancelSetup} disabled={working} style={{ minHeight: 44, padding: '9px 16px', color: 'var(--ft-text-secondary, #94a3b8)', background: 'transparent', border: '1px solid var(--ft-border-strong, #334155)', borderRadius: 8, fontSize: 14, fontWeight: 600, cursor: 'pointer' }}>
              Cancel
            </button>
          </div>
        </div>
      ) : factor ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--ft-text, #cbd5e1)', fontSize: 14 }}>
            <span aria-hidden="true">🔐</span>
            <span>{factor.friendly_name || 'Authenticator app'} is active</span>
          </div>
          {!removeOpen ? (
            <button type="button" className="danger-btn" style={{ minHeight: 44, width: 'fit-content' }} onClick={() => { setRemoveOpen(true); setError(''); setRemoveCode('') }}>
              Remove
            </button>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <p style={{ margin: 0, color: 'var(--ft-text-secondary, #cbd5e1)', fontSize: 13, lineHeight: 1.5 }}>Enter a current code from your authenticator app to verify it is you before removing it.</p>
              <label style={{ color: 'var(--ft-text-secondary, #cbd5e1)', fontSize: 13 }} htmlFor="authenticator-remove-code">Current 6-digit code
                <input
                  id="authenticator-remove-code"
                  className="field-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  value={removeCode}
                  onChange={event => setRemoveCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                  style={{ display: 'block', width: 'min(220px, 100%)', marginTop: 6, fontSize: 16, letterSpacing: '0.2em' }}
                />
              </label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                <button type="button" className="danger-btn" onClick={removeAuthenticator} disabled={working || removeCode.length !== 6}>
                  {working ? 'Verifying…' : 'Verify and remove'}
                </button>
                <button type="button" onClick={() => { setRemoveOpen(false); setRemoveCode(''); setError('') }} disabled={working} style={{ minHeight: 44, padding: '9px 16px', color: 'var(--ft-text-secondary, #94a3b8)', background: 'transparent', border: '1px solid var(--ft-border-strong, #334155)', borderRadius: 8, fontSize: 14, fontWeight: 600, cursor: 'pointer' }}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <button type="button" className="save-btn" onClick={startSetup} disabled={working}>
          {working ? 'Setting up…' : 'Set up'}
        </button>
      )}
    </section>
  )
}
