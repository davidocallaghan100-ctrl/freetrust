'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  CJ_CANDIDATE_CATEGORIES,
  CJ_CANDIDATE_EVIDENCE_TYPES,
  CJ_CANDIDATE_STATUSES,
  canTransitionCjCandidate,
  type CjCandidateCategory,
  type CjCandidateEvidenceReviewStatus,
  type CjCandidateEvidenceType,
  type CjCandidateStatus,
} from '@/lib/fulfillment/cj-candidate-review'
import styles from './CjCandidateReviewQueue.module.css'

type Candidate = {
  id: string
  cj_product_id: string
  cj_variant_id: string
  cj_variant_sku: string | null
  title: string | null
  variant_label: string | null
  category: CjCandidateCategory
  destination_country_code: 'IE'
  status: CjCandidateStatus
  observed_snapshot: Record<string, unknown>
  first_seen_at: string
  last_seen_at: string
  created_at: string
  updated_at: string
}

type Evidence = {
  id: string
  evidence_type: CjCandidateEvidenceType
  source_label: string
  source_url: string | null
  summary: string
  review_status: CjCandidateEvidenceReviewStatus
  review_notes: string | null
  captured_at: string
  updated_at: string
}

type CandidateEvent = {
  id: string
  event_type: string
  previous_status: string | null
  next_status: string | null
  reason: string | null
  occurred_at: string
}

type CandidateDetail = {
  candidate: Candidate
  evidence: Evidence[]
  events: CandidateEvent[]
}

const STATUS_LABELS: Record<CjCandidateStatus, string> = {
  new: 'New',
  needs_evidence: 'Needs evidence',
  in_review: 'In review',
  ready_for_private_draft: 'Ready for private draft',
  rejected: 'Rejected',
}

const CATEGORY_LABELS: Record<CjCandidateCategory, string> = {
  paper_stationery: 'Paper stationery',
  home_organisation_non_electrical: 'Home organisation · non-electrical',
  home_decor_non_electrical: 'Home décor · non-electrical',
}

const EVIDENCE_LABELS: Record<CjCandidateEvidenceType, string> = {
  product_identity: 'Product identity',
  manufacturer_identity: 'Manufacturer identity',
  eu_responsible_person: 'EU responsible person',
  materials_and_intended_use: 'Materials & intended use',
  labels_and_warnings: 'Labels & warnings',
  instructions_language: 'Instructions language',
  conformity_document: 'Conformity document',
  variant_stock: 'Variant stock',
  ireland_freight: 'Ireland freight',
  supplier_cost: 'Supplier cost',
  returns_arrangement: 'Returns arrangement',
  seller_identity: 'Seller identity',
  other: 'Other',
}

const EVIDENCE_REVIEW_LABELS: Record<Exclude<CjCandidateEvidenceReviewStatus, 'unreviewed'>, string> = {
  verified: 'Verified (internal)',
  rejected: 'Rejected',
  needs_follow_up: 'Needs follow-up',
}

const NEXT_STATUS_LABELS: Record<CjCandidateStatus, string> = STATUS_LABELS

function displayDate(value: string | null | undefined) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('en-IE')
}

function readError(payload: unknown, fallback: string) {
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const error = (payload as { error?: unknown }).error
    if (typeof error === 'string' && error.trim()) return error
  }
  return fallback
}

async function readPayload(response: Response): Promise<Record<string, unknown>> {
  return response.json().catch(() => ({})) as Promise<Record<string, unknown>>
}

