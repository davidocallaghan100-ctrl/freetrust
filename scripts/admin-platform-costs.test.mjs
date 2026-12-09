import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  buildPlatformCostReport,
  dublinCalendarMonth,
  isCalendarMonthDate,
  parseCalendarMonth,
  parseMonthlyAmountMinor,
  platformCostPeriodStatus,
  shiftCalendarMonth,
  validateEndMonth,
  validateNewPlatformCostPeriod,
} from '../lib/admin/analytics/platform-costs.ts'

const costsRoute = readFileSync(new URL('../app/api/admin/platform-costs/route.ts', import.meta.url), 'utf8')
const endRoute = readFileSync(new URL('../app/api/admin/platform-costs/[subscriptionId]/route.ts', import.meta.url), 'utf8')
const migration = readFileSync(new URL('../supabase/migrations/20261209204153_admin_platform_subscription_costs.sql', import.meta.url), 'utf8')
const idempotencyMigration = readFileSync(new URL('../supabase/migrations/20261209220000_admin_platform_subscription_cost_idempotency.sql', import.meta.url), 'utf8')
const operationGuardMigration = readFileSync(new URL('../supabase/migrations/20261209223000_admin_platform_subscription_cost_operation_guard.sql', import.meta.url), 'utf8')
const endIdempotencyMigration = readFileSync(new URL('../supabase/migrations/20261209230000_admin_platform_subscription_cost_end_idempotency.sql', import.meta.url), 'utf8')
const costForm = readFileSync(new URL('../app/admin/PlatformSubscriptionCosts.tsx', import.meta.url), 'utf8')

function period(overrides = {}) {
  return {
    id: 'rate-1',
    subscription_id: '9b5a8c46-68f8-4aeb-a237-522de3778f23',
    service_name: 'Hosting',
    category: 'infrastructure',
    monthly_amount: '25.50',
    currency: 'EUR',
    effective_from_month: '2026-11-01',
    effective_to_month: null,
    notes: null,
    created_at: '2026-11-01T00:00:00Z',
    ...overrides,
  }
}

test('calendar-month helpers preserve Dublin calendar-month semantics', () => {
  assert.equal(parseCalendarMonth('2026-02'), '2026-02-01')
  assert.equal(parseCalendarMonth('2026-13'), null)
  assert.equal(parseCalendarMonth('2026-2'), null)
  assert.equal(isCalendarMonthDate('2024-02-01'), true)
  assert.equal(isCalendarMonthDate('2026-02-02'), false)
  assert.equal(shiftCalendarMonth('2027-01', -1), '2026-12')
  assert.equal(shiftCalendarMonth('2026-12', 1), '2027-01')
  assert.equal(dublinCalendarMonth(new Date('2026-03-31T23:30:00Z')), '2026-04')
})

test('monthly amounts use exact positive minor units and reject ambiguous input', () => {
  assert.equal(parseMonthlyAmountMinor('12'), 1200)
  assert.equal(parseMonthlyAmountMinor('12.3'), 1230)
  assert.equal(parseMonthlyAmountMinor('12.34'), 1234)
  assert.equal(parseMonthlyAmountMinor('9999999999.99'), 999999999999)
  for (const value of ['0', '0.00', '-1', '+1', '01.00', '1.', '1.234', '1,000', '1e3', '10000000000']) {
    assert.equal(parseMonthlyAmountMinor(value), null, `${value} must be rejected`)
  }
})

