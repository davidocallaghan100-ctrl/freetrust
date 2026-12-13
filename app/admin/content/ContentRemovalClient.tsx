'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import Avatar from '@/components/Avatar'

type ContentKind = 'post' | 'product' | 'service'
type Filter = 'all' | 'posts' | 'products' | 'services'

type ContentItem = {
  id: string
  kind: ContentKind
  title: string
  preview: string
  createdAt: string
  ownerId: string
  ownerName: string
  ownerAvatar: string | null
  imageUrl: string | null
  status: string | null
}

const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'posts', label: 'Posts' },
  { value: 'products', label: 'Products' },
  { value: 'services', label: 'Services' },
]

function contentLabel(kind: ContentKind) {
  return kind === 'post' ? 'Post' : kind === 'product' ? 'Product' : 'Service'
}

function formatDate(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Date unavailable'
  const age = Date.now() - date.getTime()
  if (age >= 0 && age < 60 * 60 * 1000) {
    const minutes = Math.max(1, Math.floor(age / 60000))
    return `${minutes}m ago`
  }
  if (age >= 0 && age < 24 * 60 * 60 * 1000) {
    return `${Math.floor(age / 3600000)}h ago`
  }
  return date.toLocaleDateString('en-IE', { day: 'numeric', month: 'short', year: 'numeric' })
}

