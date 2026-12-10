import type { VerifiedCjSellerIdentity } from './cj-seller-identity'

/**
 * Evidence and buyer-disclosure validation for the isolated CJ catalogue.
 *
 * These checks only verify that reviewable facts and references are present;
 * they do not certify a product or decide which laws apply. A reviewer must
 * record the actual category-specific evidence before a row can be published.
 */

export type CjEvidenceApplicability = 'required' | 'not_required'
export type CjResponsiblePersonRole = 'manufacturer' | 'authorised_representative' | 'importer' | 'not_applicable'
export type CjReturnMethod = 'postal' | 'courier' | 'collection'
export type CjReturnCostPayer = 'consumer' | 'trader'

export type CjReturnAddress = {
  recipient: string
  addressLines: string[]
  locality: string
  administrativeArea: string | null
  postalCode: string
  countryCode: string
}

export type CjReturnCostEstimate = {
  amountEurCents: number
  basis: 'estimate' | 'maximum'
}

/** Source-backed operational return facts; this is not a free-text legal policy. */
export type CjProductReturnsArrangementEvidence = {
  schemaVersion: 1
  returnAddress: CjReturnAddress
  returnMethod: CjReturnMethod
  normallyReturnableByPost: boolean
  changeOfMindReturnCostPayer: CjReturnCostPayer
  nonPostalReturnCostEstimate: CjReturnCostEstimate | null
  evidenceReferences: string[]
  assessment: string
}

export type CjAdditionalRequirementEvidence = {
  name: string
  applicability: CjEvidenceApplicability
  evidenceReference: string | null
  rationale: string | null
}

export type CjProductComplianceEvidence = {
  schemaVersion: 1
  manufacturerName: string
  manufacturerCountryCode: string
  manufacturerEvidenceReference: string
  responsiblePersonRole: CjResponsiblePersonRole
  responsiblePersonName: string | null
  responsiblePersonEvidenceReference: string | null
  responsiblePersonNotApplicableReason: string | null
  productEvidenceReferences: string[]
  categoryRuleReference: string
  categoryAssessment: string
  ceMarkingApplicability: CjEvidenceApplicability
  ceEvidenceReference: string | null
  ceNotRequiredReason: string | null
  safetyInformationApplicability: CjEvidenceApplicability
  safetyInformationLanguage: string | null
  safetyInformationEvidenceReference: string | null
  safetyInformationNotRequiredReason: string | null
  additionalRequirements: CjAdditionalRequirementEvidence[]
}

export type CjPublicSaleDisclosureFields = {
  legal_product_category?: unknown
  product_characteristics?: unknown
  title?: unknown
  variant_label?: unknown
  category?: unknown
  seller_legal_name?: unknown
  seller_display_name?: unknown
  seller_registered_address?: unknown
  seller_contact_email?: unknown
  delivery_disclosure?: unknown
  price_and_charges_disclosure?: unknown
  withdrawal_period_days?: unknown
  shipping_estimate?: unknown
  returns_arrangements_evidence?: unknown
  returns_arrangements_verified_at?: unknown
  returns_arrangements_verified_by?: unknown
  product_compliance_evidence?: unknown
  product_evidence_verified_at?: unknown
  product_evidence_verified_by?: unknown
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

/** Generic error code for any failed CRO lookup, mismatch, or incomplete record. */
export const CJ_SELLER_IDENTITY_GATE_REASON = 'seller_identity_cro_verification_failed'

function plainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function boundedText(value: unknown, min: number, max: number): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.trim()
  return cleaned.length >= min && cleaned.length <= max ? cleaned : null
}

function notPlaceholderText(value: string): boolean {
  return !/\b(?:tbd|tbc|unknown|not provided|not available|placeholder|sample address|example address)\b/i.test(value)
}

function evidenceReference(value: unknown): string | null {
  const cleaned = boundedText(value, 12, 2048)
  if (!cleaned) return null
  try {
    const parsed = new URL(cleaned)
    return parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password
      ? cleaned
      : null
  } catch {
    return null
  }
}

