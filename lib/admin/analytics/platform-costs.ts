export const PLATFORM_COST_CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', 'CAD', 'AUD'] as const
export const PLATFORM_COST_CATEGORIES = [
  'infrastructure',
  'developer_tools',
  'ai',
  'communications',
  'marketing',
  'payments',
  'other',
] as const

export type PlatformCostCurrency = (typeof PLATFORM_COST_CURRENCIES)[number]
export type PlatformCostCategory = (typeof PLATFORM_COST_CATEGORIES)[number]

export type PlatformCostPeriod = {
  id: string
  subscription_id: string
  service_name: string
  category: PlatformCostCategory
  monthly_amount: string
  currency: PlatformCostCurrency
  effective_from_month: string
  effective_to_month: string | null
  notes: string | null
  created_at: string
}

export type PlatformCostPeriodStatus = 'Scheduled' | 'Current' | 'Ends this month' | 'Ended'

export type PlatformCostMonthTotal = {
  month: string
  label: string
  amountMinor: number
  subscriptionCount: number
}

export type PlatformCostCurrencyTrend = {
  currency: PlatformCostCurrency
  months: PlatformCostMonthTotal[]
}

export type PlatformCostReport = {
  currentMonth: string
  currentRunRate: { currency: PlatformCostCurrency; amountMinor: number; subscriptionCount: number }[]
  monthlyTrend: PlatformCostCurrencyTrend[]
  periods: PlatformCostPeriod[]
  activeSubscriptionCount: number
}

