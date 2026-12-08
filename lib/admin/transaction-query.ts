export const ADMIN_ORDER_STATUSES = [
  'pending_escrow',
  'paid',
  'in_progress',
  'delivered',
  'completed',
  'disputed',
  'refunded',
  'cancelled',
  'awaiting_payment',
  'paid_held',
  'release_pending',
  'released',
  'refund_pending',
  'chargeback_open',
  'payout_failed',
  'payment_failed',
] as const

export type AdminOrderStatus = (typeof ADMIN_ORDER_STATUSES)[number]

export type TransactionFilters = {
  page: number
  pageSize: number
  status: AdminOrderStatus | null
  query: string
  from: string | null
  to: string | null
}

export type ParsedTransactionFilters =
  | { ok: true; filters: TransactionFilters }
  | { ok: false; error: string }

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type DateParseResult = { ok: true; value: string | null } | { ok: false; error: string }

function readDate(value: string | null, label: string): DateParseResult {
  if (value == null || value === '') return { ok: true, value: null }
  if (!DATE_ONLY.test(value)) return { ok: false, error: `${label} must use YYYY-MM-DD` }
  const parsed = new Date(`${value}T00:00:00.000Z`)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    return { ok: false, error: `${label} is not a valid calendar date` }
  }
  return { ok: true, value }
}

function readPositiveInteger(value: string | null, fallback: number, max: number, label: string): number | string {
  if (value == null || value === '') return fallback
  if (!/^\d+$/.test(value)) return `${label} must be a positive integer`
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return `${label} must be between 1 and ${max}`
  return parsed
}

export function isAdminOrderStatus(value: string): value is AdminOrderStatus {
  return (ADMIN_ORDER_STATUSES as readonly string[]).includes(value)
}

export function isUuid(value: string): boolean {
  return UUID.test(value)
}

export function parseTransactionFilters(params: URLSearchParams): ParsedTransactionFilters {
  const page = readPositiveInteger(params.get('page'), 1, 100_000, 'page')
  if (typeof page === 'string') return { ok: false, error: page }

  const pageSize = readPositiveInteger(params.get('pageSize'), 25, 100, 'pageSize')
  if (typeof pageSize === 'string') return { ok: false, error: pageSize }

  const rawStatus = params.get('status')
  const statusValue = rawStatus?.trim() ?? ''
  if (statusValue && !isAdminOrderStatus(statusValue)) {
    return { ok: false, error: 'status is not a supported order status' }
  }

  const query = (params.get('q') ?? '').trim()
  if (query.length > 80) return { ok: false, error: 'q must be 80 characters or fewer' }

  const fromResult = readDate(params.get('from'), 'from')
  if (!fromResult.ok) return fromResult
  const toResult = readDate(params.get('to'), 'to')
  if (!toResult.ok) return toResult
  const from = fromResult.value
  const to = toResult.value
  if (from && to && from > to) return { ok: false, error: 'from must be on or before to' }

  return {
    ok: true,
    filters: {
      page,
      pageSize,
      status: statusValue ? statusValue as AdminOrderStatus : null,
      query,
      from,
      to,
    },
  }
}

/** Convert a date-only input into midnight in the dashboard's Dublin timezone. */
export function dublinStartOfDayUtc(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  const targetLocalAsUtc = Date.UTC(year, month - 1, day)
  let guess = targetLocalAsUtc
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Dublin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })

  for (let index = 0; index < 4; index += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map(part => [part.type, part.value]))
    const representedAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    )
    const correction = targetLocalAsUtc - representedAsUtc
    if (correction === 0) return new Date(guess).toISOString()
    guess += correction
  }
  return new Date(guess).toISOString()
}

export function nextCalendarDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10)
}

export function escapeIlikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

export type AdminDisputeResolutionProjection = {
  action: string
  state: string
  reason: string
  updated_at: string | null
  completed_at: string | null
  hasPriorError: boolean
}

/** Keep internal provider-resolution errors and unused actor fields out of browser responses. */
export function shapeDisputeResolution(row: {
  action: unknown
  state: unknown
  reason: unknown
  updated_at: unknown
  completed_at: unknown
  last_error: unknown
} | null | undefined): AdminDisputeResolutionProjection | null {
  if (!row) return null
  return {
    action: typeof row.action === 'string' ? row.action : 'unknown',
    state: typeof row.state === 'string' ? row.state : 'unknown',
    reason: typeof row.reason === 'string' ? row.reason : '',
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
    completed_at: typeof row.completed_at === 'string' ? row.completed_at : null,
    hasPriorError: Boolean(row.last_error),
  }
}