function applicability(value: unknown): CjEvidenceApplicability | null {
  return value === 'required' || value === 'not_required' ? value : null
}

function parseAdditionalRequirements(value: unknown): CjAdditionalRequirementEvidence[] | null {
  if (!Array.isArray(value) || value.length > 30) return null
  const parsed: CjAdditionalRequirementEvidence[] = []
  for (const itemValue of value) {
    const item = plainRecord(itemValue)
    const name = boundedText(item?.name, 2, 240)
    const applies = applicability(item?.applicability)
    if (!item || !name || !applies) return null
    const reference = item.evidenceReference == null ? null : evidenceReference(item.evidenceReference)
    const rationale = item.rationale == null ? null : boundedText(item.rationale, 20, 1200)
    if (applies === 'required' && !reference) return null
    if (applies === 'not_required' && !rationale) return null
    parsed.push({ name, applicability: applies, evidenceReference: reference, rationale })
  }
  return parsed
}

/** Parses actual, category-specific evidence records; approval flags are ignored. */
export function parseCjProductComplianceEvidence(value: unknown): CjProductComplianceEvidence | null {
  const input = plainRecord(value)
  if (!input || input.schemaVersion !== 1) return null

  const manufacturerName = boundedText(input.manufacturerName, 2, 240)
  const manufacturerCountryCode = typeof input.manufacturerCountryCode === 'string'
    ? input.manufacturerCountryCode.trim()
    : ''
  const manufacturerReference = evidenceReference(input.manufacturerEvidenceReference)
  const responsiblePersonRole = input.responsiblePersonRole
  const responsiblePersonName = input.responsiblePersonName == null ? null : boundedText(input.responsiblePersonName, 2, 240)
  const responsiblePersonReference = input.responsiblePersonEvidenceReference == null
    ? null
    : evidenceReference(input.responsiblePersonEvidenceReference)
  const responsiblePersonReason = input.responsiblePersonNotApplicableReason == null
    ? null
    : boundedText(input.responsiblePersonNotApplicableReason, 20, 1200)
  const productReferences = Array.isArray(input.productEvidenceReferences)
    ? input.productEvidenceReferences.map(evidenceReference)
    : null
  const categoryRuleReference = evidenceReference(input.categoryRuleReference)
  const categoryAssessment = boundedText(input.categoryAssessment, 30, 2400)
  const ceApplicability = applicability(input.ceMarkingApplicability)
  const ceReference = input.ceEvidenceReference == null ? null : evidenceReference(input.ceEvidenceReference)
  const ceReason = input.ceNotRequiredReason == null ? null : boundedText(input.ceNotRequiredReason, 20, 1200)
  const safetyApplicability = applicability(input.safetyInformationApplicability)
  const safetyLanguage = input.safetyInformationLanguage == null ? null : boundedText(input.safetyInformationLanguage, 2, 20)
  const safetyReference = input.safetyInformationEvidenceReference == null
    ? null
    : evidenceReference(input.safetyInformationEvidenceReference)
  const safetyReason = input.safetyInformationNotRequiredReason == null
    ? null
    : boundedText(input.safetyInformationNotRequiredReason, 20, 1200)
  const additionalRequirements = parseAdditionalRequirements(input.additionalRequirements)

  if (!manufacturerName || !/^[A-Z]{2}$/.test(manufacturerCountryCode) || !manufacturerReference
    || !['manufacturer', 'authorised_representative', 'importer', 'not_applicable'].includes(String(responsiblePersonRole))
    || !productReferences || productReferences.length < 1 || productReferences.length > 20
    || productReferences.some((reference) => !reference)
    || !categoryRuleReference || !categoryAssessment || !ceApplicability || !safetyApplicability
    || !additionalRequirements) return null

  if (responsiblePersonRole === 'not_applicable') {
    if (!responsiblePersonReason) return null
  } else if (!responsiblePersonName || !responsiblePersonReference) {
    return null
  }

  if (ceApplicability === 'required' && !ceReference) return null
  if (ceApplicability === 'not_required' && !ceReason) return null
  if (safetyApplicability === 'required' && (!safetyLanguage || !safetyReference)) return null
  if (safetyApplicability === 'not_required' && !safetyReason) return null

  return {
    schemaVersion: 1,
    manufacturerName,
    manufacturerCountryCode,
    manufacturerEvidenceReference: manufacturerReference,
    responsiblePersonRole: responsiblePersonRole as CjResponsiblePersonRole,
    responsiblePersonName,
    responsiblePersonEvidenceReference: responsiblePersonReference,
    responsiblePersonNotApplicableReason: responsiblePersonReason,
    productEvidenceReferences: productReferences as string[],
    categoryRuleReference,
    categoryAssessment,
    ceMarkingApplicability: ceApplicability,
    ceEvidenceReference: ceReference,
    ceNotRequiredReason: ceReason,
    safetyInformationApplicability: safetyApplicability,
    safetyInformationLanguage: safetyLanguage,
    safetyInformationEvidenceReference: safetyReference,
    safetyInformationNotRequiredReason: safetyReason,
    additionalRequirements,
  }
}

