import 'server-only'

export const CJ_CRO_DATASTORE_SEARCH_URL = 'https://opendata.cro.ie/api/3/action/datastore_search'
export const CJ_CRO_RESOURCE_ID = '3fef41bc-b8f4-4b10-8434-ce51c29b1bba'
export const CJ_CRO_COMPANY_NUMBER = '772361'
export const CJ_CRO_OFFICIAL_COMPANY_NAME = 'AIRPAL TECHNOLOGY LIMITED'
export const CJ_CRO_REQUEST_TIMEOUT_MS = 5_000

export type VerifiedCjSellerIdentity = {
  legalName: 'Airpal Technology Limited'
  companyNumber: '772361'
  tradingName: 'FreeTrust'
  displayName: 'Airpal Technology Limited trading as FreeTrust'
  registeredAddress: string
  source: 'cro_open_data'
}

type CjCroRecord = Record<string, unknown>

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/\s+/g, ' ')
  return text.length > 0 && text.length <= max ? text : null
}

function upperFirstCodePoint(value: string): string {
  const codePoints = Array.from(value)
  const first = codePoints[0]
  return first ? `${first.toLocaleUpperCase('en-IE')}${codePoints.slice(1).join('')}` : ''
}

function titleCaseAddressPart(value: string): string {
  return value.toLocaleLowerCase('en-IE')
    .split(/([\s-]+)/)
    .map((part, index) => index % 2 === 0 ? upperFirstCodePoint(part) : part)
    .join('')
}

function normalizeAddressLine(value: string): string {
  return value.trim().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ')
}

function completeRegisteredAddress(croRecord: CjCroRecord): string | null {
  const addressLines: string[] = []
  for (const key of ['company_address_1', 'company_address_2', 'company_address_3', 'company_address_4']) {
    if (!(key in croRecord)) return null
    const value = croRecord[key]
    if (value === null) continue
    const line = boundedText(value, 240)
    if (!line) return null
    addressLines.push(normalizeAddressLine(line))
  }

  const eircode = boundedText(croRecord.eircode, 16)
  const compactEircode = eircode?.replace(/\s+/g, '').toUpperCase() ?? ''
  if (!addressLines.length
    || !addressLines[0]
    || addressLines.length < 2
    || !addressLines.at(-1)
    || !/^[A-Z0-9]{3}[A-Z0-9]{4}$/.test(compactEircode)) {
    return null
  }

  const formattedLines = addressLines
    .flatMap((line) => line.split(',').map((part) => part.trim()).filter(Boolean))
    .map(titleCaseAddressPart)
  if (formattedLines.length < 2) return null

  return [...formattedLines, `${compactEircode.slice(0, 3)} ${compactEircode.slice(3)}`, 'Ireland'].join(', ')
}

function companyNumberMatches(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value) && String(value) === CJ_CRO_COMPANY_NUMBER
  return typeof value === 'string' && value.trim() === CJ_CRO_COMPANY_NUMBER
}

function verifiedIdentityFromResponse(value: unknown): VerifiedCjSellerIdentity | null {
  const body = record(value)
  const result = record(body?.result)
  const rows = result?.records
  if (body?.success !== true
    || result?.total !== 1
    || result?.total_was_estimated !== false
    || !Array.isArray(rows)
    || rows.length !== 1) {
    return null
  }

  const croRecord = record(rows[0])
  if (!croRecord
    || !companyNumberMatches(croRecord.company_num)
    || boundedText(croRecord.company_name, 200)?.replace(/\s+/g, ' ').toUpperCase() !== CJ_CRO_OFFICIAL_COMPANY_NAME
    || boundedText(croRecord.company_status, 80)?.toLowerCase() !== 'normal') {
    return null
  }

  const registeredAddress = completeRegisteredAddress(croRecord)
  if (!registeredAddress) return null

  return {
    legalName: 'Airpal Technology Limited',
    companyNumber: '772361',
    tradingName: 'FreeTrust',
    displayName: 'Airpal Technology Limited trading as FreeTrust',
    registeredAddress,
    source: 'cro_open_data',
  }
}

/**
 * Verifies FreeTrust's seller-of-record identity against the live official CRO
 * Open Data datastore. No address, DB field, Stripe field, or supplier response
 * is used as a fallback. Every invalid, ambiguous, or unavailable response fails
 * closed with `null`.
 */
export async function verifyCjSellerIdentity(fetchImpl: typeof fetch = fetch): Promise<VerifiedCjSellerIdentity | null> {
  const url = new URL(CJ_CRO_DATASTORE_SEARCH_URL)
  url.searchParams.set('resource_id', CJ_CRO_RESOURCE_ID)
  url.searchParams.set('filters', JSON.stringify({ company_num: Number(CJ_CRO_COMPANY_NUMBER) }))
  url.searchParams.set('limit', '2')
  url.searchParams.set('include_total', 'true')
  url.searchParams.set('records_format', 'objects')

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(CJ_CRO_REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const payload: unknown = await response.json()
    return verifiedIdentityFromResponse(payload)
  } catch {
    return null
  }
}