test('new cost input is normalized and constrained', () => {
  const valid = validateNewPlatformCostPeriod({
    subscriptionId: '8a5a8c46-68f8-4aeb-a237-522de3778f23',
    operation: 'create',
    serviceName: '  Hosting  ',
    category: 'infrastructure',
    monthlyAmount: '42.5',
    currency: 'EUR',
    effectiveFromMonth: '2026-12',
    notes: '  annual plan billed monthly  ',
  })
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.equal(valid.value.serviceName, 'Hosting')
    assert.equal(valid.value.monthlyAmount, '42.50')
    assert.equal(valid.value.amountMinor, 4250)
    assert.equal(valid.value.effectiveFromMonth, '2026-12-01')
    assert.equal(valid.value.notes, 'annual plan billed monthly')
    assert.equal(valid.value.operation, 'create')
  }

  const unsupportedCurrency = validateNewPlatformCostPeriod({
    subscriptionId: '8a5a8c46-68f8-4aeb-a237-522de3778f23', operation: 'create',
    serviceName: 'Tool', category: 'other', monthlyAmount: '1.00', currency: 'JPY', effectiveFromMonth: '2026-12',
  })
  assert.equal(unsupportedCurrency.ok, false)
  assert.equal(validateNewPlatformCostPeriod({
    subscriptionId: '8a5a8c46-68f8-4aeb-a237-522de3778f23',
    serviceName: 'Tool', category: 'other', monthlyAmount: '1.00', currency: 'EUR', effectiveFromMonth: '2026-12',
  }).ok, false)
  assert.equal(validateEndMonth('2026-13'), null)
})

test('history status distinguishes scheduled, current, current-month end, and ended periods', () => {
  assert.equal(platformCostPeriodStatus(period({ effective_from_month: '2027-01-01' }), '2026-12'), 'Scheduled')
  assert.equal(platformCostPeriodStatus(period({ effective_from_month: '2026-11-01' }), '2026-12'), 'Current')
  assert.equal(platformCostPeriodStatus(period({ effective_to_month: '2026-12-01' }), '2026-12'), 'Ends this month')
  assert.equal(platformCostPeriodStatus(period({ effective_to_month: '2026-11-01' }), '2026-12'), 'Ended')
})

test('report keeps currencies separate and applies inclusive historical rate periods', () => {
  const previousRate = period({ effective_to_month: '2026-11-01' })
  const currentRate = period({
    id: 'rate-2',
    monthly_amount: '30.00',
    currency: 'USD',
    effective_from_month: '2026-12-01',
    effective_to_month: null,
  })
  const result = buildPlatformCostReport([previousRate, currentRate], '2026-12')
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.report.activeSubscriptionCount, 1)
    assert.deepEqual(result.report.currentRunRate, [{ currency: 'USD', amountMinor: 3000, subscriptionCount: 1 }])
    assert.deepEqual(result.report.monthlyTrend.map(row => row.currency), ['EUR', 'USD'])
    const eur = result.report.monthlyTrend.find(row => row.currency === 'EUR')
    const usd = result.report.monthlyTrend.find(row => row.currency === 'USD')
    assert.equal(eur?.months.find(row => row.month === '2026-11')?.amountMinor, 2550)
    assert.equal(eur?.months.find(row => row.month === '2026-12')?.amountMinor, 0)
    assert.equal(usd?.months.find(row => row.month === '2026-12')?.amountMinor, 3000)
    assert.equal(usd?.months.length, 12)
  }
})

test('invalid and overlapping stored history withholds totals', () => {
  assert.equal(buildPlatformCostReport([period({ monthly_amount: 'not money' })], '2026-12').ok, false)
  assert.equal(buildPlatformCostReport([period({ effective_from_month: '2026-11-15' })], '2026-12').ok, false)
  const overlap = period({ id: 'rate-2', monthly_amount: '10.00', effective_from_month: '2026-11-01' })
  const result = buildPlatformCostReport([period(), overlap], '2026-12')
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.error, /Overlapping/)
})

test('Admin cost endpoints authenticate before service-role access and disable caching', () => {
  assert.ok(costsRoute.indexOf('await requireFreeTrustAdmin()') < costsRoute.indexOf('createAdminClient()'))
  assert.ok(endRoute.indexOf('await requireFreeTrustAdmin()') < endRoute.indexOf('createAdminClient()'))
  assert.match(costsRoute, /private, no-store, max-age=0/)
  assert.match(endRoute, /private, no-store, max-age=0/)
  assert.match(endRoute, /effectiveToMonth !== `\$\{dublinCalendarMonth\(\)\}-01`/)
})

