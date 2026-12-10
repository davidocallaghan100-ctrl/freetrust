import 'server-only'
import type { CjDropshippingClient, CjFreightQuote, CjProductDetails, CjProductVariant } from '@/lib/fulfillment/cj-client'
import { verifiedStockByVariant } from '@/lib/fulfillment/cj-client'
import { meetsCjMinimumMargin, usdToCents } from '@/lib/fulfillment/cj-pricing'
import { isCjRecipientEncryptionConfigured } from '@/lib/fulfillment/cj-recipient-crypto'
import { verifyCjSellerIdentity, type VerifiedCjSellerIdentity } from '@/lib/fulfillment/cj-seller-identity'
import {
  buildCjStripeCheckoutDisclosure,
  CJ_NO_IOSS_DISCLOSURE,
  CJ_RETURNS_CONTACT_EMAIL,
  hasCjPublicSaleDisclosures,
  hasCjVerifiedProductEvidence,
  parseCjProductReturnsArrangementEvidence,
  parseCjProductComplianceEvidence,
  type CjProductReturnsArrangementEvidence,
} from '@/lib/fulfillment/cj-compliance'

export const CJ_CATALOGUE_MAX_AGE_MS = 6 * 60 * 60 * 1000

export type CjCatalogueRow = {
  id: string
  cj_product_id: string
  cj_variant_id: string
  cj_variant_sku: string | null
  title: string
  variant_label: string | null
  image_url: string | null
  category: string | null
  supplier_unit_cost_usd_cents: number | null
  shipping_cost_usd_cents: number | null
  landed_cost_eur_cents: number | null
  retail_price_eur_cents: number | null
  verified_stock: number
  source_country_code: string | null
  destination_country_code: string
  logistics_name: string | null
  inventory_checked_at: string | null
  shipping_checked_at: string | null
  tax_policy_approved: boolean
  compliance_approved: boolean
  returns_policy_approved: boolean
  pricing_approved: boolean
  status: 'draft' | 'active' | 'paused' | 'archived'
  is_public: boolean
  supplier_snapshot: Record<string, unknown>
  fx_usd_to_eur_rate: number | string | null
  max_supplier_payment_usd_cents: number | null
  stock_auto_restore_eligible?: boolean
  shipping_estimate: string | null
  legal_product_category?: string | null
  product_characteristics?: string | null
  seller_legal_name?: string | null
  seller_display_name?: string | null
  seller_registered_address?: string | null
  seller_contact_email?: string | null
  delivery_disclosure?: string | null
  price_and_charges_disclosure?: string | null
  withdrawal_period_days?: number | null
  returns_arrangements_evidence?: unknown
  returns_arrangements_verified_at?: string | null
  returns_arrangements_verified_by?: string | null
  product_compliance_evidence?: unknown
  product_evidence_verified_at?: string | null
  product_evidence_verified_by?: string | null
}

export type CjPublicProduct = {
  id: string
  title: string
  variantLabel: string | null
  imageUrl: string | null
  images: string[]
  category: string | null
  description: string
  manufacturerName: string
  manufacturerCountryCode: string
  responsiblePersonName: string | null
  responsiblePersonRole: string | null
  priceEurCents: number
  currency: 'EUR'
  verifiedStock: number
  destinationCountryCode: 'IE'
  logisticsName: string
  shippingEstimate: string | null
  sellerLegalName: string
  sellerDisplayName: string
  sellerCompanyNumber: string
  sellerRegisteredAddress: string
  sellerContactEmail: string
  deliveryDisclosure: string
  priceAndChargesDisclosure: string
  withdrawalPeriodDays: number
  returnAddress: CjProductReturnsArrangementEvidence['returnAddress']
  returnMethod: CjProductReturnsArrangementEvidence['returnMethod']
  normallyReturnableByPost: boolean
  changeOfMindReturnCostPayer: CjProductReturnsArrangementEvidence['changeOfMindReturnCostPayer']
  nonPostalReturnCostEstimate: CjProductReturnsArrangementEvidence['nonPostalReturnCostEstimate']
  returnsContactEmail: string
  noIossDisclosure: string
}

function checkedRecently(value: string | null, now: number): boolean {
  if (!value) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && timestamp <= now + 60_000 && now - timestamp <= CJ_CATALOGUE_MAX_AGE_MS
}