export type NewPlatformCostPeriodInput = {
  subscriptionId: string
  operation: 'create' | 'rate_change'
  serviceName: string
  category: PlatformCostCategory
  monthlyAmount: string
  amountMinor: number
  currency: PlatformCostCurrency
  effectiveFromMonth: string
  notes: string | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const AMOUNT = /^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/

export function parseCalendarMonth(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return null
  return `${value}-01`
}

export function isCalendarMonthDate(value: unknown): value is string {
  return typeof value === 'string' && parseCalendarMonth(value.slice(0, 7)) === value
}

export function platformCostPeriodStatus(period: PlatformCostPeriod, currentMonth: string): PlatformCostPeriodStatus {
  const startMonth = period.effective_from_month.slice(0, 7)
  const endMonth = period.effective_to_month?.slice(0, 7) ?? null
  if (startMonth > currentMonth) return 'Scheduled'
  if (endMonth === currentMonth) return 'Ends this month'
  if (endMonth !== null && endMonth < currentMonth) return 'Ended'
  if (startMonth <= currentMonth && (endMonth === null || endMonth > currentMonth)) return 'Current'
  return 'Ended'
}

export function shiftCalendarMonth(value: string, offset: number): string {
  const match = /^(\d{4})-(\d{2})$/.exec(value)
  if (!match || !Number.isInteger(offset)) throw new Error('Invalid calendar month')
  const absolute = Number(match[1]) * 12 + Number(match[2]) - 1 + offset
  const year = Math.floor(absolute / 12)
  const month = (absolute % 12) + 1
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`
}

export function dublinCalendarMonth(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-IE', {
    timeZone: 'Europe/Dublin',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now)
  const year = parts.find(part => part.type === 'year')?.value
  const month = parts.find(part => part.type === 'month')?.value
  if (!year || !month) throw new Error('Could not determine Dublin calendar month')
  return `${year}-${month}`
}

export function parseMonthlyAmountMinor(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).trim()
  if (!AMOUNT.test(text)) return null
  const [whole, fraction = ''] = text.split('.')
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(minor) && minor > 0 && minor <= 999_999_999_999 ? minor : null
}

function amountStringFromMinor(amountMinor: number): string {
  const whole = Math.floor(amountMinor / 100)
  const fraction = String(amountMinor % 100).padStart(2, '0')
  return `${whole}.${fraction}`
}

export function formatMonthlyAmount(amountMinor: number, currency: PlatformCostCurrency): string {
  return new Intl.NumberFormat('en-IE', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100)
}

export function validateNewPlatformCostPeriod(input: unknown):
  | { ok: true; value: NewPlatformCostPeriodInput }
  | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Invalid subscription cost details' }
  const row = input as Record<string, unknown>
  const serviceName = typeof row.serviceName === 'string' ? row.serviceName.trim() : ''
  if (!serviceName || serviceName.length > 120) return { ok: false, error: 'Enter a service/provider name (1–120 characters)' }
  if (typeof row.category !== 'string' || !PLATFORM_COST_CATEGORIES.includes(row.category as PlatformCostCategory)) {
    return { ok: false, error: 'Choose a supported cost category' }
  }
  if (typeof row.currency !== 'string' || !PLATFORM_COST_CURRENCIES.includes(row.currency as PlatformCostCurrency)) {
    return { ok: false, error: 'Choose a supported currency' }
  }
  const amountMinor = parseMonthlyAmountMinor(row.monthlyAmount)
  if (amountMinor == null) return { ok: false, error: 'Enter a positive monthly amount with up to two decimal places' }
  const effectiveFromMonth = parseCalendarMonth(row.effectiveFromMonth)
  if (!effectiveFromMonth) return { ok: false, error: 'Choose a valid start month' }
  const subscriptionId = typeof row.subscriptionId === 'string' ? row.subscriptionId : ''
  if (!UUID.test(subscriptionId)) {
    return { ok: false, error: 'A valid request reference is required so retries cannot create duplicate subscriptions' }
  }
  if (row.operation !== 'create' && row.operation !== 'rate_change') {
    return { ok: false, error: 'Choose whether this is a new subscription or a rate change' }
  }
  const notes = typeof row.notes === 'string' ? row.notes.trim() : ''
  if (notes.length > 500) return { ok: false, error: 'Notes must be 500 characters or fewer' }

  return {
    ok: true,
    value: {
      subscriptionId,
      operation: row.operation,
      serviceName,
      category: row.category as PlatformCostCategory,
      monthlyAmount: amountStringFromMinor(amountMinor),
      amountMinor,
      currency: row.currency as PlatformCostCurrency,
      effectiveFromMonth,
      notes: notes || null,
    },
  }
}

export function validateEndMonth(value: unknown): string | null {
  return parseCalendarMonth(value)
}

function monthLabel(month: string): string {
  const [year, numericMonth] = month.split('-').map(Number)
  return new Intl.DateTimeFormat('en-IE', { month: 'short', year: '2-digit', timeZone: 'UTC' })
    .format(new Date(Date.UTC(year, numericMonth - 1, 1)))
}

export function buildPlatformCostReport(
  periods: PlatformCostPeriod[],
  currentMonth: string,
): { ok: true; report: PlatformCostReport } | { ok: false; error: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(currentMonth)) return { ok: false, error: 'Invalid reporting month' }
  const months = Array.from({ length: 12 }, (_, index) => shiftCalendarMonth(currentMonth, index - 11))
  const totalsByCurrency = new Map<PlatformCostCurrency, Map<string, { amountMinor: number; subscriptionCount: number }>>()
  const seenSubscriptionMonths = new Set<string>()
  let activeSubscriptionCount = 0

  for (const period of periods) {
    if (!isCalendarMonthDate(period.effective_from_month)
      || (period.effective_to_month !== null && !isCalendarMonthDate(period.effective_to_month))
      || (period.effective_to_month !== null && period.effective_to_month < period.effective_from_month)
      || !PLATFORM_COST_CURRENCIES.includes(period.currency)
      || !PLATFORM_COST_CATEGORIES.includes(period.category)) {
      return { ok: false, error: 'Stored subscription history is invalid; totals are withheld' }
    }
    const amountMinor = parseMonthlyAmountMinor(period.monthly_amount)
    if (amountMinor == null) return { ok: false, error: 'Stored subscription amount is invalid; totals are withheld' }

    const activeThisMonth = period.effective_from_month.slice(0, 7) <= currentMonth
      && (period.effective_to_month === null || period.effective_to_month.slice(0, 7) >= currentMonth)
    if (activeThisMonth) activeSubscriptionCount += 1

    for (const month of months) {
      if (period.effective_from_month.slice(0, 7) > month
        || (period.effective_to_month !== null && period.effective_to_month.slice(0, 7) < month)) continue
      const subscriptionMonth = `${period.subscription_id}:${month}`
      if (seenSubscriptionMonths.has(subscriptionMonth)) {
        return { ok: false, error: 'Overlapping subscription rates found; totals are withheld' }
      }
      seenSubscriptionMonths.add(subscriptionMonth)
      const currencyTotals = totalsByCurrency.get(period.currency) ?? new Map()
      const total = currencyTotals.get(month) ?? { amountMinor: 0, subscriptionCount: 0 }
      total.amountMinor += amountMinor
      total.subscriptionCount += 1
      if (!Number.isSafeInteger(total.amountMinor)) return { ok: false, error: 'Subscription total exceeds the safe amount range; totals are withheld' }
      currencyTotals.set(month, total)
      totalsByCurrency.set(period.currency, currencyTotals)
    }
  }

  const currencies = Array.from(totalsByCurrency.keys()).sort()
  const monthlyTrend = currencies.map(currency => ({
    currency,
    months: months.map(month => {
      const value = totalsByCurrency.get(currency)?.get(month)
      return { month, label: monthLabel(month), amountMinor: value?.amountMinor ?? 0, subscriptionCount: value?.subscriptionCount ?? 0 }
    }),
  }))
  const currentRunRate = currencies.flatMap(currency => {
    const value = totalsByCurrency.get(currency)?.get(currentMonth)
    return value && value.amountMinor > 0 ? [{ currency, ...value }] : []
  })

  return {
    ok: true,
    report: { currentMonth, currentRunRate, monthlyTrend, periods, activeSubscriptionCount },
  }
}
