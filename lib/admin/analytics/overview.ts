export const ADMIN_REPORTING_TIME_ZONE = 'Europe/Dublin'
export const MAX_CUSTOM_OVERVIEW_DAYS = 400

const DAY_MS = 24 * 60 * 60 * 1000

export const ADMIN_OVERVIEW_RANGE_KEYS = [
  'today',
  'yesterday',
  '7d',
  '30d',
  '90d',
  '12m',
  'custom',
] as const

export type AdminOverviewRangeKey = typeof ADMIN_OVERVIEW_RANGE_KEYS[number]

export type AdminOverviewPeriod = {
  key: AdminOverviewRangeKey
  label: string
  timeZone: string
  start: string
  end: string
  previousStart: string
  previousEnd: string
  startDate: string
  endDateExclusive: string
  dayCount: number
}

type CalendarDate = { year: number; month: number; day: number }
type ZonedDateTime = CalendarDate & { hour: number; minute: number; second: number }

const zonedPartsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: ADMIN_REPORTING_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

function partsOf(value: Date): ZonedDateTime {
  const parts = zonedPartsFormatter.formatToParts(value)
  const values = new Map(parts.map(part => [part.type, Number(part.value)]))
  return {
    year: values.get('year') ?? 0,
    month: values.get('month') ?? 0,
    day: values.get('day') ?? 0,
    hour: values.get('hour') ?? 0,
    minute: values.get('minute') ?? 0,
    second: values.get('second') ?? 0,
  }
}

function dateKey({ year, month, day }: CalendarDate): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function parseCalendarDate(value: string): CalendarDate {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) throw new RangeError('Dates must use YYYY-MM-DD format')

  const [, yearText, monthText, dayText] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const parsed = new Date(Date.UTC(year, month - 1, day))

  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    throw new RangeError('The selected date is not valid')
  }

  return { year, month, day }
}

function localDateKey(value: Date): string {
  return dateKey(partsOf(value))
}

function addCalendarDays(value: string, days: number): string {
  const date = parseCalendarDate(value)
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days))
  return dateKey({ year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() })
}

function addCalendarMonths(value: string, months: number): string {
  const date = parseCalendarDate(value)
  const absoluteMonth = date.year * 12 + date.month - 1 + months
  const year = Math.floor(absoluteMonth / 12)
  const month = ((absoluteMonth % 12) + 12) % 12 + 1
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return dateKey({ year, month, day: Math.min(date.day, lastDay) })
}

function calendarDayCount(startDate: string, endDateExclusive: string): number {
  const start = parseCalendarDate(startDate)
  const end = parseCalendarDate(endDateExclusive)
  return Math.round((Date.UTC(end.year, end.month - 1, end.day) - Date.UTC(start.year, start.month - 1, start.day)) / DAY_MS)
}

/** Convert a date-only value at midnight in the reporting timezone to UTC. */
function startOfLocalDay(value: string): Date {
  const { year, month, day } = parseCalendarDate(value)
  const targetAsUtc = Date.UTC(year, month - 1, day)
  let candidate = targetAsUtc

  // Resolve the timezone offset iteratively. This handles Dublin's DST changes
  // without assuming that every local day is exactly 24 hours.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const local = partsOf(new Date(candidate))
    const representedAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second)
    const correction = targetAsUtc - representedAsUtc
    if (correction === 0) return new Date(candidate)
    candidate += correction
  }

  throw new RangeError('Could not resolve the reporting-day boundary')
}