export function isPublicCjProduct(
  row: CjCatalogueRow,
  verifiedSellerIdentity: VerifiedCjSellerIdentity | null,
  now = Date.now(),
): boolean {
  const eurPerUsd = typeof row.fx_usd_to_eur_rate === 'number'
    ? row.fx_usd_to_eur_rate
    : Number(row.fx_usd_to_eur_rate)
  const returnsArrangements = parseCjProductReturnsArrangementEvidence(row.returns_arrangements_evidence)
  return row.is_public === true
    && row.status === 'active'
    && row.destination_country_code === 'IE'
    && /^[A-Z]{2}$/.test(row.source_country_code ?? '')
    && typeof row.cj_product_id === 'string'
    && row.cj_product_id === row.cj_product_id.trim()
    && /^[A-Za-z0-9-]{1,64}$/.test(row.cj_product_id)
    && typeof row.cj_variant_id === 'string'
    && row.cj_variant_id === row.cj_variant_id.trim()
    && /^[A-Za-z0-9-]{1,64}$/.test(row.cj_variant_id)
    && typeof row.cj_variant_sku === 'string'
    && row.cj_variant_sku === row.cj_variant_sku.trim()
    && row.cj_variant_sku.length > 0
    && row.cj_variant_sku.length <= 100
    && Number.isSafeInteger(row.verified_stock)
    && row.verified_stock > 0
    && checkedRecently(row.inventory_checked_at, now)
    && checkedRecently(row.shipping_checked_at, now)
    && row.supplier_unit_cost_usd_cents !== null
    && row.supplier_unit_cost_usd_cents > 0
    && row.shipping_cost_usd_cents !== null
    && row.shipping_cost_usd_cents >= 0
    && row.landed_cost_eur_cents !== null
    && row.retail_price_eur_cents !== null
    && meetsCjMinimumMargin(row.landed_cost_eur_cents, row.retail_price_eur_cents)
    && row.tax_policy_approved === true
    && row.pricing_approved === true
    && verifiedSellerIdentity !== null
    && Number.isFinite(eurPerUsd)
    && eurPerUsd > 0
    && Number.isSafeInteger(row.max_supplier_payment_usd_cents)
    && Number(row.max_supplier_payment_usd_cents) > 0
    && hasCjPublicSaleDisclosures(row, verifiedSellerIdentity, now)
    && returnsArrangements !== null
    && buildCjStripeCheckoutDisclosure(returnsArrangements, verifiedSellerIdentity) !== null
    && hasCjVerifiedProductEvidence(row, now)
    && typeof row.title === 'string'
    && row.title.trim().length > 0
    && typeof row.logistics_name === 'string'
    && row.logistics_name.trim().length > 0
}

export function toCjPublicProduct(row: CjCatalogueRow, verifiedSellerIdentity: VerifiedCjSellerIdentity | null): CjPublicProduct {
  const evidence = parseCjProductComplianceEvidence(row.product_compliance_evidence)
  const returnsArrangements = parseCjProductReturnsArrangementEvidence(row.returns_arrangements_evidence)
  if (!verifiedSellerIdentity) {
    throw new Error('CJ seller-of-record identity could not be verified from the official CRO API')
  }
  if (!evidence || !returnsArrangements
    || buildCjStripeCheckoutDisclosure(returnsArrangements, verifiedSellerIdentity) === null
    || !hasCjPublicSaleDisclosures(row, verifiedSellerIdentity) || !hasCjVerifiedProductEvidence(row)) {
    throw new Error('CJ product is missing verified evidence or buyer disclosures')
  }
  const snapshot = row.supplier_snapshot && typeof row.supplier_snapshot === 'object' ? row.supplier_snapshot : {}
  const rawImages = Array.isArray(snapshot.productImages) ? snapshot.productImages : []
  const images = rawImages
    .filter((image): image is string => typeof image === 'string' && image.startsWith('https://'))
    .slice(0, 8)
  return {
    id: row.id,
    title: row.title,
    variantLabel: row.variant_label,
    imageUrl: row.image_url?.startsWith('https://') ? row.image_url : null,
    images,
    category: row.legal_product_category ?? null,
    description: row.product_characteristics!,
    manufacturerName: evidence.manufacturerName,
    manufacturerCountryCode: evidence.manufacturerCountryCode,
    responsiblePersonName: evidence.responsiblePersonName,
    responsiblePersonRole: evidence.responsiblePersonRole === 'not_applicable' ? null : evidence.responsiblePersonRole,
    priceEurCents: row.retail_price_eur_cents!,
    currency: 'EUR',
    verifiedStock: row.verified_stock,
    destinationCountryCode: 'IE',
    logisticsName: row.logistics_name!,
    shippingEstimate: row.shipping_estimate,
    sellerLegalName: verifiedSellerIdentity.legalName,
    sellerDisplayName: verifiedSellerIdentity.displayName,
    sellerCompanyNumber: verifiedSellerIdentity.companyNumber,
    sellerRegisteredAddress: verifiedSellerIdentity.registeredAddress,
    sellerContactEmail: row.seller_contact_email!,
    deliveryDisclosure: row.delivery_disclosure!,
    priceAndChargesDisclosure: row.price_and_charges_disclosure!,
    withdrawalPeriodDays: row.withdrawal_period_days!,
    returnAddress: returnsArrangements.returnAddress,
    returnMethod: returnsArrangements.returnMethod,
    normallyReturnableByPost: returnsArrangements.normallyReturnableByPost,
    changeOfMindReturnCostPayer: returnsArrangements.changeOfMindReturnCostPayer,
    nonPostalReturnCostEstimate: returnsArrangements.nonPostalReturnCostEstimate,
    returnsContactEmail: CJ_RETURNS_CONTACT_EMAIL,
    noIossDisclosure: CJ_NO_IOSS_DISCLOSURE,
  }
}