export default function ContentRemovalClient() {
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const [items, setItems] = useState<ContentItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<ContentItem | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ text: string; kind: 'success' | 'warning' } | null>(null)

  const loadItems = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams({ type: filter, limit: '100' })
      if (search.trim()) params.set('search', search.trim())
      const response = await fetch(`/api/admin/content?${params.toString()}`, { cache: 'no-store', signal })
      const payload = await response.json().catch(() => ({})) as { items?: ContentItem[]; error?: string }
      if (!response.ok) throw new Error(payload.error ?? `Content could not be loaded (HTTP ${response.status})`)
      setItems(payload.items ?? [])
    } catch (loadError) {
      if (loadError instanceof DOMException && loadError.name === 'AbortError') return
      setError(loadError instanceof Error ? loadError.message : 'Content could not be loaded')
      setItems([])
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [filter, search])

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => { void loadItems(controller.signal) }, 220)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [loadItems])

  const removeContent = async () => {
    if (!pending || removingId) return
    const target = pending
    setRemovingId(target.id)
    setNotice(null)
    try {
      const response = await fetch(`/api/admin/content/${target.kind}/${encodeURIComponent(target.id)}`, { method: 'DELETE' })
      const payload = await response.json().catch(() => ({})) as { error?: string; emailSent?: boolean; warning?: string }
      if (!response.ok) throw new Error(payload.error ?? 'Content could not be removed')
      setItems(current => current.filter(item => item.id !== target.id || item.kind !== target.kind))
      setNotice(payload.emailSent
        ? { text: 'Removed for quality standards. The member notice was sent. Contact Hello@freetrust.co for support.', kind: 'success' }
        : { text: payload.warning ?? 'Content was removed, but the member notice could not be delivered. Please contact them directly.', kind: 'warning' })
      setPending(null)
    } catch (removeError) {
      setNotice({ text: removeError instanceof Error ? removeError.message : 'Content could not be removed', kind: 'warning' })
    } finally {
      setRemovingId(null)
    }
  }

  return (
    <main className="ft-content-shell" id="main-content">
      <style jsx>{`
        .ft-content-shell{min-height:100vh;display:grid;grid-template-columns:184px minmax(0,1fr);background:radial-gradient(circle at 78% 0,rgba(14,116,144,.12),transparent 34rem),#08111d;color:#e2e8f0;font-family:var(--font-geist-sans),system-ui,sans-serif}
        .ft-content-sidebar{border-right:1px solid rgba(148,163,184,.13);padding:1.25rem .9rem;background:rgba(5,13,23,.68)}
        .ft-content-brand{padding:.55rem .7rem 1.3rem;margin-bottom:1rem;border-bottom:1px solid rgba(148,163,184,.1);font-size:1.2rem;font-weight:900;letter-spacing:-.04em;color:#f8fafc}.ft-content-brand span{color:#38bdf8}
        .ft-content-nav{display:grid;gap:.4rem}.ft-content-nav a{display:block;min-height:44px;padding:.72rem .78rem;border-radius:12px;color:#9aaabd;text-decoration:none;font-size:.86rem;font-weight:750}.ft-content-nav a:hover,.ft-content-nav a.active{background:rgba(56,189,248,.1);color:#67e8f9}
        .ft-content-main{width:100%;max-width:1050px;margin:0 auto;padding:2rem clamp(1rem,4vw,3rem) 4rem;min-width:0}
        .ft-content-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1.4rem}.ft-content-heading h1{margin:0;font-size:clamp(1.6rem,4vw,2.35rem);letter-spacing:-.05em;color:#f8fafc}.ft-content-heading p{margin:.4rem 0 0;color:#a9b6c8;font-size:.93rem}.ft-content-lock{white-space:nowrap;border:1px solid rgba(52,211,153,.38);background:rgba(52,211,153,.08);color:#6ee7b7;border-radius:999px;padding:.55rem .8rem;font-size:.8rem;font-weight:850}
        .ft-content-panel{border:1px solid rgba(148,163,184,.14);background:linear-gradient(180deg,rgba(15,27,43,.96),rgba(11,21,34,.94));border-radius:18px;overflow:hidden;box-shadow:0 24px 70px rgba(0,0,0,.2)}
        .ft-content-toolbar{padding:1rem 1.05rem .9rem;border-bottom:1px solid rgba(148,163,184,.12)}.ft-content-tabs{display:flex;gap:.3rem;overflow:auto;border-bottom:1px solid rgba(148,163,184,.13);margin-bottom:.9rem}.ft-content-tabs button{min-height:44px;padding:.55rem .92rem;border:0;border-bottom:2px solid transparent;background:transparent;color:#aab6c8;font:inherit;font-size:.88rem;font-weight:800;white-space:nowrap;cursor:pointer}.ft-content-tabs button.active{color:#42d9f1;border-bottom-color:#22d3ee}
        .ft-content-search{width:100%;height:48px;padding:.7rem 1rem;border:1px solid rgba(148,163,184,.22);border-radius:12px;background:rgba(5,13,23,.62);color:#f8fafc;font:inherit;font-size:16px;outline:none;box-sizing:border-box}.ft-content-search:focus{border-color:rgba(34,211,238,.7);box-shadow:0 0 0 3px rgba(34,211,238,.1)}
        .ft-content-row{display:grid;grid-template-columns:minmax(180px,1.15fr) minmax(170px,1.5fr) auto;gap:1rem;align-items:center;padding:1rem 1.05rem;border-bottom:1px solid rgba(148,163,184,.1)}.ft-content-row:last-child{border-bottom:0}.ft-content-owner{display:flex;align-items:center;gap:.7rem;min-width:0}.ft-content-owner strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.87rem;color:#f3f6fb}.ft-content-owner span{display:block;color:#91a0b5;font-size:.74rem;margin-top:.16rem}.ft-content-summary{min-width:0;border-left:1px solid rgba(148,163,184,.16);padding-left:1rem}.ft-content-summary strong{display:block;color:#f0f4fa;font-size:.84rem;line-height:1.35;overflow-wrap:anywhere}.ft-content-summary span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:#9eacc0;font-size:.76rem;line-height:1.4;margin-top:.22rem}.ft-content-remove{min-height:44px;padding:.55rem .82rem;border:1px solid rgba(248,113,113,.72);border-radius:11px;background:rgba(127,29,29,.12);color:#fb746f;font:inherit;font-size:.82rem;font-weight:850;white-space:nowrap;cursor:pointer}.ft-content-remove:hover{background:rgba(127,29,29,.3)}.ft-content-remove:disabled{opacity:.55;cursor:wait}
        .ft-content-banner{padding:.88rem 1rem;margin:1rem 1.05rem 0;border-radius:12px;font-size:.83rem;line-height:1.45}.ft-content-banner.success{border:1px solid rgba(52,211,153,.4);background:rgba(6,78,59,.25);color:#a7f3d0}.ft-content-banner.warning{border:1px solid rgba(248,113,113,.35);background:rgba(127,29,29,.15);color:#fecaca}.ft-content-banner a{color:#22d3ee}.ft-content-empty{padding:2.4rem 1rem;text-align:center;color:#9ba9bc;font-size:.9rem}.ft-content-error{margin:1rem 1.05rem;padding:.85rem;border-radius:11px;border:1px solid rgba(248,113,113,.35);background:rgba(127,29,29,.15);color:#fecaca;font-size:.84rem}
        .ft-content-backdrop{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;padding:1rem;background:rgba(1,7,15,.76);backdrop-filter:blur(7px)}.ft-content-dialog{width:min(100%,470px);padding:1.25rem;border:1px solid rgba(248,113,113,.32);border-radius:18px;background:#0e1a2a;box-shadow:0 28px 90px rgba(0,0,0,.55)}.ft-content-dialog h2{margin:0 0 .45rem;color:#f8fafc;font-size:1.15rem}.ft-content-dialog p{color:#aeb9c9;font-size:.88rem;line-height:1.55}.ft-content-dialog-item{margin:.8rem 0;padding:.8rem;border-radius:10px;background:rgba(148,163,184,.06);border:1px solid rgba(148,163,184,.12);color:#f3f6fb;font-weight:750;overflow-wrap:anywhere}.ft-content-dialog-actions{display:flex;justify-content:flex-end;gap:.55rem;margin-top:1rem}.ft-content-cancel,.ft-content-confirm{min-height:46px;padding:.6rem .95rem;border-radius:10px;font:inherit;font-size:.85rem;font-weight:850;cursor:pointer}.ft-content-cancel{border:1px solid rgba(148,163,184,.25);background:transparent;color:#cbd5e1}.ft-content-confirm{border:1px solid #fb635d;background:#8f2725;color:#fff}.ft-content-confirm:disabled{opacity:.55;cursor:wait}
        @media(max-width:760px){.ft-content-shell{grid-template-columns:1fr}.ft-content-sidebar{padding:.6rem .8rem;border-right:0;border-bottom:1px solid rgba(148,163,184,.13)}.ft-content-brand{padding:.35rem .4rem .6rem;margin-bottom:.35rem;border-bottom:0}.ft-content-nav{display:flex;overflow:auto}.ft-content-nav a{white-space:nowrap}.ft-content-main{padding:1.05rem .8rem 2.5rem}.ft-content-heading{gap:.5rem}.ft-content-lock{font-size:.7rem;padding:.45rem .6rem}.ft-content-row{grid-template-columns:minmax(0,1fr) auto;gap:.55rem .75rem;padding:.85rem}.ft-content-summary{grid-column:1/-1;grid-row:2;border-left:0;border-top:1px solid rgba(148,163,184,.13);padding:.65rem 0 0}.ft-content-remove{padding:.5rem .65rem;font-size:.76rem}.ft-content-toolbar{padding:.8rem .75rem .7rem}.ft-content-banner{margin:.8rem .75rem 0}.ft-content-error{margin:.8rem .75rem}}
      `}</style>

      <style jsx global>{`
        [data-theme="light"] .ft-content-shell {
          background: #f5f8fc;
          color: #0f172a;
        }
        [data-theme="light"] .ft-content-sidebar {
          background: #ffffff;
          border-color: #e2e8f0;
        }
        [data-theme="light"] .ft-content-brand {
          color: #102b47;
          border-color: #e2e8f0;
        }
        [data-theme="light"] .ft-content-brand span,
        [data-theme="light"] .ft-content-nav a:hover,
        [data-theme="light"] .ft-content-nav a.active,
        [data-theme="light"] .ft-content-tabs button.active {
          color: #0369a1;
        }
        [data-theme="light"] .ft-content-nav a {
          color: #475569;
        }
        [data-theme="light"] .ft-content-nav a:hover,
        [data-theme="light"] .ft-content-nav a.active {
          background: #eaf4fd;
        }
        [data-theme="light"] .ft-content-heading h1 {
          color: #102b47;
        }
        [data-theme="light"] .ft-content-heading p {
          color: #52687e;
        }
        [data-theme="light"] .ft-content-lock {
          color: #166534;
          background: #f0fdf4;
          border-color: #bbf7d0;
        }
        [data-theme="light"] .ft-content-panel {
          background: #ffffff;
          border-color: #dbe4ee;
          box-shadow: 0 16px 40px rgba(15,23,42,0.07);
        }
        [data-theme="light"] .ft-content-toolbar,
        [data-theme="light"] .ft-content-tabs,
        [data-theme="light"] .ft-content-row {
          border-color: #e2e8f0;
        }
        [data-theme="light"] .ft-content-tabs button {
          color: #475569;
        }
        [data-theme="light"] .ft-content-tabs button.active {
          border-bottom-color: #0284c7;
        }
        [data-theme="light"] .ft-content-search {
          background: #f8fafc;
          border-color: #cbd5e1;
          color: #0f172a;
        }
        [data-theme="light"] .ft-content-search::placeholder {
          color: #64748b;
        }
        [data-theme="light"] .ft-content-owner strong,
        [data-theme="light"] .ft-content-summary strong {
          color: #172b43;
        }
        [data-theme="light"] .ft-content-owner span,
        [data-theme="light"] .ft-content-summary span,
        [data-theme="light"] .ft-content-empty {
          color: #64748b;
        }
        [data-theme="light"] .ft-content-summary {
          border-color: #e2e8f0;
        }
        [data-theme="light"] .ft-content-remove {
          color: #b91c1c;
          background: #fff7f7;
          border-color: #fecaca;
        }
        [data-theme="light"] .ft-content-remove:hover {
          background: #fee2e2;
        }
        [data-theme="light"] .ft-content-banner.success {
          color: #166534;
          background: #f0fdf4;
          border-color: #bbf7d0;
        }
        [data-theme="light"] .ft-content-banner.warning,
        [data-theme="light"] .ft-content-error {
          color: #991b1b;
          background: #fff7f7;
          border-color: #fecaca;
        }
        [data-theme="light"] .ft-content-banner a {
          color: #0369a1;
        }
        [data-theme="light"] .ft-content-backdrop {
          background: rgba(15,23,42,0.48);
        }
        [data-theme="light"] .ft-content-dialog {
          background: #ffffff;
          border-color: #fecaca;
          box-shadow: 0 24px 70px rgba(15,23,42,0.2);
        }
        [data-theme="light"] .ft-content-dialog h2 {
          color: #172b43;
        }
        [data-theme="light"] .ft-content-dialog p {
          color: #475569;
        }
        [data-theme="light"] .ft-content-dialog-item {
          color: #1e293b;
          background: #f8fafc;
          border-color: #e2e8f0;
        }
        [data-theme="light"] .ft-content-cancel {
          color: #334155;
          border-color: #cbd5e1;
        }
      `}</style>

      <aside className="ft-content-sidebar" aria-label="Admin navigation">
        <div className="ft-content-brand">Free<span>Trust</span></div>
        <nav className="ft-content-nav">
          <Link href="/admin#moderation" className="active">🛡 Moderation</Link>
          <Link href="/admin#overview">▥ Analytics</Link>
          <Link href="/settings">⚙ Settings</Link>
        </nav>
      </aside>

      <div className="ft-content-main">
        <header className="ft-content-heading">
          <div>
            <h1>Content removal</h1>
            <p>Review member content before removing it</p>
          </div>
          <span className="ft-content-lock">🔒 David only</span>
        </header>

        <section className="ft-content-panel" aria-label="Member content">
          <div className="ft-content-toolbar">
            <div className="ft-content-tabs" role="tablist" aria-label="Content type">
              {FILTERS.map(option => (
                <button
                  key={option.value}
                  type="button"
                  role="tab"
                  aria-selected={filter === option.value}
                  className={filter === option.value ? 'active' : ''}
                  onClick={() => setFilter(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <label className="sr-only" htmlFor="content-search">Search content</label>
            <input
              id="content-search"
              className="ft-content-search"
              type="search"
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder="⌕  Search content…"
              autoComplete="off"
            />
          </div>

          {notice ? (
            <div className={`ft-content-banner ${notice.kind}`} role="status">
              {notice.text}
            </div>
          ) : null}
          {error ? <div className="ft-content-error" role="alert">{error}</div> : null}
          {loading ? (
            <div className="ft-content-empty" role="status">Loading content…</div>
          ) : error ? null : items.length === 0 ? (
            <div className="ft-content-empty">No matching posts, products, or services.</div>
          ) : (
            <div>
              {items.map(item => (
                <article className="ft-content-row" key={`${item.kind}-${item.id}`}>
                  <div className="ft-content-owner">
                    <Avatar url={item.ownerAvatar} name={item.ownerName} size={42} />
                    <div style={{ minWidth: 0 }}>
                      <strong>{item.ownerName}</strong>
                      <span>{contentLabel(item.kind)} · {formatDate(item.createdAt)}</span>
                    </div>
                  </div>
                  <div className="ft-content-summary">
                    <strong>{item.title}</strong>
                    {item.preview && item.preview !== item.title ? <span>{item.preview}</span> : null}
                  </div>
                  <button
                    type="button"
                    className="ft-content-remove"
                    onClick={() => { setNotice(null); setPending(item) }}
                    disabled={removingId === item.id}
                    aria-label={`Remove ${contentLabel(item.kind).toLowerCase()}: ${item.title}`}
                  >
                    ▣ Remove
                  </button>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>

      {pending ? (
        <div className="ft-content-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !removingId) setPending(null) }}>
          <section className="ft-content-dialog" role="dialog" aria-modal="true" aria-labelledby="content-remove-title">
            <h2 id="content-remove-title">Permanently remove this {contentLabel(pending.kind).toLowerCase()}?</h2>
            <div className="ft-content-dialog-item">{pending.title}<br /><span style={{ color: 'var(--ft-text-secondary)', fontSize: '.78rem', fontWeight: 500 }}>By {pending.ownerName}</span></div>
            <p>This cannot be undone. The member will be emailed that the content did not meet FreeTrust quality standards. Feed comments and reactions attached to a post will also be removed. Listing review and conversation history is preserved.</p>
            <div className="ft-content-dialog-actions">
              <button type="button" className="ft-content-cancel" onClick={() => setPending(null)} disabled={!!removingId}>Cancel</button>
              <button type="button" className="ft-content-confirm" onClick={() => void removeContent()} disabled={!!removingId}>
                {removingId ? 'Removing…' : 'Remove permanently'}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </main>
  )
}