export function resolveAdminOverviewPeriod(
  key: string | null | undefined,
  from: string | null | undefined,
  to: string | null | undefined,
  now = new Date(),
): AdminOverviewPeriod {
  const normalizedKey = key ?? '30d'
  if (!ADMIN_OVERVIEW_RANGE_KEYS.includes(normalizedKey as AdminOverviewRangeKey)) {
    throw new RangeError('Unsupported overview range')
  }

  const rangeKey = normalizedKey as AdminOverviewRangeKey
  const today = localDateKey(now)
  let startDate: string
  let endDateExclusive: string
  let end: Date
  let label: string

  if (rangeKey === 'custom') {
    if (!from || !to) throw new RangeError('Choose both a start and end date')
    startDate = dateKey(parseCalendarDate(from))
    const endDate = dateKey(parseCalendarDate(to))
    if (startDate > endDate) throw new RangeError('Start date must be on or before end date')
    if (endDate > today) throw new RangeError('End date cannot be in the future')
    if (calendarDayCount(startDate, addCalendarDays(endDate, 1)) > MAX_CUSTOM_OVERVIEW_DAYS) {
      throw new RangeError(`Custom ranges cannot exceed ${MAX_CUSTOM_OVERVIEW_DAYS} calendar days`)
    }
    endDateExclusive = addCalendarDays(endDate, 1)
    // A custom range through today is a partial period. Stop at the current
    // instant, just like the Today and rolling preset windows.
    end = endDate === today ? now : startOfLocalDay(endDateExclusive)
    label = `${startDate} – ${endDate}`
  } else if (rangeKey === 'today') {
    startDate = today
    endDateExclusive = addCalendarDays(today, 1)
    end = now
    label = 'Today'
  } else if (rangeKey === 'yesterday') {
    startDate = addCalendarDays(today, -1)
    endDateExclusive = today
    end = startOfLocalDay(today)
    label = 'Yesterday'
  } else if (rangeKey === '7d') {
    startDate = addCalendarDays(today, -6)
    endDateExclusive = addCalendarDays(today, 1)
    end = now
    label = 'Last 7 days'
  } else if (rangeKey === '30d') {
    startDate = addCalendarDays(today, -29)
    endDateExclusive = addCalendarDays(today, 1)
    end = now
    label = 'Last 30 days'
  } else if (rangeKey === '90d') {
    startDate = addCalendarDays(today, -89)
    endDateExclusive = addCalendarDays(today, 1)
    end = now
    label = 'Last 90 days'
  } else {
    startDate = addCalendarMonths(today, -12)
    endDateExclusive = addCalendarDays(today, 1)
    end = now
    label = 'Last 12 months'
  }

  const start = startOfLocalDay(startDate)
  const duration = Math.max(end.getTime() - start.getTime(), 0)
  const previousStart = new Date(start.getTime() - duration)
  const dayCount = calendarDayCount(startDate, endDateExclusive)

  return {
    key: rangeKey,
    label,
    timeZone: ADMIN_REPORTING_TIME_ZONE,
    start: start.toISOString(),
    end: end.toISOString(),
    previousStart: previousStart.toISOString(),
    previousEnd: start.toISOString(),
    startDate,
    endDateExclusive,
    dayCount,
  }
}

export function percentageChange(current: number | null, previous: number | null): number | null {
  if (
    current == null || previous == null ||
    !Number.isFinite(current) || !Number.isFinite(previous)
  ) return null
  if (previous === 0) return current === 0 ? 0 : null
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10
}

export function isCompleteOverviewSeries(
  expectedCount: number | null,
  fetchedCount: number,
  error: string | null,
  rowLimit: number,
): boolean {
  return expectedCount != null && Number.isSafeInteger(expectedCount) && expectedCount >= 0 &&
    expectedCount <= rowLimit && error == null && fetchedCount === expectedCount
}

export function buildDailyCounts(
  rows: Array<{ created_at?: unknown }>,
  period: Pick<AdminOverviewPeriod, 'startDate' | 'endDateExclusive' | 'dayCount'>,
): Array<{ day: string; value: number }> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    if (typeof row.created_at !== 'string') continue
    const timestamp = new Date(row.created_at)
    if (!Number.isFinite(timestamp.getTime())) continue
    const day = localDateKey(timestamp)
    counts.set(day, (counts.get(day) ?? 0) + 1)
  }

  return Array.from({ length: period.dayCount }, (_, index) => {
    const day = addCalendarDays(period.startDate, index)
    if (day >= period.endDateExclusive) return null
    return { day, value: counts.get(day) ?? 0 }
  }).filter((point): point is { day: string; value: number } => point !== null)
}