test('new-entry form keeps one request reference for safe server retries', () => {
  assert.match(costForm, /subscriptionId: crypto\.randomUUID\(\)/)
  assert.match(costForm, /operation: 'create'/)
  assert.match(costForm, /operation: 'rate_change'/)
  assert.match(idempotencyMigration, /pg_advisory_xact_lock\(hashtextextended\(v_subscription_id::text, 0\)\)/)
  assert.match(idempotencyMigration, /effective_from_month = p_effective_from_month[\s\S]*return query select v_subscription_id, v_period_id/)
  assert.match(idempotencyMigration, /already exists with different details/)
  assert.match(costsRoute, /p_is_initial_create: validated\.value\.operation === 'create'/)
  assert.match(operationGuardMigration, /if p_is_initial_create then[\s\S]*Initial create request reference already belongs to another rate/)
})

test('ending a subscription is idempotent for a repeated inclusive end month', () => {
  assert.match(endIdempotencyMigration, /pg_advisory_xact_lock\(hashtextextended\(p_subscription_id::text, 0\)\)/)
  assert.match(endIdempotencyMigration, /where c\.subscription_id = p_subscription_id[\s\S]*and c\.effective_to_month = p_effective_to_month[\s\S]*for update[\s\S]*if found then[\s\S]*return v_ended_id/)
  assert.ok(
    endIdempotencyMigration.indexOf('and c.effective_to_month = p_effective_to_month')
      < endIdempotencyMigration.indexOf('and c.effective_to_month is null'),
    'already-ended periods must be recognized before looking for an open period',
  )
  assert.match(endRoute, /return NextResponse\.json\(\{ ended: true, periodId: data, effectiveToMonth \}/)
})

test('migration limits table and RPC access to service_role and records changes transactionally', () => {
  assert.match(migration, /begin;[\s\S]*create table public\.admin_platform_subscription_costs/)
  assert.match(migration, /enable row level security/)
  assert.match(migration, /revoke all on public\.admin_platform_subscription_costs from public, anon, authenticated/)
  assert.match(migration, /grant all on public\.admin_platform_subscription_costs to service_role/)
  assert.match(migration, /revoke all on function public\.record_admin_platform_subscription_cost_rate[\s\S]*from public, anon, authenticated/)
  assert.match(migration, /grant execute on function public\.record_admin_platform_subscription_cost_rate[\s\S]*to service_role/)
  assert.match(migration, /revoke all on function public\.end_admin_platform_subscription_cost[\s\S]*from public, anon, authenticated/)
  assert.match(migration, /grant execute on function public\.end_admin_platform_subscription_cost[\s\S]*to service_role/)
  assert.match(migration, /effective_to_month is null[\s\S]*for update/)
  assert.match(migration, /update public\.admin_platform_subscription_costs[\s\S]*insert into public\.admin_platform_subscription_costs/)
  assert.match(migration, /commit;\s*$/)
  assert.match(idempotencyMigration, /create or replace function public\.record_admin_platform_subscription_cost_rate/)
  assert.match(idempotencyMigration, /revoke all on function public\.record_admin_platform_subscription_cost_rate[\s\S]*from public, anon, authenticated/)
  assert.match(idempotencyMigration, /grant execute on function public\.record_admin_platform_subscription_cost_rate[\s\S]*to service_role/)
  assert.match(idempotencyMigration, /commit;\s*$/)
  assert.match(operationGuardMigration, /create or replace function public\.record_admin_platform_subscription_cost_rate[\s\S]*p_is_initial_create boolean/)
  assert.match(operationGuardMigration, /revoke all on function public\.record_admin_platform_subscription_cost_rate[\s\S]*from public, anon, authenticated/)
  assert.match(operationGuardMigration, /grant execute on function public\.record_admin_platform_subscription_cost_rate[\s\S]*to service_role/)
  assert.match(operationGuardMigration, /commit;\s*$/)
  assert.match(endIdempotencyMigration, /create or replace function public\.end_admin_platform_subscription_cost/)
  assert.match(endIdempotencyMigration, /revoke all on function public\.end_admin_platform_subscription_cost[\s\S]*from public, anon, authenticated/)
  assert.match(endIdempotencyMigration, /grant execute on function public\.end_admin_platform_subscription_cost[\s\S]*to service_role/)
  assert.match(endIdempotencyMigration, /commit;\s*$/)
})
