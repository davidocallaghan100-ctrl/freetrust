/** Server-only CJ Dropshipping client for catalogue discovery and gated order fulfilment. */
import 'server-only'

const CJ_API_BASE = 'https://developers.cjdropshipping.com/api2.0/v1'
const REQUEST_TIMEOUT_MS = 15_000
const TOKEN_REFRESH_BUFFER_MS = 60_000
const MIN_CJ_CALL_INTERVAL_MS = 1_100

type CjEnvelope<T> = {
  code?: number
  result?: boolean
  success?: boolean
  message?: string
  data?: T
  requestId?: string
}

type CachedToken = {
  accessToken: string
  accessTokenExpiresAt: number
  refreshToken: string | null
  refreshTokenExpiresAt: number
}

let nextCallAt = 0
let requestQueue: Promise<void> = Promise.resolve()
const tokenCache = new Map<string, CachedToken>()
const tokenRequests = new Map<string, Promise<string>>()

const delay = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

async function acquireCallSlot(sleep: (milliseconds: number) => Promise<void>, now: () => number) {
  const scheduled = requestQueue.then(async () => {
    const wait = Math.max(0, nextCallAt - now())
    if (wait > 0) await sleep(wait)
    nextCallAt = now() + MIN_CJ_CALL_INTERVAL_MS
  })
  requestQueue = scheduled.catch(() => undefined)
  await scheduled
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isSuccessful<T>(value: unknown): value is CjEnvelope<T> {
  if (!isObject(value)) return false
  const envelope = value as CjEnvelope<T>
  return envelope.code === 200 && envelope.result !== false && envelope.success !== false
}

function integer(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function assertCjId(value: string, label: string) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(value)) throw new Error(`${label} is invalid`)
}

export class CjApiError extends Error {
  readonly code: number | null
  readonly requestId: string | null

  constructor(message: string, code: number | null = null, requestId: string | null = null) {
    super(message)
    this.name = 'CjApiError'
    this.code = code
    this.requestId = requestId
  }
}

export type CjProductSummary = {
  id?: string | number
  pid?: string | number
  productId?: string | number
  nameEn?: string
  sku?: string
  bigImage?: string
  threeCategoryName?: string
  sellPrice?: string | number
  nowPrice?: string | number
  saleStatus?: string | number
  productType?: string
  totalVerifiedInventory?: number | string
  verifiedWarehouse?: number | string
}

/** Normalize a supplier product identifier without accepting rounded/unsafe numeric IDs. */
export function normalizeCjProductId(value: unknown): string | null {
  let id: string
  if (typeof value === 'string') {
    id = value.trim()
  } else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    id = String(value)
  } else {
    return null
  }
  return /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : null
}

type ProductSearchPage = {
  pageNumber?: number
  totalPages?: number
  content?: Array<{ productList?: CjProductSummary[] }>
}

export type CjProductVariant = {
  vid?: string
  variantNameEn?: string | null
  variantSku?: string | null
  variantImage?: string | null
  variantKey?: string | null
  variantStandard?: string | null
  variantWeight?: number | string | null
  variantVolume?: number | string | null
  variantSellPrice?: number | string | null
  variantLength?: number | string | null
  variantWidth?: number | string | null
  variantHeight?: number | string | null
}

export type CjProductDetails = {
  pid?: string
  productNameEn?: string
  productSku?: string
  bigImage?: string
  productImageSet?: string[]
  sellPrice?: number | string
  productWeight?: number | string
  packingWeight?: number | string
  productProEnSet?: string[] | string
  status?: string | number
  saleStatus?: string | number
  variants?: CjProductVariant[]
}

export type CjProductInventory = {
  variantInventories?: Array<{
    vid?: string
    inventory?: Array<{
      countryCode?: string
      verifiedWarehouse?: string | number
      cjInventory?: string | number
      totalInventory?: string | number
      factoryInventory?: string | number
    }>
  }>
}

export type VerifiedVariantStock = {
  variantId: string
  warehouses: Array<{ countryCode: string | null; quantity: number }>
  totalVerifiedQuantity: number
}

export type CjFreightInput = {
  startCountryCode: string
  endCountryCode: string
  zip?: string
  variantId: string
  sku: string
  quantity: number
  /** Per-unit variantWeight in grams from CJ product details. */
  weightGrams: number
  /** Per-unit packingWeight in grams from CJ product details. */
  wrapWeightGrams: number
  /** Per-unit variantVolume in mm³ from CJ product details. */
  volumeMm3: number
  productProperties: string[]
}