/** Parses a complete, reviewer-backed product return destination and route. */
export function parseCjProductReturnsArrangementEvidence(value: unknown): CjProductReturnsArrangementEvidence | null {
  const input = plainRecord(value)
  if (!input || input.schemaVersion !== 1) return null

  const rawAddress = plainRecord(input.returnAddress)
  const recipient = boundedText(rawAddress?.recipient, 2, 200)
  const addressLinesInput = rawAddress?.addressLines
  const addressLines = Array.isArray(addressLinesInput)
    ? addressLinesInput.map((line) => boundedText(line, 2, 200))
    : null
  const locality = boundedText(rawAddress?.locality, 2, 120)
  const administrativeArea = rawAddress?.administrativeArea == null
    ? null
    : boundedText(rawAddress.administrativeArea, 2, 120)
  const postalCode = boundedText(rawAddress?.postalCode, 2, 32)
  const countryCode = typeof rawAddress?.countryCode === 'string' ? rawAddress.countryCode.trim() : ''
  const returnMethod = input.returnMethod
  const normallyReturnableByPost = input.normallyReturnableByPost
  const changeOfMindReturnCostPayer = input.changeOfMindReturnCostPayer
  const estimateRaw = input.nonPostalReturnCostEstimate
  const estimateProvided = estimateRaw !== null && estimateRaw !== undefined
  const estimateInput = !estimateProvided
    ? null
    : plainRecord(estimateRaw)
  const evidenceReferences = Array.isArray(input.evidenceReferences)
    ? input.evidenceReferences.map(evidenceReference)
    : null
  const assessment = boundedText(input.assessment, 30, 2000)

  if (!recipient || !addressLines || addressLines.length < 1 || addressLines.length > 3
    || addressLines.some((line) => !line || !notPlaceholderText(line))
    || !locality || !postalCode || !/^[A-Z]{2}$/.test(countryCode)
    || (administrativeArea === null && rawAddress?.administrativeArea != null)
    || !['postal', 'courier', 'collection'].includes(String(returnMethod))
    || typeof normallyReturnableByPost !== 'boolean'
    || !['consumer', 'trader'].includes(String(changeOfMindReturnCostPayer))
    || !evidenceReferences || evidenceReferences.length < 1 || evidenceReferences.length > 10
    || evidenceReferences.some((reference) => !reference)
    || !assessment || !notPlaceholderText(assessment)
    || !notPlaceholderText(recipient)
    || !notPlaceholderText(locality)
    || !notPlaceholderText(postalCode)) return null

  const mustDiscloseEstimate = !normallyReturnableByPost && changeOfMindReturnCostPayer === 'consumer'
  let nonPostalReturnCostEstimate: CjReturnCostEstimate | null = null
  if (mustDiscloseEstimate) {
    const amountEurCents = estimateInput?.amountEurCents
    const basis = estimateInput?.basis
    if (!Number.isSafeInteger(amountEurCents) || Number(amountEurCents) < 0
      || !['estimate', 'maximum'].includes(String(basis))) return null
    nonPostalReturnCostEstimate = {
      amountEurCents: Number(amountEurCents),
      basis: basis as CjReturnCostEstimate['basis'],
    }
  } else if (estimateProvided) {
    // Do not show an estimate unless a consumer would actually be responsible
    // for a non-postal return; such a claim would otherwise be misleading.
    return null
  }

  return {
    schemaVersion: 1,
    returnAddress: {
      recipient,
      addressLines: addressLines as string[],
      locality,
      administrativeArea,
      postalCode,
      countryCode,
    },
    returnMethod: returnMethod as CjReturnMethod,
    normallyReturnableByPost,
    changeOfMindReturnCostPayer: changeOfMindReturnCostPayer as CjReturnCostPayer,
    nonPostalReturnCostEstimate,
    evidenceReferences: evidenceReferences as string[],
    assessment,
  }
}

