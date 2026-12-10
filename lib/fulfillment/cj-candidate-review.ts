export const CJ_CANDIDATE_CATEGORIES = [
  'paper_stationery',
  'home_organisation_non_electrical',
  'home_decor_non_electrical',
] as const

export const CJ_CANDIDATE_STATUSES = [
  'new',
  'needs_evidence',
  'in_review',
  'ready_for_private_draft',
  'rejected',
] as const

export const CJ_CANDIDATE_EVIDENCE_TYPES = [
  'product_identity',
  'manufacturer_identity',
  'eu_responsible_person',
  'materials_and_intended_use',
  'labels_and_warnings',
  'instructions_language',
  'conformity_document',
  'variant_stock',
  'ireland_freight',
  'supplier_cost',
  'returns_arrangement',
  'seller_identity',
  'other',
] as const

export const CJ_CANDIDATE_EVIDENCE_REVIEW_STATUSES = [
  'unreviewed',
  'verified',
  'rejected',
  'needs_follow_up',
] as const

export type CjCandidateCategory = (typeof CJ_CANDIDATE_CATEGORIES)[number]
export type CjCandidateStatus = (typeof CJ_CANDIDATE_STATUSES)[number]
export type CjCandidateEvidenceType = (typeof CJ_CANDIDATE_EVIDENCE_TYPES)[number]
export type CjCandidateEvidenceReviewStatus = (typeof CJ_CANDIDATE_EVIDENCE_REVIEW_STATUSES)[number]

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

export type CreateCandidateInput = {
  cjProductId: string
  cjVariantId: string
  cjVariantSku: string | null
  title: string | null
  variantLabel: string | null
  category: CjCandidateCategory
  observedSnapshot: Record<string, unknown>
}

export type CandidateReviewInput = {
  nextStatus: CjCandidateStatus
  expectedUpdatedAt: string
  reason: string
}

export type AddCandidateEvidenceInput = {
  evidenceType: CjCandidateEvidenceType
  sourceLabel: string
  sourceUrl: string | null
  summary: string
}

export type ReviewCandidateEvidenceInput = {
  reviewStatus: Exclude<CjCandidateEvidenceReviewStatus, 'unreviewed'>
  expectedUpdatedAt: string
  reason: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function optionalText(value: unknown, field: string, maxLength: number): ValidationResult<string | null> {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  if (typeof value !== 'string') return { ok: false, error: `${field} must be text.` }
  const normalized = value.trim()
  if (!normalized) return { ok: true, value: null }
  if (normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
    return { ok: false, error: `${field} is too long or contains invalid characters.` }
  }
  return { ok: true, value: normalized }
}

function requiredText(value: unknown, field: string, minLength: number, maxLength: number): ValidationResult<string> {
  if (typeof value !== 'string') return { ok: false, error: `${field} is required.` }
  const normalized = value.trim()
  if (normalized.length < minLength || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
    return { ok: false, error: `${field} must be ${minLength}–${maxLength} characters.` }
  }
  return { ok: true, value: normalized }
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value))
}

function parseReasonAndVersion(value: Record<string, unknown>): ValidationResult<{ reason: string; expectedUpdatedAt: string }> {
  const reason = requiredText(value.reason, 'Review reason', 1, 500)
  if (!reason.ok) return reason
  // Preserve the original timestamp string (including any Postgres microseconds)
  // so the compare-and-swap RPC does not lose precision through JS Date parsing.
  if (!isIsoTimestamp(value.expectedUpdatedAt)) {
    return { ok: false, error: 'A valid expectedUpdatedAt timestamp is required.' }
  }
  return { ok: true, value: { reason: reason.value, expectedUpdatedAt: value.expectedUpdatedAt } }
}

export function isCjCandidateCategory(value: unknown): value is CjCandidateCategory {
  return typeof value === 'string' && (CJ_CANDIDATE_CATEGORIES as readonly string[]).includes(value)
}

export function isCjCandidateStatus(value: unknown): value is CjCandidateStatus {
  return typeof value === 'string' && (CJ_CANDIDATE_STATUSES as readonly string[]).includes(value)
}

export function isCjCandidateEvidenceType(value: unknown): value is CjCandidateEvidenceType {
  return typeof value === 'string' && (CJ_CANDIDATE_EVIDENCE_TYPES as readonly string[]).includes(value)
}

export function isCjCandidateEvidenceReviewStatus(value: unknown): value is CjCandidateEvidenceReviewStatus {
  return typeof value === 'string' && (CJ_CANDIDATE_EVIDENCE_REVIEW_STATUSES as readonly string[]).includes(value)
}

export function canTransitionCjCandidate(from: CjCandidateStatus, to: CjCandidateStatus): boolean {
  const transitions: Record<CjCandidateStatus, readonly CjCandidateStatus[]> = {
    new: ['needs_evidence', 'in_review', 'rejected'],
    needs_evidence: ['in_review', 'rejected'],
    in_review: ['needs_evidence', 'ready_for_private_draft', 'rejected'],
    ready_for_private_draft: ['in_review', 'rejected'],
    rejected: ['in_review'],
  }
  return transitions[from].includes(to)
}