export type CjFreightQuote = {
  arrivalTime?: string | null
  discountFee?: number | string | null
  wrapPostage?: number | string | null
  taxesFee?: number | string | null
  clearanceOperationFee?: number | string | null
  tariff?: number | string | null
  totalPostageFee?: number | string | null
  option?: { enName?: string; id?: string } | null
  channel?: { enName?: string; id?: string } | null
  errorEn?: string | null
}

export type CjCreateOrderInput = {
  orderNumber: string
  shippingZip?: string
  shippingProvince?: string
  shippingCity: string
  shippingCounty?: string
  shippingPhone: string
  shippingCustomerName: string
  shippingAddress: string
  shippingAddress2?: string
  email?: string
  fromCountryCode: string
  logisticName: string
  variantId: string
  quantity: number
}

export type CjCreatedOrder = {
  orderId?: string
  orderNumber?: string
  shipmentOrderId?: string
  orderStatus?: string
  actualPayment?: number | string
}

export type CjOrderDetail = {
  orderId?: string
  orderNum?: string
  orderNumber?: string
  isSandbox?: boolean | number | string
  cjOrderId?: string | null
  cjOrderCode?: string | null
  orderStatus?: string
  subStatus?: string | null
  shipmentOrderId?: string | null
  trackNumber?: string | null
  trackingProvider?: string | null
  trackingUrl?: string | null
}

type ClientOptions = {
  apiKey?: string
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (milliseconds: number) => Promise<void>
}

/** Factory inventory and unverified warehouse quantities are excluded. */
export function verifiedStockByVariant(data: CjProductInventory): VerifiedVariantStock[] {
  const variants = Array.isArray(data?.variantInventories) ? data.variantInventories : []
  return variants.flatMap((variant) => {
    if (typeof variant?.vid !== 'string' || !variant.vid) return []
    const warehouses = (Array.isArray(variant.inventory) ? variant.inventory : [])
      .filter((warehouse) => Number(warehouse?.verifiedWarehouse) === 1)
      .map((warehouse) => ({
        countryCode: typeof warehouse.countryCode === 'string' ? warehouse.countryCode : null,
        quantity: integer(warehouse.cjInventory),
      }))
      .filter((warehouse) => warehouse.quantity > 0)
    if (!warehouses.length) return []
    return [{
      variantId: variant.vid,
      warehouses,
      totalVerifiedQuantity: warehouses.reduce((sum, warehouse) => sum + warehouse.quantity, 0),
    }]
  })
}

/** Returns CJ-managed verified warehouse quantity, including an explicit zero; missing data stays unknown. */
export function verifiedWarehouseQuantity(
  data: CjProductInventory,
  variantId: string,
  countryCode: string,
): number | null {
  const variant = (Array.isArray(data?.variantInventories) ? data.variantInventories : [])
    .find((candidate) => candidate?.vid === variantId)
  const warehouse = (Array.isArray(variant?.inventory) ? variant.inventory : [])
    .find((candidate) => Number(candidate?.verifiedWarehouse) === 1
      && typeof candidate.countryCode === 'string'
      && candidate.countryCode.toUpperCase() === countryCode.toUpperCase())
  if (!warehouse) return null
  const quantity = typeof warehouse.cjInventory === 'number' ? warehouse.cjInventory : Number(warehouse.cjInventory)
  return Number.isSafeInteger(quantity) && quantity >= 0 ? quantity : null
}

export class CjDropshippingClient {
  private readonly apiKey: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly sleep: (milliseconds: number) => Promise<void>

  constructor(options: ClientOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.CJ_API_KEY ?? ''
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? delay
  }