const PUBLIC_CATALOGUE_COLUMNS = [
  'id', 'cj_product_id', 'cj_variant_id', 'cj_variant_sku', 'title', 'variant_label', 'image_url', 'category',
  'supplier_unit_cost_usd_cents', 'shipping_cost_usd_cents', 'landed_cost_eur_cents', 'retail_price_eur_cents',
  'verified_stock', 'source_country_code', 'destination_country_code', 'logistics_name', 'inventory_checked_at',
  'shipping_checked_at', 'tax_policy_approved', 'pricing_approved',
  'status', 'is_public', 'supplier_snapshot', 'fx_usd_to_eur_rate', 'max_supplier_payment_usd_cents', 'stock_auto_restore_eligible',
  'shipping_estimate', 'legal_product_category', 'product_characteristics', 'seller_legal_name', 'seller_display_name',
  'seller_registered_address', 'seller_contact_email',
  'delivery_disclosure', 'price_and_charges_disclosure', 'withdrawal_period_days',
  'returns_arrangements_evidence', 'returns_arrangements_verified_at', 'returns_arrangements_verified_by',
  'product_compliance_evidence',
  'product_evidence_verified_at', 'product_evidence_verified_by',
].join(',')

export async function listPublicCjProducts(
  supabase: any,
  now = Date.now(),
  verifySellerIdentity: () => Promise<VerifiedCjSellerIdentity | null> = verifyCjSellerIdentity,
): Promise<CjPublicProduct[]> {
  if (!isCjLiveSaleEnabled() || !isCjLiveOrderProcessingEnabled()) return []
  const verifiedSellerIdentity = await verifySellerIdentity()
  if (!verifiedSellerIdentity) return []
  const cutoff = new Date(now - CJ_CATALOGUE_MAX_AGE_MS).toISOString()
  const pageSize = 250
  const rows: CjCatalogueRow[] = []
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('cj_supplier_catalogue')
      .select(PUBLIC_CATALOGUE_COLUMNS)
      .eq('is_public', true)
      .eq('status', 'active')
      .eq('destination_country_code', 'IE')
      .eq('tax_policy_approved', true)
      .eq('pricing_approved', true)
      .gt('verified_stock', 0)
      .gte('inventory_checked_at', cutoff)
      .gte('shipping_checked_at', cutoff)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1)
    if (error) throw new Error('CJ public catalogue is unavailable')
    const page = (data ?? []) as CjCatalogueRow[]
    rows.push(...page)
    if (page.length < pageSize) break
  }
  return rows
    .filter((row) => isPublicCjProduct(row, verifiedSellerIdentity, now))
    .map((row) => toCjPublicProduct(row, verifiedSellerIdentity))
}

export async function getPublicCjProduct(supabase: any, id: string, now = Date.now()): Promise<CjPublicProduct | null> {
  if (!isCjLiveSaleEnabled() || !isCjLiveOrderProcessingEnabled()) return null
  const verifiedSellerIdentity = await verifyCjSellerIdentity()
  if (!verifiedSellerIdentity) return null
  const cutoff = new Date(now - CJ_CATALOGUE_MAX_AGE_MS).toISOString()
  const { data, error } = await supabase
    .from('cj_supplier_catalogue')
    .select(PUBLIC_CATALOGUE_COLUMNS)
    .eq('id', id)
    .eq('is_public', true)
    .eq('status', 'active')
    .eq('destination_country_code', 'IE')
    .eq('tax_policy_approved', true)
    .eq('pricing_approved', true)
    .gte('inventory_checked_at', cutoff)
    .gte('shipping_checked_at', cutoff)
    .maybeSingle()
  if (error) throw new Error('CJ product lookup failed')
  if (!data || !isPublicCjProduct(data as CjCatalogueRow, verifiedSellerIdentity, now)) return null
  return toCjPublicProduct(data as CjCatalogueRow, verifiedSellerIdentity)
}