export default function CjCandidateReviewQueue({ refreshToken = 0 }: { refreshToken?: number }) {
  const [statusFilter, setStatusFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<CandidateDetail | null>(null)
  const [loadingQueue, setLoadingQueue] = useState(true)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [nextStatus, setNextStatus] = useState<CjCandidateStatus | ''>('')
  const [candidateReason, setCandidateReason] = useState('')
  const [evidenceType, setEvidenceType] = useState<CjCandidateEvidenceType>('product_identity')
  const [sourceLabel, setSourceLabel] = useState('')
  const [sourceUrl, setSourceUrl] = useState('')
  const [evidenceSummary, setEvidenceSummary] = useState('')
  const [evidenceReviewStatus, setEvidenceReviewStatus] = useState<Record<string, Exclude<CjCandidateEvidenceReviewStatus, 'unreviewed'>>>({})
  const [evidenceReviewReason, setEvidenceReviewReason] = useState<Record<string, string>>({})
  const detailRequestVersion = useRef(0)

  const totalPages = Math.max(1, Math.ceil(total / 20))
  const availableTransitions = useMemo(() => {
    if (!detail) return [] as CjCandidateStatus[]
    return CJ_CANDIDATE_STATUSES.filter((status) => canTransitionCjCandidate(detail.candidate.status, status))
  }, [detail])

  const loadQueue = useCallback(async () => {
    setLoadingQueue(true)
    setError('')
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: '20' })
      if (statusFilter) params.set('status', statusFilter)
      if (categoryFilter) params.set('category', categoryFilter)
      const response = await fetch(`/api/admin/cj-catalogue/candidates?${params.toString()}`, { cache: 'no-store' })
      const payload = await readPayload(response)
      if (!response.ok) throw new Error(readError(payload, 'Candidate queue could not be loaded.'))
      const rows = Array.isArray(payload.candidates) ? payload.candidates as Candidate[] : []
      setCandidates(rows)
      setTotal(typeof payload.total === 'number' ? payload.total : rows.length)
      if (selectedId && !rows.some((candidate) => candidate.id === selectedId) && page === 1) {
        detailRequestVersion.current += 1
        setSelectedId('')
        setDetail(null)
        setLoadingDetail(false)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Candidate queue could not be loaded.')
      setCandidates([])
      setTotal(0)
    } finally {
      setLoadingQueue(false)
    }
  }, [categoryFilter, page, selectedId, statusFilter])

  const loadDetail = useCallback(async (id: string) => {
    if (!id) return
    const requestVersion = ++detailRequestVersion.current
    setLoadingDetail(true)
    setDetail(null)
    setError('')
    try {
      const response = await fetch(`/api/admin/cj-catalogue/candidates/${encodeURIComponent(id)}`, { cache: 'no-store' })
      const payload = await readPayload(response)
      if (!response.ok) throw new Error(readError(payload, 'Candidate details could not be loaded.'))
      if (requestVersion !== detailRequestVersion.current) return
      setDetail(payload as unknown as CandidateDetail)
      setNextStatus('')
      setCandidateReason('')
      setEvidenceReviewStatus({})
      setEvidenceReviewReason({})
    } catch (caught) {
      if (requestVersion !== detailRequestVersion.current) return
      setDetail(null)
      setError(caught instanceof Error ? caught.message : 'Candidate details could not be loaded.')
    } finally {
      if (requestVersion === detailRequestVersion.current) setLoadingDetail(false)
    }
  }, [])

  useEffect(() => { void loadQueue() }, [loadQueue, refreshToken])
  useEffect(() => {
    if (!selectedId) {
      detailRequestVersion.current += 1
      setDetail(null)
      setLoadingDetail(false)
      return
    }
    void loadDetail(selectedId)
    return () => { detailRequestVersion.current += 1 }
  }, [loadDetail, selectedId, refreshToken])

  const refreshSelected = async () => {
    await loadQueue()
    if (selectedId) await loadDetail(selectedId)
  }

  const changeFilter = (setter: (value: string) => void, value: string) => {
    setter(value)
    setPage(1)
    setNotice('')
  }

  const reviewCandidate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!detail || detail.candidate.id !== selectedId || !nextStatus || !candidateReason.trim() || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/admin/cj-catalogue/candidates/${encodeURIComponent(detail.candidate.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ status: nextStatus, expectedUpdatedAt: detail.candidate.updated_at, reason: candidateReason }),
      })
      const payload = await readPayload(response)
      if (!response.ok) throw new Error(readError(payload, 'Candidate review could not be saved.'))
      setNotice('Candidate status and reason recorded in the private audit history.')
      await refreshSelected()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Candidate review could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  const addEvidence = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!detail || detail.candidate.id !== selectedId || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/admin/cj-catalogue/candidates/${encodeURIComponent(detail.candidate.id)}/evidence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ evidenceType, sourceLabel, sourceUrl: sourceUrl || null, summary: evidenceSummary }),
      })
      const payload = await readPayload(response)
      if (!response.ok) throw new Error(readError(payload, 'Evidence could not be saved.'))
      setSourceLabel('')
      setSourceUrl('')
      setEvidenceSummary('')
      setNotice('Evidence added as unreviewed. No verification or publication approval was inferred.')
      await refreshSelected()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Evidence could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  const reviewEvidence = async (evidence: Evidence) => {
    if (!detail || detail.candidate.id !== selectedId || saving) return
    const reviewStatus = evidenceReviewStatus[evidence.id]
    const reason = evidenceReviewReason[evidence.id]?.trim()
    if (!reviewStatus || !reason) {
      setError('Choose an evidence review outcome and enter a reason.')
      return
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/admin/cj-catalogue/candidates/${encodeURIComponent(detail.candidate.id)}/evidence/${encodeURIComponent(evidence.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ reviewStatus, expectedUpdatedAt: evidence.updated_at, reason }),
      })
      const payload = await readPayload(response)
      if (!response.ok) throw new Error(readError(payload, 'Evidence review could not be saved.'))
      setNotice('Evidence review recorded. This is not a legal or publication approval.')
      await refreshSelected()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Evidence review could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className={styles.queue} aria-labelledby="cj-candidate-queue-title">
      <div className={styles.header}>
        <div>
          <p className={styles.eyebrow}>PRIVATE REVIEW · IRELAND ONLY</p>
          <h2 id="cj-candidate-queue-title">Candidate review queue</h2>
          <p className={styles.intro}>Capture evidence and record reviewer decisions. A queue status is not legal, tax, pricing, or publication approval.</p>
        </div>
        <div className={styles.safetyBadge}><span aria-hidden="true">●</span> Private · no purchasing</div>
      </div>

      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {notice ? <p className={styles.notice} role="status">{notice}</p> : null}

      <div className={styles.filters}>
        <label>Status
          <select value={statusFilter} onChange={(event) => changeFilter(setStatusFilter, event.target.value)}>
            <option value="">All statuses</option>
            {CJ_CANDIDATE_STATUSES.map((status) => <option key={status} value={status}>{STATUS_LABELS[status]}</option>)}
          </select>
        </label>
        <label>Approved category
          <select value={categoryFilter} onChange={(event) => changeFilter(setCategoryFilter, event.target.value)}>
            <option value="">All approved categories</option>
            {CJ_CANDIDATE_CATEGORIES.map((category) => <option key={category} value={category}>{CATEGORY_LABELS[category]}</option>)}
          </select>
        </label>
        <button type="button" className={styles.refresh} onClick={() => void refreshSelected()} disabled={loadingQueue || loadingDetail || saving} aria-label="Refresh candidate queue">↻ Refresh</button>
      </div>

      <div className={styles.workspace}>
        <div className={styles.listPanel} aria-label="Candidate list">
          <div className={styles.listHeader}><strong>{total.toLocaleString('en-IE')} candidates</strong><span>Page {page} / {totalPages}</span></div>
          {loadingQueue ? <p className={styles.empty}>Loading private queue…</p> : candidates.length === 0 && !error ? (
            <div className={styles.empty}>
              <span className={styles.emptyIcon} aria-hidden="true">▱</span>
              <strong>No candidate records yet</strong>
              <span>The queue shows only real records. Nothing is seeded or inferred.</span>
            </div>
          ) : null}
          <div className={styles.candidateList}>
            {candidates.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                className={`${styles.candidateRow} ${selectedId === candidate.id ? styles.selected : ''}`}
                onClick={() => {
                  detailRequestVersion.current += 1
                  setSelectedId(candidate.id)
                  setDetail(null)
                  setLoadingDetail(true)
                  setError('')
                  setNotice('')
                }}
                aria-pressed={selectedId === candidate.id}
              >
                <span className={styles.candidateTop}><strong>{candidate.title || 'Untitled supplier item'}</strong><span className={`${styles.status} ${styles[`status_${candidate.status}`]}`}>{STATUS_LABELS[candidate.status]}</span></span>
                <span className={styles.category}>{CATEGORY_LABELS[candidate.category]}</span>
                <span className={styles.meta}>Variant {candidate.cj_variant_id}{candidate.cj_variant_sku ? ` · ${candidate.cj_variant_sku}` : ''}</span>
                <span className={styles.meta}>Updated {displayDate(candidate.updated_at)}</span>
              </button>
            ))}
          </div>
          {totalPages > 1 ? <div className={styles.pagination}>
            <button type="button" onClick={() => setPage((value) => Math.max(1, value - 1))} disabled={page <= 1 || loadingQueue}>Previous</button>
            <button type="button" onClick={() => setPage((value) => Math.min(totalPages, value + 1))} disabled={page >= totalPages || loadingQueue}>Next</button>
          </div> : null}
        </div>

        <div className={styles.detailPanel}>
          {loadingDetail ? <p className={styles.empty} role="status">Loading candidate details…</p> : null}
          {!loadingDetail && !detail ? <div className={styles.empty}><strong>Select a candidate</strong><span>Its evidence, history, and review controls will appear here.</span></div> : null}
          {detail ? <>
            <div className={styles.detailHeader}>
              <div>
                <p className={styles.eyebrow}>CJ VARIANT · DESTINATION IE</p>
                <h3>{detail.candidate.title || 'Untitled supplier item'}</h3>
                <p className={styles.meta}>Product {detail.candidate.cj_product_id} · variant {detail.candidate.cj_variant_id}</p>
              </div>
              <span className={`${styles.status} ${styles[`status_${detail.candidate.status}`]}`}>{STATUS_LABELS[detail.candidate.status]}</span>
            </div>

            <div className={styles.facts}>
              <span><small>Category</small><strong>{CATEGORY_LABELS[detail.candidate.category]}</strong></span>
              <span><small>SKU</small><strong>{detail.candidate.cj_variant_sku || 'Not provided'}</strong></span>
              <span><small>First seen</small><strong>{displayDate(detail.candidate.first_seen_at)}</strong></span>
              <span><small>Last seen</small><strong>{displayDate(detail.candidate.last_seen_at)}</strong></span>
            </div>

            <details className={styles.snapshot}>
              <summary>Observed supplier snapshot · unverified</summary>
              <pre>{JSON.stringify(detail.candidate.observed_snapshot ?? {}, null, 2)}</pre>
            </details>

            <section className={styles.subsection} aria-labelledby="candidate-evidence-title">
              <div className={styles.subsectionHeading}><h4 id="candidate-evidence-title">Evidence ({detail.evidence.length})</h4><span>New evidence starts unreviewed</span></div>
              {detail.evidence.length === 0 ? <p className={styles.emptyInline}>No evidence has been recorded.</p> : null}
              <div className={styles.evidenceList}>
                {detail.evidence.map((evidence) => (
                  <article className={styles.evidenceCard} key={evidence.id}>
                    <div className={styles.evidenceHeading}>
                      <div><strong>{EVIDENCE_LABELS[evidence.evidence_type]}</strong><span>{evidence.source_label}</span></div>
                      <span className={`${styles.evidenceStatus} ${styles[`evidence_${evidence.review_status}`]}`}>{evidence.review_status.replaceAll('_', ' ')}</span>
                    </div>
                    <p className={styles.evidenceSummary}>{evidence.summary}</p>
                    {evidence.source_url ? <a href={evidence.source_url} target="_blank" rel="noopener noreferrer">Open source ↗</a> : null}
                    {evidence.review_notes ? <p className={styles.reviewNotes}>Reviewer note: {evidence.review_notes}</p> : null}
                    {evidence.review_status === 'unreviewed' ? <div className={styles.evidenceReview}>
                      <label>Reviewer outcome
                        <select value={evidenceReviewStatus[evidence.id] ?? ''} onChange={(event) => setEvidenceReviewStatus((current) => ({ ...current, [evidence.id]: event.target.value as Exclude<CjCandidateEvidenceReviewStatus, 'unreviewed'> }))}>
                          <option value="">Choose outcome</option>
                          {Object.entries(EVIDENCE_REVIEW_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                      </label>
                      <label>Reason
                        <input value={evidenceReviewReason[evidence.id] ?? ''} maxLength={500} onChange={(event) => setEvidenceReviewReason((current) => ({ ...current, [evidence.id]: event.target.value }))} placeholder="What did you check?" />
                      </label>
                      <button type="button" onClick={() => void reviewEvidence(evidence)} disabled={saving}>{saving ? 'Saving…' : 'Record evidence review'}</button>
                    </div> : null}
                  </article>
                ))}
              </div>

              <form className={styles.evidenceForm} onSubmit={(event) => void addEvidence(event)}>
                <h5>Add evidence reference</h5>
                <label>Evidence type
                  <select value={evidenceType} onChange={(event) => setEvidenceType(event.target.value as CjCandidateEvidenceType)}>
                    {CJ_CANDIDATE_EVIDENCE_TYPES.map((type) => <option key={type} value={type}>{EVIDENCE_LABELS[type]}</option>)}
                  </select>
                </label>
                <label>Source label<input required minLength={2} maxLength={160} value={sourceLabel} onChange={(event) => setSourceLabel(event.target.value)} placeholder="e.g. Manufacturer product page" /></label>
                <label>HTTPS source URL · optional<input type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={2000} value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://…" /></label>
                <label>Observation / notes<textarea required minLength={5} maxLength={2500} rows={3} value={evidenceSummary} onChange={(event) => setEvidenceSummary(event.target.value)} placeholder="Record what the source says. Separate observation from reviewer assessment." /></label>
                <button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Add as unreviewed evidence'}</button>
              </form>
            </section>

            <section className={styles.subsection} aria-labelledby="candidate-decision-title">
              <div className={styles.subsectionHeading}><h4 id="candidate-decision-title">Human review decision</h4><span>No approval or publish action</span></div>
              {availableTransitions.length ? <form className={styles.decisionForm} onSubmit={(event) => void reviewCandidate(event)}>
                <label>Next review status
                  <select value={nextStatus} required onChange={(event) => setNextStatus(event.target.value as CjCandidateStatus | '')}>
                    <option value="">Choose a permitted transition</option>
                    {availableTransitions.map((status) => <option key={status} value={status}>{NEXT_STATUS_LABELS[status]}</option>)}
                  </select>
                </label>
                <label>Decision reason<input required minLength={1} maxLength={500} value={candidateReason} onChange={(event) => setCandidateReason(event.target.value)} placeholder="Why is this review status changing?" /></label>
                <button type="submit" disabled={saving || !nextStatus}>{saving ? 'Saving…' : 'Record review status'}</button>
              </form> : <p className={styles.emptyInline}>No further status transition is available.</p>}
              <p className={styles.guardrail}>“Ready for private draft” only records readiness for a separate private-draft workflow. It does not create a catalogue item, publish, enable checkout, or place an order.</p>
            </section>

            <section className={styles.subsection} aria-labelledby="candidate-history-title">
              <div className={styles.subsectionHeading}><h4 id="candidate-history-title">Audit history ({detail.events.length})</h4><span>Append-only review events</span></div>
              {detail.events.length === 0 ? <p className={styles.emptyInline}>No audit events were returned.</p> : <ol className={styles.events}>
                {detail.events.map((item) => <li key={item.id}><span className={styles.eventDot} /><div><strong>{item.event_type.replaceAll('_', ' ')}</strong>{item.previous_status || item.next_status ? <span>{item.previous_status ?? '—'} → {item.next_status ?? '—'}</span> : null}{item.reason ? <p>{item.reason}</p> : null}<small>{displayDate(item.occurred_at)}</small></div></li>)}
              </ol>}
            </section>
          </> : null}
        </div>
      </div>
      <p className={styles.footerNote}>Supplier search and provider activity remain separately approval-gated. This queue performs only admin API reads and writes; it never calls CJ or publishes products.</p>
    </section>
  )
}