export function formatCjReturnAddress(address: CjReturnAddress): string {
  return [
    address.recipient,
    ...address.addressLines,
    address.locality,
    address.administrativeArea,
    address.postalCode,
    address.countryCode,
  ].filter((part): part is string => Boolean(part)).join(', ')
}

/** True only when actual manufacturer/product references and a reviewed assessment exist. */
export function hasCjVerifiedProductEvidence(
  fields: CjPublicSaleDisclosureFields,
  now = Date.now(),
): boolean {
  const verifiedAt = typeof fields.product_evidence_verified_at === 'string'
    ? Date.parse(fields.product_evidence_verified_at)
    : Number.NaN
  const verifiedBy = typeof fields.product_evidence_verified_by === 'string'
    ? fields.product_evidence_verified_by
    : ''
  return parseCjProductComplianceEvidence(fields.product_compliance_evidence) !== null
    && UUID_PATTERN.test(verifiedBy)
    && Number.isFinite(verifiedAt)
    && verifiedAt <= now + 60_000
    && now - verifiedAt <= 365 * 24 * 60 * 60 * 1000
}

/** Return logistics need their own evidence and reviewer; legacy approval flags do not qualify. */
export function hasCjVerifiedReturnsArrangements(
  fields: CjPublicSaleDisclosureFields,
  now = Date.now(),
): boolean {
  const verifiedAt = typeof fields.returns_arrangements_verified_at === 'string'
    ? Date.parse(fields.returns_arrangements_verified_at)
    : Number.NaN
  const verifiedBy = typeof fields.returns_arrangements_verified_by === 'string'
    ? fields.returns_arrangements_verified_by
    : ''
  return parseCjProductReturnsArrangementEvidence(fields.returns_arrangements_evidence) !== null
    && UUID_PATTERN.test(verifiedBy)
    && Number.isFinite(verifiedAt)
    && verifiedAt <= now + 60_000
    && now - verifiedAt <= 365 * 24 * 60 * 60 * 1000
}

const CONTRADICTORY_RETURN_COPY_PATTERNS = [
  /\b(?:all sales (?:are )?final|final sale)\b/i,
  /\b(?:no|not accepted|not available)\s+(?:returns?|refunds?|withdrawals?)\b/i,
  /\bnon[-\s]?(?:returnable|refundable)\b/i,
  /\b(?:returns?|refunds?|withdrawals?)\s+(?:are|is|will be)\s+(?:not available|not accepted|at our discretion)\b/i,
  /\b(?:return|refund|withdrawal|cancellation)\s+(?:period|window|deadline)\b[^.!?]{0,100}\b(?:[1-9]|1[0-3])\s*days?\b/i,
  /\b(?:must|have to|need to)\s+(?:request|return|send|notify)\b[^.!?]{0,100}\b(?:[1-9]|1[0-3])\s*days?\b/i,
  /\b(?:buyer|consumer|customer)\s+(?:is|are|will be)\s+responsible for (?:all|any) return costs\b/i,
  /\b(?:email|contact us)\s+(?:is|must be)\s+(?:the )?(?:only|exclusive)\s+(?:way|method|means)\b/i,
  /\b(?:statutory|consumer) rights\s+(?:are|is|have been)\s+(?:waived|excluded|given up)\b/i,
  /\b(?:defective|faulty|non[-\s]?conforming)\w*\b[^.!?]{0,120}\b(?:buyer|consumer|customer)\b[^.!?]{0,120}\breturn costs?\b/i,
]

