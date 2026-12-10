import 'server-only'
import type { CjDropshippingClient } from './cj-client'
import { verifiedStockByVariant, verifiedWarehouseQuantity } from './cj-client'
import { selectedFreightTotalUsdCents, type CjCatalogueRow } from './cj-catalogue'
import { meetsCjMinimumMargin, minimumRetailPriceEurCents, usdToCents } from './cj-pricing'
import {
  CJ_SELLER_IDENTITY_GATE_REASON,
  hasCjPublicSaleDisclosures,
  hasCjVerifiedProductEvidence,
} from './cj-compliance'
import { verifyCjSellerIdentity, type VerifiedCjSellerIdentity } from './cj-seller-identity'

export type CjCatalogueSyncResult = {
  catalogueId: string
  outcome: 'synced' | 'paused' | 'retryable_error' | 'skipped'
  errorCode: string | null
  verifiedStock: number | null
  retailPriceEurCents: number | null
}

export type CjSellerIdentityVerifier = () => Promise<VerifiedCjSellerIdentity | null>

type SyncClient = Pick<CjDropshippingClient, 'getProductDetails' | 'getProductInventory' | 'calculateFreight'>
type PersistCatalogueUpdate = (update: Record<string, unknown>) => Promise<void>

function plainString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().slice(0, max)
  return text || null
}

function imagesFor(details: { productImageSet?: string[]; bigImage?: string | null }, variantImage?: string | null): string[] {
  return [...(Array.isArray(details.productImageSet) ? details.productImageSet : []), details.bigImage, variantImage]
    .filter((image): image is string => typeof image === 'string' && image.startsWith('https://'))
    .slice(0, 8)
}

function logisticsProperties(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  if (typeof value !== 'string' || !value.trim()) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  } catch {
    // CJ sometimes returns a plain logistics-property string.
  }
  return [value.trim()]
}

function pausedFields(row: CjCatalogueRow, errorCode: string, now: string, verifiedStock = 0) {
  return {
    ...(row.status === 'active' ? { status: 'paused' } : {}),
    is_public: false,
    stock_auto_restore_eligible: false,
    verified_stock: verifiedStock,
    inventory_checked_at: now,
    last_sync_error_code: errorCode,
    updated_at: now,
  }
}

function snapshotObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Syncs one already-saved product from real CJ facts; it never discovers/invents rows. */
export async function syncCjCatalogueEntry(
  row: CjCatalogueRow,
  client: SyncClient,
  persist: PersistCatalogueUpdate,
  now = new Date(),
  verifySellerIdentity: CjSellerIdentityVerifier = verifyCjSellerIdentity,
): Promise<CjCatalogueSyncResult> {
  if (row.status === 'archived') {
    return { catalogueId: row.id, outcome: 'skipped', errorCode: null, verifiedStock: row.verified_stock, retailPriceEurCents: row.retail_price_eur_cents }
  }
  const timestamp = now.toISOString()
  if (row.destination_country_code !== 'IE'
    || !/^[A-Z]{2}$/.test(row.source_country_code ?? '')
    || !/^[A-Za-z0-9-]{1,64}$/.test(row.cj_product_id)
    || !/^[A-Za-z0-9-]{1,64}$/.test(row.cj_variant_id)) {
    const reason = 'catalogue_configuration_invalid'
    await persist({ ...pausedFields(row, reason, timestamp, 0), status: row.status === 'active' ? 'paused' : row.status })
    return { catalogueId: row.id, outcome: 'paused', errorCode: reason, verifiedStock: 0, retailPriceEurCents: row.retail_price_eur_cents }
  }

  let sellerIdentity: VerifiedCjSellerIdentity | null = null
  try {
    sellerIdentity = await verifySellerIdentity()
  } catch {
    // Any lookup failure withdraws an active listing without refreshing stock
    // timestamps or pretending that a supplier inventory check succeeded.
  }
  if (!sellerIdentity) {
    const reason = CJ_SELLER_IDENTITY_GATE_REASON
    await persist({
      ...(row.status === 'active' ? { status: 'paused' } : {}),
      is_public: false,
      last_sync_error_code: reason,
      updated_at: timestamp,
    })
    return { catalogueId: row.id, outcome: 'paused', errorCode: reason, verifiedStock: row.verified_stock, retailPriceEurCents: row.retail_price_eur_cents }
  }

  let details: Awaited<ReturnType<SyncClient['getProductDetails']>>
  let inventory: Awaited<ReturnType<SyncClient['getProductInventory']>>
  try {
    ;[details, inventory] = await Promise.all([
      client.getProductDetails(row.cj_product_id),
      client.getProductInventory(row.cj_product_id),
    ])
  } catch {
    const published = row.status === 'active' && row.is_public === true
    await persist({
      ...(published ? { status: 'paused' } : {}),
      is_public: false,
      stock_auto_restore_eligible: false,
      last_sync_error_code: 'supplier_sync_unavailable',
      updated_at: timestamp,
    })
    return {
      catalogueId: row.id,
      outcome: published ? 'paused' : 'retryable_error',
      errorCode: 'supplier_sync_unavailable',
      // The failed request is unknown stock, not verified zero. Preserve the
      // last good quantity/timestamps for audit, but withdraw public visibility.
      verifiedStock: null,
      retailPriceEurCents: row.retail_price_eur_cents,
    }
  }

  const active = details.pid === row.cj_product_id && String(details.saleStatus ?? details.status) === '3'
  const variant = active && Array.isArray(details.variants)
    ? details.variants.find((candidate) => candidate?.vid === row.cj_variant_id)
    : undefined
  const stock = verifiedStockByVariant(inventory).find((item) => item.variantId === row.cj_variant_id)
  const warehouse = stock?.warehouses.find((item) => item.countryCode === row.source_country_code)
  const warehouseQuantity = verifiedWarehouseQuantity(inventory, row.cj_variant_id, row.source_country_code ?? '')
  const variantMatches = Boolean(variant?.variantSku) && variant?.variantSku === row.cj_variant_sku
  const available = active && variantMatches && Boolean(warehouse && warehouse.quantity > 0)
  const verifiedStock = available ? warehouse!.quantity : 0
  const productTitle = plainString(details.productNameEn, 240)
  const variantLabel = plainString(variant?.variantNameEn ?? variant?.variantKey ?? variant?.variantStandard ?? variant?.variantSku, 240)
  const images = active ? imagesFor(details, variant?.variantImage) : []
  const currentUnitCost = available ? usdToCents(variant?.variantSellPrice) : null

  if (!active || !variant?.variantSku || !productTitle || !available || currentUnitCost === null || currentUnitCost <= 0) {
    const reason = !active ? 'supplier_product_unavailable'
      : !productTitle ? 'supplier_product_data_incomplete'
        : !variantMatches ? 'supplier_variant_unavailable'
          : !available ? 'stock_or_variant_unavailable'
            : 'supplier_price_unavailable'
    await persist({
      ...(productTitle ? { title: productTitle } : {}),
      ...(variantLabel ? { variant_label: variantLabel } : {}),
      ...(images[0] ? { image_url: images[0] } : {}),
      ...pausedFields(row, reason, timestamp, 0),
    })
    return { catalogueId: row.id, outcome: 'paused', errorCode: reason, verifiedStock: 0, retailPriceEurCents: row.retail_price_eur_cents }
  }

  const weightGrams = Number(variant?.variantWeight)
  const wrapWeightGrams = Number(details.packingWeight)
  const volumeMm3 = Number(variant?.variantVolume)
  const properties = logisticsProperties(details.productProEnSet)
  if (!Number.isFinite(weightGrams) || weightGrams <= 0 || !Number.isFinite(wrapWeightGrams) || wrapWeightGrams <= 0
    || !Number.isFinite(volumeMm3) || volumeMm3 <= 0 || !properties.length) {
    const reason = 'supplier_shipping_specs_changed'
    await persist({
      supplier_unit_cost_usd_cents: currentUnitCost,
      ...(productTitle ? { title: productTitle } : {}),
      ...(variantLabel ? { variant_label: variantLabel } : {}),
      ...(images[0] ? { image_url: images[0] } : {}),
      ...pausedFields(row, reason, timestamp, verifiedStock),
    })
    return { catalogueId: row.id, outcome: 'paused', errorCode: reason, verifiedStock, retailPriceEurCents: row.retail_price_eur_cents }
  }

  let quotes
  try {
    quotes = await client.calculateFreight({
      startCountryCode: row.source_country_code ?? '',
      endCountryCode: 'IE',
      variantId: row.cj_variant_id,
      sku: variant!.variantSku!,
      quantity: 1,
      weightGrams,
      wrapWeightGrams,
      volumeMm3,
      productProperties: properties,
    })
  } catch {
    await persist({
      supplier_unit_cost_usd_cents: currentUnitCost,
      verified_stock: verifiedStock,
      inventory_checked_at: timestamp,
      ...(row.status === 'active' ? { status: 'paused' } : {}),
      is_public: false,
      last_sync_error_code: 'supplier_freight_sync_unavailable',
      updated_at: timestamp,
    })
    return { catalogueId: row.id, outcome: row.status === 'active' ? 'paused' : 'retryable_error', errorCode: 'supplier_freight_sync_unavailable', verifiedStock, retailPriceEurCents: row.retail_price_eur_cents }
  }

  const quote = quotes.find((item) => (item.option?.enName ?? item.channel?.enName) === row.logistics_name)
  const shippingCost = quote && !quote.errorEn ? selectedFreightTotalUsdCents(quote) : null
  if (shippingCost === null) {
    const reason = 'supplier_shipping_unavailable'
    await persist({
      supplier_unit_cost_usd_cents: currentUnitCost,
      verified_stock: verifiedStock,
      inventory_checked_at: timestamp,
      shipping_checked_at: timestamp,
      ...(row.status === 'active' ? { status: 'paused' } : {}),
      is_public: false,
      last_sync_error_code: reason,
      updated_at: timestamp,
    })
    return { catalogueId: row.id, outcome: 'paused', errorCode: reason, verifiedStock, retailPriceEurCents: row.retail_price_eur_cents }
  }

  const oldSnapshot = snapshotObject(row.supplier_snapshot)
  const supplierSnapshot = {
    ...oldSnapshot,
    productImages: images,
    productProperties: properties,
    variantWeightGrams: weightGrams,
    packedWeightGrams: wrapWeightGrams,
    variantVolumeMm3: volumeMm3,
    logisticsName: row.logistics_name,
    freightQuote: {
      checkedAt: timestamp,
      totalPostageFee: quote?.totalPostageFee ?? null,
      wrapPostage: quote?.wrapPostage ?? quote?.discountFee ?? null,
      taxesFee: quote?.taxesFee ?? null,
      clearanceOperationFee: quote?.clearanceOperationFee ?? null,
      tariff: quote?.tariff ?? null,
    },
    supplierFactsSyncedAt: timestamp,
  }

  const update: Record<string, unknown> = {
    title: productTitle,
    variant_label: variantLabel,
    image_url: images[0] ?? row.image_url,
    cj_variant_sku: variant!.variantSku,
    supplier_unit_cost_usd_cents: currentUnitCost,
    shipping_cost_usd_cents: shippingCost,
    verified_stock: verifiedStock,
    inventory_checked_at: timestamp,
    shipping_checked_at: timestamp,
    supplier_snapshot: supplierSnapshot,
    // Publication is always a separate human decision. Clear legacy restore
    // markers so a fresh positive-stock response cannot republish a paused row.
    stock_auto_restore_eligible: false,
    updated_at: timestamp,
  }

  const fx = typeof row.fx_usd_to_eur_rate === 'number' ? row.fx_usd_to_eur_rate : Number(row.fx_usd_to_eur_rate)
  const maximumPayment = Number(row.max_supplier_payment_usd_cents)
  const projectedSupplierPayment = currentUnitCost + shippingCost
  const fxReady = Number.isFinite(fx) && fx > 0
  const capReady = Number.isSafeInteger(maximumPayment) && maximumPayment > 0
  let landedCost: number | null = null
  let retailPrice = row.retail_price_eur_cents
  let errorCode: string | null = null

  if (fxReady && capReady && Number.isSafeInteger(projectedSupplierPayment) && projectedSupplierPayment <= maximumPayment) {
    const calculatedLanded = Math.ceil(projectedSupplierPayment * fx)
    const minimumPrice = minimumRetailPriceEurCents(calculatedLanded)
    if (Number.isSafeInteger(calculatedLanded) && minimumPrice !== null) {
      landedCost = calculatedLanded
      if (row.pricing_approved) {
        update.landed_cost_eur_cents = landedCost
        const approvedRetail = Number.isSafeInteger(row.retail_price_eur_cents) && row.retail_price_eur_cents! > 0
          ? row.retail_price_eur_cents
          : null
        retailPrice = approvedRetail
        if (approvedRetail === null) errorCode = 'pricing_review_required'
        else if (!meetsCjMinimumMargin(landedCost, approvedRetail)) errorCode = 'minimum_margin_invalid'
      } else {
        errorCode = 'pricing_review_required'
      }
    } else {
      errorCode = 'landed_cost_unavailable'
    }
  } else {
    errorCode = !fxReady ? 'fx_rate_missing'
      : !capReady ? 'supplier_payment_cap_missing'
        : 'supplier_payment_exceeds_cap'
  }

  const saleDetailsReady = hasCjPublicSaleDisclosures(row, sellerIdentity, now.getTime())
    && hasCjVerifiedProductEvidence(row, now.getTime())
  const publicationInvalid = !row.tax_policy_approved
    || !row.pricing_approved || !saleDetailsReady || errorCode !== null || landedCost === null || retailPrice === null
    || !meetsCjMinimumMargin(landedCost ?? 0, retailPrice ?? 0)
  const marginOrSpendInvalid = ['fx_rate_missing', 'supplier_payment_cap_missing', 'supplier_payment_exceeds_cap', 'landed_cost_unavailable', 'minimum_margin_invalid'].includes(errorCode ?? '')
  if ((row.is_public && publicationInvalid) || (row.status === 'active' && marginOrSpendInvalid)) {
    const reason = errorCode ?? 'publication_gate_invalid'
    Object.assign(update, { ...pausedFields(row, reason, timestamp, verifiedStock), status: 'paused', is_public: false })
    await persist(update)
    return { catalogueId: row.id, outcome: 'paused', errorCode: reason, verifiedStock, retailPriceEurCents: retailPrice }
  }

  update.last_sync_error_code = errorCode
  await persist(update)
  return {
    catalogueId: row.id,
    outcome: 'synced',
    errorCode,
    verifiedStock,
    retailPriceEurCents: retailPrice,
  }
}