  private async parseTokenResponse(response: Response, fallback?: CachedToken): Promise<string> {
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new CjApiError('CJ authentication returned an invalid response')
    }
    if (!response.ok || !isSuccessful<{ accessToken?: unknown; accessTokenExpiryDate?: unknown; refreshToken?: unknown; refreshTokenExpiryDate?: unknown }>(payload)) {
      const envelope = isObject(payload) ? payload as CjEnvelope<unknown> : null
      throw new CjApiError('CJ authentication was rejected', typeof envelope?.code === 'number' ? envelope.code : null, typeof envelope?.requestId === 'string' ? envelope.requestId : null)
    }
    const data = payload.data
    const accessToken = typeof data?.accessToken === 'string' ? data.accessToken : ''
    const accessExpiry = typeof data?.accessTokenExpiryDate === 'string' ? Date.parse(data.accessTokenExpiryDate) : Number.NaN
    const refreshToken = typeof data?.refreshToken === 'string' ? data.refreshToken : fallback?.refreshToken ?? null
    const refreshExpiry = typeof data?.refreshTokenExpiryDate === 'string' ? Date.parse(data.refreshTokenExpiryDate) : fallback?.refreshTokenExpiresAt ?? 0
    if (!accessToken || !Number.isFinite(accessExpiry) || accessExpiry <= this.now()) {
      throw new CjApiError('CJ authentication response did not include a valid access token')
    }
    tokenCache.set(this.apiKey, {
      accessToken,
      accessTokenExpiresAt: accessExpiry,
      refreshToken,
      refreshTokenExpiresAt: Number.isFinite(refreshExpiry) ? refreshExpiry : 0,
    })
    return accessToken
  }

  private async fetchToken(cached?: CachedToken): Promise<string> {
    const refreshing = Boolean(cached?.refreshToken && cached.refreshTokenExpiresAt > this.now() + TOKEN_REFRESH_BUFFER_MS)
    const url = `${CJ_API_BASE}/authentication/${refreshing ? 'refreshAccessToken' : 'getAccessToken'}`
    const body = refreshing ? { refreshToken: cached!.refreshToken } : { apiKey: this.apiKey }
    let response: Response
    try {
      await acquireCallSlot(this.sleep, this.now)
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch {
      throw new CjApiError('CJ authentication request failed')
    }
    return this.parseTokenResponse(response, cached)
  }

  private async getAccessToken(): Promise<string> {
    if (!this.apiKey) throw new CjApiError('CJ_API_KEY is not configured')
    const cached = tokenCache.get(this.apiKey)
    if (cached?.accessToken && cached.accessTokenExpiresAt > this.now() + TOKEN_REFRESH_BUFFER_MS) return cached.accessToken
    const pending = tokenRequests.get(this.apiKey)
    if (pending) return pending
    const request = this.fetchToken(cached)
    tokenRequests.set(this.apiKey, request)
    try {
      return await request
    } finally {
      if (tokenRequests.get(this.apiKey) === request) tokenRequests.delete(this.apiKey)
    }
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.getAccessToken()
    let response: Response
    try {
      await acquireCallSlot(this.sleep, this.now)
      response = await this.fetchImpl(`${CJ_API_BASE}${path}`, {
        ...init,
        headers: {
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...init.headers,
          'CJ-Access-Token': token,
        },
        cache: 'no-store',
        signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch {
      throw new CjApiError('CJ API request failed')
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new CjApiError('CJ API returned an invalid response')
    }
    if (!response.ok || !isSuccessful<T>(payload)) {
      const envelope = isObject(payload) ? payload as CjEnvelope<unknown> : null
      throw new CjApiError('CJ API request was rejected', typeof envelope?.code === 'number' ? envelope.code : null, typeof envelope?.requestId === 'string' ? envelope.requestId : null)
    }
    return payload.data as T
  }

  async searchProducts(query: string, page = 1, size = 10) {
    const keyword = query.trim()
    if (keyword.length < 2 || keyword.length > 100) throw new Error('Search query must be between 2 and 100 characters')
    if (!Number.isInteger(page) || page < 1 || page > 1000) throw new Error('Page must be between 1 and 1000')
    if (!Number.isInteger(size) || size < 1 || size > 20) throw new Error('Page size must be between 1 and 20')
    const params = new URLSearchParams({ keyWord: keyword, page: String(page), size: String(size), productType: '4', verifiedWarehouse: '1', startWarehouseInventory: '1' })
    const data = await this.request<ProductSearchPage>(`/product/listV2?${params.toString()}`)
    const groups = Array.isArray(data.content) ? data.content : []
    return {
      pageNumber: typeof data.pageNumber === 'number' ? data.pageNumber : page,
      totalPages: typeof data.totalPages === 'number' ? data.totalPages : 0,
      products: groups.flatMap((group) => Array.isArray(group?.productList) ? group.productList : []),
    }
  }

  async getProductDetails(productId: string): Promise<CjProductDetails> {
    assertCjId(productId, 'Product ID')
    const params = new URLSearchParams({ pid: productId })
    return this.request<CjProductDetails>(`/product/query?${params.toString()}`)
  }

  async getProductInventory(productId: string): Promise<CjProductInventory> {
    assertCjId(productId, 'Product ID')
    const params = new URLSearchParams({ pid: productId })
    return this.request<CjProductInventory>(`/product/stock/getInventoryByPid?${params.toString()}`)
  }

  async calculateFreight(input: CjFreightInput): Promise<CjFreightQuote[]> {
    const start = input.startCountryCode.toUpperCase()
    const end = input.endCountryCode.toUpperCase()
    if (!/^[A-Z]{2}$/.test(start) || !/^[A-Z]{2}$/.test(end)) throw new Error('Country codes must be two-letter ISO codes')
    assertCjId(input.variantId, 'Variant ID')
    const sku = input.sku.trim()
    if (!sku || sku.length > 100) throw new Error('A valid CJ variant SKU is required')
    if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 50) throw new Error('Variant quantity must be between 1 and 50')
    if (!Number.isFinite(input.weightGrams) || input.weightGrams <= 0) throw new Error('CJ variant weight must be positive')
    if (!Number.isFinite(input.wrapWeightGrams) || input.wrapWeightGrams <= 0) throw new Error('CJ packed weight must be positive')
    if (!Number.isFinite(input.volumeMm3) || input.volumeMm3 <= 0) throw new Error('CJ variant volume must be positive')
    const properties = Array.isArray(input.productProperties) ? input.productProperties.map((property) => property.trim()).filter(Boolean) : []
    if (!properties.length || properties.some((property) => property.length > 100)) throw new Error('CJ product logistics properties are required')
    const volumeCm3PerUnit = input.volumeMm3 / 1000

    const data = await this.request<unknown>('/logistic/freightCalculateTip', {
      method: 'POST',
      body: JSON.stringify({
        reqDTOS: [{
          srcAreaCode: start,
          destAreaCode: end,
          ...(input.zip ? { zip: input.zip.trim().slice(0, 20) } : {}),
          weight: Math.ceil(input.weightGrams * input.quantity),
          wrapWeight: Math.ceil(input.wrapWeightGrams * input.quantity),
          volume: volumeCm3PerUnit * input.quantity,
          productProp: properties,
          productTypes: ['4'],
          skuList: [sku],
          freightTrialSkuList: [{ vid: input.variantId, sku, skuQuantity: input.quantity, skuWeight: input.weightGrams, skuVolume: volumeCm3PerUnit, productTypeList: ['4'], productPropList: properties }],
        }],
      }),
    })
    return Array.isArray(data) ? data.filter(isObject) as CjFreightQuote[] : []
  }

  /** Create one normal CJ-variant dropshipping order without initiating payment. */
  async createOrderV3(input: CjCreateOrderInput): Promise<CjCreatedOrder> {
    return this.createOrderV3WithSandboxMode(input, false)
  }

  /**
   * Create a CJ sandbox order for an explicitly enabled smoke test.
   * CJ documents that sandbox orders use simulated payment and generate no
   * real logistics/fulfilment; keep this separate from the live order path.
   */
  async createSandboxOrderV3(input: CjCreateOrderInput): Promise<CjCreatedOrder> {
    if (process.env.CJ_SANDBOX_TEST_ENABLED !== 'true') {
      throw new CjApiError('CJ sandbox order creation is not enabled')
    }
    return this.createOrderV3WithSandboxMode(input, true)
  }

  private async createOrderV3WithSandboxMode(
    input: CjCreateOrderInput,
    sandbox: boolean,
  ): Promise<CjCreatedOrder> {
    assertCjId(input.orderNumber, 'FreeTrust order number')
    if (input.orderNumber.length > 50) throw new Error('FreeTrust order number is too long')
    assertCjId(input.variantId, 'Variant ID')
    if (input.fromCountryCode !== input.fromCountryCode.toUpperCase() || !/^[A-Z]{2}$/.test(input.fromCountryCode)) {
      throw new Error('CJ shipping origin country is invalid')
    }
    if (!input.logisticName.trim() || input.logisticName.length > 50) throw new Error('CJ logistics service is invalid')
    if (!Number.isInteger(input.quantity) || input.quantity !== 1) throw new Error('CJ supplier order quantity must be one')

    const requiredFields = [input.shippingCustomerName, input.shippingAddress, input.shippingCity, input.shippingPhone]
    if (requiredFields.some((value) => !value.trim())) throw new Error('CJ shipping recipient is incomplete')
    const data = await this.request<CjCreatedOrder>('/shopping/order/createOrderV3', {
      method: 'POST',
      body: JSON.stringify({
        orderNumber: input.orderNumber,
        shippingZip: input.shippingZip ?? '',
        shippingCountry: 'Ireland',
        shippingCountryCode: 'IE',
        shippingProvince: input.shippingProvince ?? '',
        shippingCity: input.shippingCity,
        shippingCounty: input.shippingCounty ?? '',
        shippingPhone: input.shippingPhone,
        shippingCustomerName: input.shippingCustomerName,
        shippingAddress: input.shippingAddress,
        shippingAddress2: input.shippingAddress2 ?? '',
        email: input.email ?? '',
        logisticName: input.logisticName,
        fromCountryCode: input.fromCountryCode,
        // CJ documents iossType 1 as No IOSS; the recipient pays import VAT and related fees.
        // This is deliberately fixed and cannot be changed by a product or environment setting.
        iossType: 1,
        orderFlow: 1,
        shopLogisticsType: 2,
        isSandbox: sandbox ? 1 : 0,
        products: [{ vid: input.variantId, quantity: 1, storeLineItemId: `${input.orderNumber}-1` }],
      }),
    })
    if (!data || typeof data.orderId !== 'string' || !data.orderId.trim()) {
      throw new CjApiError('CJ order creation returned no order ID')
    }
    return data
  }

  /** CJ Add Cart is a state transition; callers persist the started step before invoking it. */
  async addOrderToCart(orderId: string): Promise<{ successCount?: number; addSuccessOrders?: string[] }> {
    assertCjId(orderId, 'CJ order ID')
    const data = await this.request<{ successCount?: number; addSuccessOrders?: string[] }>('/shopping/order/addCart', {
      method: 'POST',
      body: JSON.stringify({ cjOrderIdList: [orderId] }),
    })
    if (data?.successCount !== 1 || !data.addSuccessOrders?.includes(orderId)) {
      throw new CjApiError('CJ did not confirm that the order was added to its cart')
    }
    return data
  }

  /** Confirm the cart and require CJ's parent shipment ID before proceeding. */
  async confirmOrderCart(orderId: string): Promise<{ shipmentsId: string; submitSuccess: true }> {
    assertCjId(orderId, 'CJ order ID')
    const data = await this.request<{ shipmentsId?: string | null; submitSuccess?: boolean; result?: number }>(
      '/shopping/order/addCartConfirm',
      { method: 'POST', body: JSON.stringify({ cjOrderIdList: [orderId] }) },
    )
    if (data?.result !== 0 || data.submitSuccess !== true || typeof data.shipmentsId !== 'string' || !data.shipmentsId.trim()) {
      throw new CjApiError('CJ did not confirm the order cart')
    }
    return { shipmentsId: data.shipmentsId, submitSuccess: true }
  }

  /** Generate the CJ parent order and payment ID; no payment is made here. */
  async saveGenerateParentOrder(shipmentOrderId: string): Promise<{
    payId: string
    parentOrderId?: string
    payableAmountUsdCents: number | null
  }> {
    assertCjId(shipmentOrderId, 'CJ shipment order ID')
    const data = await this.request<{
      payId?: string
      parentOrderId?: string | null
      orderMoney?: number | string
      paymentInformation?: { payableAmount?: number | string | null; actualPayment?: number | string | null }
    }>('/shopping/order/saveGenerateParentOrder', {
      method: 'POST',
      body: JSON.stringify({ shipmentOrderId }),
    })
    if (typeof data?.payId !== 'string' || !data.payId.trim()) {
      throw new CjApiError('CJ parent order returned no payment ID')
    }
    const amount = data.paymentInformation?.payableAmount ?? data.paymentInformation?.actualPayment
    const parsedAmount = amount === null || amount === undefined ? Number.NaN : Number(amount)
    const payableAmountUsdCents = Number.isFinite(parsedAmount) && parsedAmount >= 0
      ? Math.round(parsedAmount * 100)
      : null
    return {
      payId: data.payId,
      ...(typeof data.parentOrderId === 'string' && data.parentOrderId.trim() ? { parentOrderId: data.parentOrderId } : {}),
      payableAmountUsdCents,
    }
  }

  /** The only method that deducts CJ account balance; caller must enforce caps and gates. */
  async payBalanceV2(shipmentOrderId: string, payId: string): Promise<void> {
    assertCjId(shipmentOrderId, 'CJ shipment order ID')
    assertCjId(payId, 'CJ payment ID')
    await this.request<unknown>('/shopping/pay/payBalanceV2', {
      method: 'POST',
      body: JSON.stringify({ shipmentOrderId, payId }),
    })
  }

  /** Read one CJ order; the official endpoint accepts the original custom order number. */
  async getOrderDetail(orderIdOrNumber: string): Promise<CjOrderDetail> {
    assertCjId(orderIdOrNumber, 'CJ order reference')
    const params = new URLSearchParams({ orderId: orderIdOrNumber })
    const data = await this.request<CjOrderDetail>(`/shopping/order/getOrderDetail?${params.toString()}`)
    if (!data || typeof data !== 'object') throw new CjApiError('CJ order lookup returned no order')
    return data
  }
}