/** Rejects product/catalogue text that conflicts with the fixed consumer-rights wording. */
export function hasContradictoryCjReturnCopy(fields: CjPublicSaleDisclosureFields): boolean {
  const visibleText = [
    fields.legal_product_category,
    fields.product_characteristics,
    fields.title,
    fields.variant_label,
    fields.category,
    fields.delivery_disclosure,
    fields.price_and_charges_disclosure,
    fields.shipping_estimate,
  ].filter((value): value is string => typeof value === 'string')
  return visibleText.some((text) => CONTRADICTORY_RETURN_COPY_PATTERNS.some((pattern) => pattern.test(text)))
}

function normalizedSellerText(value: unknown): string | null {
  const text = boundedText(value, 1, 600)
  return text?.replace(/\s*,\s*/g, ', ').replace(/\s+/g, ' ').toLocaleLowerCase('en-IE') ?? null
}

/** Validates precontract disclosures against a fresh, independently verified CRO record. */
export function hasCjPublicSaleDisclosures(
  fields: CjPublicSaleDisclosureFields,
  verifiedSellerIdentity: VerifiedCjSellerIdentity | null,
  now = Date.now(),
): boolean {
  if (!verifiedSellerIdentity
    || boundedText(fields.seller_legal_name, 2, 200) !== verifiedSellerIdentity.legalName
    || boundedText(fields.seller_display_name, 2, 160) !== verifiedSellerIdentity.displayName
    || normalizedSellerText(fields.seller_registered_address) !== normalizedSellerText(verifiedSellerIdentity.registeredAddress)) {
    return false
  }

  const email = boundedText(fields.seller_contact_email, 3, 320)
  const withdrawalDays = typeof fields.withdrawal_period_days === 'number'
    ? fields.withdrawal_period_days
    : Number(fields.withdrawal_period_days)
  return Boolean(
    boundedText(fields.legal_product_category, 2, 160)
    && boundedText(fields.product_characteristics, 20, 1200)
    && boundedText(fields.seller_legal_name, 2, 200)
    && boundedText(fields.seller_display_name, 2, 160)
    && boundedText(fields.seller_registered_address, 12, 600)
    && email && EMAIL_PATTERN.test(email)
    && boundedText(fields.delivery_disclosure, 20, 1600)
    && boundedText(fields.price_and_charges_disclosure, 20, 1600)
    && Number.isSafeInteger(withdrawalDays) && withdrawalDays === 14
    && hasCjVerifiedReturnsArrangements(fields, now)
    && !hasContradictoryCjReturnCopy(fields)
  )
}

/** Shared fixed wording: the buyer, not FreeTrust, pays disclosed import charges when due. */
export const CJ_NO_IOSS_DISCLOSURE = 'No IOSS is used. If this order is imported, import VAT, customs duties and carrier or clearance fees are not included in the displayed price and may be payable by you on delivery.'

/** Approved contact channel for FreeTrust supplier-product return requests. */
export const CJ_RETURNS_CONTACT_EMAIL = 'hello@freetrust.co'

export const CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE = 'For a FreeTrust product bought online, you may withdraw for change of mind within 14 days from the day you receive the goods. Tell us within that period with a clear statement, then return the goods within a further 14 days after your notice. We refund the price and the cost of the least expensive standard delivery option (not any premium-delivery extra) within 14 days after notice; we may withhold the refund until we receive the goods or proof of return, whichever comes first. Refunds use the original payment method without a fee. A reduction for handling beyond what is needed to inspect the goods applies only where the law permits.'