export function isCjLiveSaleEnabled(): boolean {
  // This is configuration only, not seller identity proof. Every public read
  // separately performs a live CRO verification before querying products.
  return process.env.CJ_LIVE_SALE_ENABLED === 'true'
}

/** Catalogue sync can pause or republish rows, so its cron is opt-in by default. */
export function isCjCatalogueSyncEnabled(): boolean {
  return process.env.CJ_CATALOGUE_SYNC_ENABLED === 'true'
}

/** Refund automation must be ready before accepting new supplier-product payments. */
export function isCjRefundAutomationEnabled(): boolean {
  return process.env.CJ_REFUND_AUTOMATION_ENABLED === 'true'
}

export function isCjLiveOrderProcessingEnabled(): boolean {
  return isCjLiveSaleEnabled()
    && process.env.CJ_LIVE_ORDER_SUBMISSION_ENABLED === 'true'
    && isCjRefundAutomationEnabled()
    && Boolean(process.env.CJ_API_KEY?.trim())
    && Boolean(process.env.STRIPE_SECRET_KEY?.trim())
    && Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim())
    && Boolean(process.env.CRON_SECRET?.trim())
    && isCjRecipientEncryptionConfigured()
}

export function validPublicCjProductId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function plainString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function productProperties(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  if (typeof value !== 'string' || !value.trim()) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  } catch {
    // CJ occasionally returns the English property list as a plain string.
  }
  return [value.trim()]
}

export function selectedFreightTotalUsdCents(quote: CjFreightQuote): number | null {
  const declared = usdToCents(quote.totalPostageFee)
  if (declared !== null) return declared
  const postage = usdToCents(quote.wrapPostage ?? quote.discountFee)
  const taxes = quote.taxesFee == null || quote.taxesFee === '' ? 0 : usdToCents(quote.taxesFee)
  const clearance = quote.clearanceOperationFee == null || quote.clearanceOperationFee === '' ? 0 : usdToCents(quote.clearanceOperationFee)
  const tariff = quote.tariff == null || quote.tariff === '' ? 0 : usdToCents(quote.tariff)
  if ([postage, taxes, clearance, tariff].some((part) => part === null)) return null
  return (postage as number) + (taxes as number) + (clearance as number) + (tariff as number)
}

export type CjDraftImportInput = {
  productId: string
  variantId: string
  originCountryCode: string
  logisticsName: string
  zip?: string
}

export class CjCatalogueVariantConflictError extends Error {
  constructor() {
    super('This exact CJ variant already exists in the supplier catalogue. Review the existing record instead of overwriting it.')
    this.name = 'CjCatalogueVariantConflictError'
  }
}

