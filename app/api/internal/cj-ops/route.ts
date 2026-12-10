import { createHash, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { CjApiError, CjDropshippingClient, verifiedStockByVariant } from '@/lib/fulfillment/cj-client'
import { importCjProductAsDraft } from '@/lib/fulfillment/cj-catalogue'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const noStore = { headers: { 'Cache-Control': 'no-store, private' } }

function authorized(request: NextRequest): boolean {
  const expected = process.env.CJ_AUTOMATION_TOKEN
  const header = request.headers.get('authorization') ?? ''
  if (!expected || !header.startsWith('Bearer ')) return false
  const actual = header.slice(7)
  if (!actual || actual.length > 512) return false
  const left = createHash('sha256').update(actual).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.trim()
  return cleaned.length > 0 && cleaned.length <= max ? cleaned : null
}

function productProperties(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  if (typeof value !== 'string' || !value.trim()) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  } catch {
    // CJ can return a plain text logistics-property value.
  }
  return [value.trim()]
}

function safeFreight(quote: Record<string, unknown>) {
  const cents = (value: unknown): number | null => {
    if (value === null || value === undefined || value === '') return null
    const amount = Number(value)
    return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) : null
  }
  const postage = cents(quote.wrapPostage ?? quote.discountFee)
  const taxes = cents(quote.taxesFee) ?? 0
  const clearance = cents(quote.clearanceOperationFee) ?? 0
  const tariff = cents(quote.tariff) ?? 0
  return {
    logisticsName: (quote.option as Record<string, unknown> | null)?.enName
      ?? (quote.channel as Record<string, unknown> | null)?.enName ?? null,
    arrivalTime: typeof quote.arrivalTime === 'string' ? quote.arrivalTime : null,
    totalPostageUsdCents: cents(quote.totalPostageFee) ?? (postage === null ? null : postage + taxes + clearance + tariff),
    postageUsdCents: postage,
    taxesUsdCents: taxes,
    clearanceOperationUsdCents: clearance,
    tariffUsdCents: tariff,
    error: typeof quote.errorEn === 'string' ? quote.errorEn.slice(0, 160) : null,
  }
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, ...noStore })
  const contentLength = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > 16_384) return NextResponse.json({ error: 'Request too large' }, { status: 413, ...noStore })
  const body: unknown = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return NextResponse.json({ error: 'Invalid request' }, { status: 400, ...noStore })
  const input = body as Record<string, unknown>
  const action = input.action
  const client = new CjDropshippingClient()
  if (!process.env.CJ_API_KEY) return NextResponse.json({ error: 'CJ supplier API is not configured' }, { status: 503, ...noStore })

  try {
    if (action === 'search') {
      const query = boundedText(input.query, 100)
      const page = Number(input.page ?? 1)
      if (!query || query.length < 2 || !Number.isInteger(page) || page < 1 || page > 1000) {
        return NextResponse.json({ error: 'Invalid CJ search request' }, { status: 400, ...noStore })
      }
      const result = await client.searchProducts(query, page, 10)
      const products = result.products
        .filter((product) => String(product.saleStatus) === '3'
          && Number(product.verifiedWarehouse) === 1
          && Number(product.totalVerifiedInventory ?? 0) > 0)
        .map((product) => ({
          id: typeof product.id === 'string' ? product.id : null,
          title: typeof product.nameEn === 'string' ? product.nameEn : null,
          sku: typeof product.sku === 'string' ? product.sku : null,
          imageUrl: typeof product.bigImage === 'string' && product.bigImage.startsWith('https://') ? product.bigImage : null,
          category: typeof product.threeCategoryName === 'string' ? product.threeCategoryName : null,
          supplierPriceUsd: product.nowPrice ?? product.sellPrice ?? null,
          verifiedInventoryReported: Number(product.totalVerifiedInventory ?? 0) || 0,
        }))
      return NextResponse.json({ page: result.pageNumber, totalPages: result.totalPages, products }, noStore)
    }

    const productId = boundedText(input.productId, 64)
    if (!productId) return NextResponse.json({ error: 'Invalid CJ product ID' }, { status: 400, ...noStore })

    if (action === 'inspect' || action === 'quote') {
      const [details, inventory] = await Promise.all([
        client.getProductDetails(productId),
        client.getProductInventory(productId),
      ])
      if (details.pid !== productId || String(details.saleStatus ?? details.status) !== '3') {
        return NextResponse.json({ error: 'CJ product is no longer on sale' }, { status: 409, ...noStore })
      }
      const stockByVariant = new Map(verifiedStockByVariant(inventory).map((stock) => [stock.variantId, stock]))
      const variants = (Array.isArray(details.variants) ? details.variants : []).filter((variant) => typeof variant.vid === 'string').map((variant) => {
        const stock = stockByVariant.get(variant.vid!)
        return {
          id: variant.vid,
          name: variant.variantNameEn || variant.variantKey || variant.variantStandard || variant.variantSku || 'CJ variant',
          sku: variant.variantSku ?? null,
          imageUrl: typeof variant.variantImage === 'string' && variant.variantImage.startsWith('https://') ? variant.variantImage : null,
          priceUsd: variant.variantSellPrice ?? null,
          weightGrams: variant.variantWeight ?? null,
          volumeMm3: variant.variantVolume ?? null,
          warehouses: stock?.warehouses ?? [],
          totalVerifiedQuantity: stock?.totalVerifiedQuantity ?? 0,
        }
      })
      const base = {
        product: {
          id: details.pid,
          title: details.productNameEn ?? null,
          sku: details.productSku ?? null,
          imageUrl: typeof details.bigImage === 'string' && details.bigImage.startsWith('https://') ? details.bigImage : null,
          images: (details.productImageSet ?? []).filter((image) => image.startsWith('https://')).slice(0, 8),
          variants,
          productProperties: productProperties(details.productProEnSet),
        },
      }
      if (action === 'inspect') return NextResponse.json(base, noStore)

      const variantId = boundedText(input.variantId, 64)
      const originCountryCode = boundedText(input.originCountryCode, 2)?.toUpperCase()
      const logisticsName = boundedText(input.logisticsName, 50)
      const quantity = Number(input.quantity ?? 1)
      const variant = variants.find((item) => item.id === variantId)
      const stock = variant?.warehouses.find((item) => item.countryCode === originCountryCode)
      if (!variant || !variant.sku || !stock || stock.quantity < quantity || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
        return NextResponse.json({ error: 'Variant does not have enough current verified stock at that origin' }, { status: 409, ...noStore })
      }
      const exactVariant = details.variants?.find((item) => item.vid === variantId)
      const weightGrams = Number(exactVariant?.variantWeight)
      const wrapWeightGrams = Number(details.packingWeight)
      const volumeMm3 = Number(exactVariant?.variantVolume)
      const properties = productProperties(details.productProEnSet)
      if (!Number.isFinite(weightGrams) || weightGrams <= 0 || !Number.isFinite(wrapWeightGrams) || wrapWeightGrams <= 0
        || !Number.isFinite(volumeMm3) || volumeMm3 <= 0 || !properties.length) {
        return NextResponse.json({ error: 'CJ freight specifications are incomplete; no values were guessed' }, { status: 422, ...noStore })
      }
      const quotes = await client.calculateFreight({
        startCountryCode: originCountryCode!,
        endCountryCode: 'IE',
        ...(typeof input.zip === 'string' && input.zip.trim() ? { zip: input.zip.trim().slice(0, 20) } : {}),
        variantId: variantId!,
        sku: variant.sku,
        quantity,
        weightGrams,
        wrapWeightGrams,
        volumeMm3,
        productProperties: properties,
      })
      return NextResponse.json({ destinationCountryCode: 'IE', selectedLogisticsName: logisticsName, quotes: quotes.map((quote) => safeFreight(quote as unknown as Record<string, unknown>)) }, noStore)
    }

    if (action === 'import_draft') {
      const variantId = boundedText(input.variantId, 64)
      const originCountryCode = boundedText(input.originCountryCode, 2)
      const logisticsName = boundedText(input.logisticsName, 50)
      if (!variantId || !originCountryCode || !logisticsName) {
        return NextResponse.json({ error: 'Provide product, variant, origin, and freight option' }, { status: 400, ...noStore })
      }
      const draft = await importCjProductAsDraft(createAdminClient(), client, {
        productId,
        variantId,
        originCountryCode,
        logisticsName,
        ...(typeof input.zip === 'string' ? { zip: input.zip } : {}),
      })
      return NextResponse.json({ draft, note: 'Private draft only; no sale or supplier order was created.' }, noStore)
    }

    return NextResponse.json({ error: 'Unsupported CJ operation' }, { status: 400, ...noStore })
  } catch (error) {
    const requestId = error instanceof CjApiError ? error.requestId : null
    return NextResponse.json({ error: 'CJ operation failed', ...(requestId ? { requestId } : {}) }, { status: 502, ...noStore })
  }
}