export const CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE = 'You pay direct change-of-mind return costs only if FreeTrust disclosed that responsibility before the contract. If the goods cannot normally be returned by post and you would bear that cost, the required cost estimate is shown before purchase.'

export const CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE = 'If goods are defective or otherwise do not conform with the contract, your Irish statutory rights are unaffected, including the qualifying 30-day short-term right to terminate where it applies. Statutory repair or replacement must be free, completed within a reasonable time, and cause no significant inconvenience; FreeTrust takes back goods for repair or replacement at its expense. If you terminate under a statutory remedy, the goods are returned at the trader’s expense and FreeTrust reimburses the price paid and any return costs you incurred when it receives the goods or, if it chooses, your proof of return. Reimbursement is made without undue delay and no later than 14 days after receipt of the goods or proof, using the same payment method without a fee. A final-termination refund may be reduced only for excess depreciation where the law permits.'

export const CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE = 'You may tell us by any clear statement that communicates your decision. hello@freetrust.co is a convenient contact, not the exclusive way to exercise a right.'

export const CJ_PREPAYMENT_CONSUMER_RIGHTS_DISCLOSURE = [
  CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE,
  CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE,
  CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE,
  CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE,
].join(' ')

/** Compact version for Stripe's 1,200-character pre-payment submit message. */
export const CJ_STRIPE_PREPAYMENT_CONSUMER_RIGHTS_DISCLOSURE = 'Withdrawal: Notify within 14 days after delivery; return within 14 days after notice. Refund price + least-cost standard delivery (not premium) within 14 days of notice; we may wait for goods/proof. Original payment method, no fee; excess-handling reduction only as law permits. Irish statutory rights remain: qualifying 30-day termination; free repair/replacement within reasonable time, without significant inconvenience; FreeTrust pays take-back. On termination, price + return costs refunded within 14 days of receipt of goods/proof, same method/no fee. Any clear statement; email not exclusive.'

export const CJ_STRIPE_CHECKOUT_TEXT_MAX_CHARS = 1200
const CJ_STRIPE_NO_IOSS_DISCLOSURE = 'No IOSS: if imported, you may owe import VAT, customs duties and carrier/clearance fees, not included here.'

export function buildCjStripeCheckoutDisclosure(
  arrangements: CjProductReturnsArrangementEvidence,
  sellerIdentity: VerifiedCjSellerIdentity,
): string | null {
  const methodLabel = arrangements.returnMethod === 'postal'
    ? 'postal service'
    : arrangements.returnMethod === 'courier'
      ? 'courier'
      : 'collection'
  const costPayer = arrangements.changeOfMindReturnCostPayer === 'consumer'
    ? 'You pay direct change-of-mind return costs only if disclosed before contract.'
    : 'FreeTrust pays direct change-of-mind return costs.'
  const estimate = arrangements.nonPostalReturnCostEstimate
    ? `${arrangements.nonPostalReturnCostEstimate.basis === 'maximum' ? 'Maximum' : 'Estimated'} direct non-postal return cost to you: ${new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(arrangements.nonPostalReturnCostEstimate.amountEurCents / 100)}.`
    : ''
  const sellerDisclosure = `Seller: ${sellerIdentity.legalName} trading as ${sellerIdentity.tradingName}; registered office: ${sellerIdentity.registeredAddress}.`
  const postalReturn = arrangements.normallyReturnableByPost
    ? 'This product can normally be returned by post.'
    : 'Not normally returnable by post.'
  const message = [
    sellerDisclosure,
    CJ_STRIPE_NO_IOSS_DISCLOSURE,
    CJ_STRIPE_PREPAYMENT_CONSUMER_RIGHTS_DISCLOSURE,
    `Return to ${formatCjReturnAddress(arrangements.returnAddress)} via ${methodLabel}.`,
    postalReturn,
    costPayer,
    estimate,
  ].filter(Boolean).join(' ')
  return message.length <= CJ_STRIPE_CHECKOUT_TEXT_MAX_CHARS ? message : null
}