/** Re-fetches current CJ facts and saves a private draft only; never publishes. */
export async function importCjProductAsDraft(
  supabase: any,
  client: CjDropshippingClient,
  input: CjDraftImportInput,
  now = new Date(),
): Promise<{ id: string; title: string; variantLabel: string | null; verifiedStock: number; status: 'draft'; isPublic: false }> {
  const productId = plainString(input.productId, 64)
  const variantId = plainString(input.variantId, 64)
  const originCountryCode = plainString(input.originCountryCode, 2).toUpperCase()
  const logisticsName = plainString(input.logisticsName, 50)
  if (!productId || !variantId || !/^[A-Z]{2}$/.test(originCountryCode) || !logisticsName) {
    throw new Error('Provide the exact CJ product, variant, stock origin, and freight service')
  }

  const [details, inventory] = await Promise.all([
    client.getProductDetails(productId),
    client.getProductInventory(productId),
  ])
  if (details.pid !== productId || String(details.saleStatus ?? details.status) !== '3') {
    throw new Error('CJ no longer reports the selected product as on sale')
  }

  const variant = (Array.isArray(details.variants) ? details.variants : [])
    .find((item): item is CjProductVariant => Boolean(item && item.vid === variantId))
  const stock = verifiedStockByVariant(inventory).find((item) => item.variantId === variantId)
  const warehouse = stock?.warehouses.find((item) => item.countryCode === originCountryCode)
  if (!variant || !variant.variantSku || !warehouse || warehouse.quantity < 1) {
    throw new Error('Selected CJ variant does not have current positive verified warehouse stock')
  }

  const weightGrams = Number(variant.variantWeight)
  const wrapWeightGrams = Number(details.packingWeight)
  const volumeMm3 = Number(variant.variantVolume)
  const properties = productProperties(details.productProEnSet)
  const unitCostCents = usdToCents(variant.variantSellPrice)
  if (!Number.isFinite(weightGrams) || weightGrams <= 0 || !Number.isFinite(wrapWeightGrams) || wrapWeightGrams <= 0
    || !Number.isFinite(volumeMm3) || volumeMm3 <= 0 || !properties.length || unitCostCents === null || unitCostCents <= 0) {
    throw new Error('CJ product data is incomplete; no product fields were guessed')
  }

  const freight = await client.calculateFreight({
    startCountryCode: originCountryCode,
    endCountryCode: 'IE',
    ...(input.zip?.trim() ? { zip: input.zip.trim().slice(0, 20) } : {}),
    variantId,
    sku: variant.variantSku,
    quantity: 1,
    weightGrams,
    wrapWeightGrams,
    volumeMm3,
    productProperties: properties,
  })
  const quote = freight.find((item) => (item.option?.enName ?? item.channel?.enName) === logisticsName)
  if (!quote || quote.errorEn) throw new Error('Selected CJ Ireland freight option is no longer available')
  const shippingCostCents = selectedFreightTotalUsdCents(quote)
  if (shippingCostCents === null) throw new Error('CJ freight response did not include a complete cost')

  const title = plainString(details.productNameEn, 240)
  if (!title) throw new Error('CJ product has no usable product title')
  const variantLabel = plainString(variant.variantNameEn ?? variant.variantKey ?? variant.variantStandard ?? variant.variantSku, 240) || null
  const images = [
    ...(Array.isArray(details.productImageSet) ? details.productImageSet : []),
    details.bigImage,
    variant.variantImage,
  ].filter((image): image is string => typeof image === 'string' && image.startsWith('https://')).slice(0, 8)
  const timestamp = now.toISOString()

  const { data, error } = await supabase
    .from('cj_supplier_catalogue')
    .insert({
      cj_product_id: productId,
      cj_variant_id: variantId,
      cj_variant_sku: variant.variantSku,
      title,
      variant_label: variantLabel,
      image_url: images[0] ?? null,
      category: null,
      supplier_unit_cost_usd_cents: unitCostCents,
      shipping_cost_usd_cents: shippingCostCents,
      landed_cost_eur_cents: null,
      retail_price_eur_cents: null,
      max_supplier_payment_usd_cents: null,
      fx_usd_to_eur_rate: null,
      verified_stock: warehouse.quantity,
      source_country_code: originCountryCode,
      destination_country_code: 'IE',
      logistics_name: logisticsName,
      shipping_estimate: quote.arrivalTime ? plainString(quote.arrivalTime, 120) : null,
      inventory_checked_at: timestamp,
      shipping_checked_at: timestamp,
      // No-IOSS describes who pays import charges; it is not tax advice or
      // product/destination tax approval. D6 review must be recorded separately.
      tax_policy_approved: false,
      compliance_approved: false,
      returns_policy_approved: false,
      pricing_approved: false,
      status: 'draft',
      is_public: false,
      last_sync_error_code: null,
      supplier_snapshot: {
        productImages: images,
        description: '',
        customsPolicy: 'no_ioss_buyer_responsible',
        productProperties: properties,
        variantWeightGrams: weightGrams,
        packedWeightGrams: wrapWeightGrams,
        variantVolumeMm3: volumeMm3,
        logisticsName,
        freightQuote: {
          checkedAt: timestamp,
          totalPostageFee: quote.totalPostageFee ?? null,
          wrapPostage: quote.wrapPostage ?? quote.discountFee ?? null,
          taxesFee: quote.taxesFee ?? null,
          clearanceOperationFee: quote.clearanceOperationFee ?? null,
          tariff: quote.tariff ?? null,
        },
      },
      updated_at: timestamp,
    })
    .select('id,title,variant_label,verified_stock,status,is_public')
    .single()

  if (error?.code === '23505') throw new CjCatalogueVariantConflictError()
  if (error || !data) throw new Error('Private CJ draft could not be saved')
  return {
    id: data.id,
    title: data.title,
    variantLabel: data.variant_label,
    verifiedStock: Number(data.verified_stock) || 0,
    status: 'draft',
    isPublic: false,
  }
}