export function parseCreateCandidateInput(value: unknown): ValidationResult<CreateCandidateInput> {
  if (!isRecord(value)) return { ok: false, error: 'Candidate details must be an object.' }
  if ('status' in value || 'isPublic' in value || 'is_public' in value || 'published' in value) {
    return { ok: false, error: 'Candidate status and publication fields are server-controlled.' }
  }
  if ('destinationCountryCode' in value && value.destinationCountryCode !== 'IE') {
    return { ok: false, error: 'Candidate destination is limited to Ireland (IE).' }
  }

  const productId = requiredText(value.productId, 'CJ product ID', 1, 120)
  if (!productId.ok) return productId
  const variantId = requiredText(value.variantId, 'CJ variant ID', 1, 120)
  if (!variantId.ok) return variantId
  if (!isCjCandidateCategory(value.category)) {
    return { ok: false, error: 'Choose one of the approved candidate categories.' }
  }

  const sku = optionalText(value.variantSku, 'CJ variant SKU', 160)
  if (!sku.ok) return sku
  const title = optionalText(value.title, 'Product title', 240)
  if (!title.ok) return title
  const variantLabel = optionalText(value.variantLabel, 'Variant label', 200)
  if (!variantLabel.ok) return variantLabel

  const observedSnapshot = value.observedSnapshot === undefined ? {} : value.observedSnapshot
  if (!isRecord(observedSnapshot)) {
    return { ok: false, error: 'Observed supplier data must be an object.' }
  }
  let serializedSnapshot: string
  try {
    serializedSnapshot = JSON.stringify(observedSnapshot)
  } catch {
    return { ok: false, error: 'Observed supplier data could not be serialized.' }
  }
  if (Buffer.byteLength(serializedSnapshot, 'utf8') > 24 * 1024) {
    return { ok: false, error: 'Observed supplier data exceeds the 24 KiB limit.' }
  }

  return {
    ok: true,
    value: {
      // IDs are trimmed only to remove transport whitespace; their case is preserved.
      cjProductId: productId.value,
      cjVariantId: variantId.value,
      cjVariantSku: sku.value,
      title: title.value,
      variantLabel: variantLabel.value,
      category: value.category,
      observedSnapshot,
    },
  }
}

export function parseCandidateReviewInput(value: unknown): ValidationResult<CandidateReviewInput> {
  if (!isRecord(value)) return { ok: false, error: 'Review details must be an object.' }
  if ('isPublic' in value || 'is_public' in value || 'published' in value) {
    return { ok: false, error: 'Publication is outside candidate review.' }
  }
  if (!isCjCandidateStatus(value.status)) return { ok: false, error: 'Choose a valid candidate review status.' }
  const reasonAndVersion = parseReasonAndVersion(value)
  if (!reasonAndVersion.ok) return reasonAndVersion
  return {
    ok: true,
    value: {
      nextStatus: value.status,
      expectedUpdatedAt: reasonAndVersion.value.expectedUpdatedAt,
      reason: reasonAndVersion.value.reason,
    },
  }
}

export function parseAddCandidateEvidenceInput(value: unknown): ValidationResult<AddCandidateEvidenceInput> {
  if (!isRecord(value)) return { ok: false, error: 'Evidence details must be an object.' }
  if ('reviewStatus' in value || 'review_status' in value || 'reviewedBy' in value || 'verified' in value) {
    return { ok: false, error: 'Evidence review state is assigned only by an admin review action.' }
  }
  if (!isCjCandidateEvidenceType(value.evidenceType)) {
    return { ok: false, error: 'Choose a valid evidence type.' }
  }
  const sourceLabel = requiredText(value.sourceLabel, 'Evidence source label', 2, 160)
  if (!sourceLabel.ok) return sourceLabel
  const summary = requiredText(value.summary, 'Evidence summary', 5, 2500)
  if (!summary.ok) return summary
  const sourceUrl = optionalText(value.sourceUrl, 'Evidence source URL', 2000)
  if (!sourceUrl.ok) return sourceUrl
  if (sourceUrl.value && !/^https:\/\/[^\s]+$/i.test(sourceUrl.value)) {
    return { ok: false, error: 'Evidence URLs must use HTTPS.' }
  }

  return {
    ok: true,
    value: {
      evidenceType: value.evidenceType,
      sourceLabel: sourceLabel.value,
      sourceUrl: sourceUrl.value,
      summary: summary.value,
    },
  }
}

export function parseCandidateEvidenceReviewInput(value: unknown): ValidationResult<ReviewCandidateEvidenceInput> {
  if (!isRecord(value)) return { ok: false, error: 'Evidence review details must be an object.' }
  if (!isCjCandidateEvidenceReviewStatus(value.reviewStatus) || value.reviewStatus === 'unreviewed') {
    return { ok: false, error: 'Choose verified, rejected, or needs follow-up.' }
  }
  const reasonAndVersion = parseReasonAndVersion(value)
  if (!reasonAndVersion.ok) return reasonAndVersion
  return {
    ok: true,
    value: {
      reviewStatus: value.reviewStatus,
      expectedUpdatedAt: reasonAndVersion.value.expectedUpdatedAt,
      reason: reasonAndVersion.value.reason,
    },
  }
}
