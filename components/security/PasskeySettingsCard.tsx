'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { passkeyErrorMessage } from '@/lib/auth/security'

type SavedPasskey = {
  id: string
  friendly_name?: string | null
  created_at: string
  last_used_at?: string | null
}

export default function PasskeySettingsCard() {
  const supabase = useRef(createClient()).current
  const [passkeys, setPasskeys] = useState<SavedPasskey[]>([])
  const [loading, setLoading] = useState(true)
  const [supported, setSupported] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const [deleteId, setDeleteId] = useState<string | null>(null)

  const loadPasskeys = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const { data, error: listError } = await supabase.auth.passkey.list()
      if (listError) throw listError
      setPasskeys((data ?? []) as SavedPasskey[])
    } catch (loadError) {
      setError(passkeyErrorMessage(loadError, 'list'))
      setPasskeys([])
    } finally {
      setLoading(false)
    }
  }, [supabase])

  useEffect(() => {
    setSupported(typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined')
    void loadPasskeys()
  }, [loadPasskeys])

  const addPasskey = async () => {
    if (!supported || working) return
    setWorking(true)
    setError('')
    setSuccess('')
    try {
      const { error: registerError } = await supabase.auth.registerPasskey()
      if (registerError) throw registerError
      setSuccess('Passkey added to your account.')
      await loadPasskeys()
    } catch (registerError) {
      setError(passkeyErrorMessage(registerError, 'register'))
    } finally {
      setWorking(false)
    }
  }

  const saveRename = async (passkeyId: string) => {
    const friendlyName = editingName.trim()
    if (!friendlyName || friendlyName.length > 120) {
      setError('Enter a name of 1 to 120 characters.')
      return
    }
    setWorking(true)
    setError('')
    try {
      const { error: updateError } = await supabase.auth.passkey.update({ passkeyId, friendlyName })
      if (updateError) throw updateError
      setEditingId(null)
      setEditingName('')
      setSuccess('Passkey renamed.')
      await loadPasskeys()
    } catch (updateError) {
      setError(passkeyErrorMessage(updateError, 'rename'))
    } finally {
      setWorking(false)
    }
  }

  const removePasskey = async (passkeyId: string) => {
    setWorking(true)
    setError('')
    setSuccess('')
    try {
      const { error: deleteError } = await supabase.auth.passkey.delete({ passkeyId })
      if (deleteError) throw deleteError
      setDeleteId(null)
      setSuccess('Passkey removed.')
      await loadPasskeys()
    } catch (deleteError) {
      setError(passkeyErrorMessage(deleteError, 'delete'))
    } finally {
      setWorking(false)
    }
  }

  return (
    <section className="card" aria-labelledby="passkey-card-title">
      <h2 id="passkey-card-title" className="section-title">Face ID / Fingerprint (Passkeys)</h2>
      <p className="section-desc" style={{ marginBottom: 14 }}>
        Sign in with a passkey saved on this device or your password manager. It may use Face ID, Touch ID, a fingerprint, a PIN, or Windows Hello.
      </p>

      <div style={{ marginBottom: 16, padding: '11px 13px', borderRadius: 9, color: 'var(--ft-text-secondary, #cbd5e1)', background: 'rgba(56,189,248,0.06)', border: '1px solid rgba(56,189,248,0.16)', fontSize: 13, lineHeight: 1.55 }}>
        Your face or fingerprint never leaves your device — FreeTrust never sees or stores it.
      </div>

      {error && <div role="alert" style={{ marginBottom: 14, padding: '10px 12px', borderRadius: 8, color: 'var(--settings-danger, #fca5a5)', background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.22)', fontSize: 13, lineHeight: 1.5 }}>{error}</div>}
      {success && <div role="status" style={{ marginBottom: 14, padding: '10px 12px', borderRadius: 8, color: 'var(--settings-success, #6ee7b7)', background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.2)', fontSize: 13 }}>{success}</div>}

      <button type="button" className="save-btn" onClick={addPasskey} disabled={!supported || working} style={{ minHeight: 44 }}>
        {working ? 'Working…' : 'Add passkey'}
      </button>
      {!supported && (
        <p style={{ margin: '10px 0 0', color: 'var(--settings-warning, #fbbf24)', fontSize: 12, lineHeight: 1.5 }}>
          Passkeys are not supported on this device or browser. You can still use your existing sign-in method.
        </p>
      )}

      <div style={{ marginTop: 20, borderTop: '1px solid var(--ft-border-strong, #334155)', paddingTop: 14 }}>
        <h3 style={{ margin: '0 0 10px', color: 'var(--ft-text, #e2e8f0)', fontSize: 14, fontWeight: 700 }}>Saved passkeys</h3>
        {loading ? (
          <div style={{ color: 'var(--ft-text-tertiary, #64748b)', fontSize: 13 }}>Loading passkeys…</div>
        ) : passkeys.length === 0 ? (
          <div style={{ color: 'var(--ft-text-tertiary, #64748b)', fontSize: 13, lineHeight: 1.5 }}>No passkeys saved yet.</div>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {passkeys.map(passkey => (
              <li key={passkey.id} style={{ padding: 12, border: '1px solid var(--ft-border-strong, #334155)', borderRadius: 10, background: 'var(--ft-bg, rgba(15,23,42,0.45))' }}>
                {editingId === passkey.id ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                    <label htmlFor={`passkey-name-${passkey.id}`} style={{ color: 'var(--ft-text-tertiary, #94a3b8)', fontSize: 12 }}>Passkey name</label>
                    <input
                      id={`passkey-name-${passkey.id}`}
                      className="field-input"
                      value={editingName}
                      maxLength={120}
                      onChange={event => setEditingName(event.target.value)}
                      autoCapitalize="words"
                      style={{ fontSize: 16 }}
                    />
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      <button type="button" className="save-btn" onClick={() => saveRename(passkey.id)} disabled={working || !editingName.trim()} style={{ minHeight: 44 }}>Save name</button>
                      <button type="button" onClick={() => { setEditingId(null); setEditingName(''); setError('') }} disabled={working} style={{ minHeight: 44, padding: '8px 14px', color: 'var(--ft-text-secondary, #94a3b8)', background: 'transparent', border: '1px solid var(--ft-border-strong, #334155)', borderRadius: 8, fontSize: 13, fontWeight: 600 }}>Cancel</button>
                    </div>
                  </div>
                ) : deleteId === passkey.id ? (
                  <div>
                    <p style={{ margin: '0 0 10px', color: 'var(--ft-text, #e2e8f0)', fontSize: 13, lineHeight: 1.5 }}>Remove “{passkey.friendly_name || 'Passkey'}” from this account?</p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      <button type="button" className="danger-btn" onClick={() => removePasskey(passkey.id)} disabled={working} style={{ minHeight: 44 }}>{working ? 'Removing…' : 'Remove passkey'}</button>
                      <button type="button" onClick={() => setDeleteId(null)} disabled={working} style={{ minHeight: 44, padding: '8px 14px', color: 'var(--ft-text-secondary, #94a3b8)', background: 'transparent', border: '1px solid var(--ft-border-strong, #334155)', borderRadius: 8, fontSize: 13, fontWeight: 600 }}>Keep passkey</button>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0, flex: '1 1 180px' }}>
                      <div style={{ color: 'var(--ft-text, #f1f5f9)', fontSize: 14, fontWeight: 650, overflowWrap: 'anywhere' }}>{passkey.friendly_name || 'Passkey'}</div>
                      <div style={{ marginTop: 4, color: 'var(--ft-text-tertiary, #64748b)', fontSize: 12, lineHeight: 1.45 }}>
                        Added {Number.isNaN(Date.parse(passkey.created_at)) ? 'recently' : new Date(passkey.created_at).toLocaleDateString()}
                        {passkey.last_used_at && ` · Last used ${new Date(passkey.last_used_at).toLocaleDateString()}`}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button type="button" onClick={() => { setEditingId(passkey.id); setEditingName(passkey.friendly_name || 'Passkey'); setError('') }} style={{ minHeight: 44, padding: '8px 12px', color: 'var(--ft-accent, #7dd3fc)', background: 'transparent', border: '1px solid var(--ft-border-strong, #334155)', borderRadius: 8, fontSize: 13, fontWeight: 600 }}>Rename</button>
                      <button type="button" onClick={() => { setDeleteId(passkey.id); setError('') }} style={{ minHeight: 44, padding: '8px 12px', color: 'var(--settings-danger, #fca5a5)', background: 'transparent', border: '1px solid rgba(248,113,113,0.35)', borderRadius: 8, fontSize: 13, fontWeight: 600 }}>Delete</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
