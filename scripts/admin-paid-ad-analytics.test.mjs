import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const migration = await readFile(new URL('../supabase/migrations/20261207223056_admin_live_paid_ad_reporting.sql', import.meta.url), 'utf8')
const route = await readFile(new URL('../app/api/admin/analytics/route.ts', import.meta.url), 'utf8')
const client = await readFile(new URL('../app/admin/AdminDashboardClient.tsx', import.meta.url), 'utf8')

test('paid-ad reporting is scoped to Stripe-live prepaid campaigns', () => {
  assert.match(migration, /where c\.billing_mode = 'prepaid'\s+and c\.livemode is true/i)
  assert.match(migration, /where f\.status = 'paid'\s+and f\.livemode is true/i)
  assert.doesNotMatch(migration, /owner_id|created_by|email|full_name/i)
})

test('funding and advertiser balances remain distinct from recognized revenue', () => {
  assert.match(migration, /current_unspent_balance_cents/i)
  assert.match(migration, /campaign_funding_ledger_cents/i)
  assert.match(migration, /fundingReconciled/i)
  assert.match(client, /prepaid balance liability, not revenue/i)
  assert.match(client, /gross; refunds not netted; not revenue/i)
  assert.match(client, /subscription revenue, GMV, costs, and profit remain unreported/i)
})

test('reconciliation-required funding is disclosed and prevents a reconciled status', () => {
  assert.match(migration, /reconciliation_required_funding_totals as/i)
  assert.match(migration, /where f\.status = 'reconciliation_required'\s+and f\.livemode is true/i)
  assert.match(migration, /reconciliationRequiredFundingAmountCents/i)
  assert.match(migration, /reconciliationRequiredFundingRecordCount/i)
  assert.match(migration, /and \(select reconciliation_required_record_count from reconciliation_required_funding_totals\) = 0/i)
  assert.match(client, /funding intents totalling[\s\S]*?capture is unconfirmed/i)
  assert.match(client, /funding reconciliation remains unresolved/i)
})

test('selected-period click spend and counts are checked against the paid click ledger', () => {
  assert.match(migration, /clickCountReconciled/i)
  assert.match(migration, /spendReconciled/i)
  assert.match(migration, /daily_click_log_totals as/i)
  assert.match(migration, /bool_and\(click_count_reconciled\)/i)
  assert.match(migration, /bool_and\(spend_reconciled\)/i)
  assert.match(migration, /a\.click_day >= prm\.start_date/i)
  assert.match(migration, /a\.created_at >= prm\.period_start/i)
  assert.match(client, /selectedPeriod\?\.spendReconciled \? fmtEurCents/i)
  assert.match(client, /selectedPeriod\?\.clickCountReconciled \? fmt/i)
  assert.match(client, /row\.clickCountReconciled \? fmt\(row\.clicks\)/i)
  assert.match(client, /row\.spendReconciled \? fmtEurCents\(row\.spendCents\)/i)
})

test('RPC is called only after admin authorization and receives the validated overview period', () => {
  const authPosition = route.indexOf('const auth = await requireFreeTrustAdmin()')
  const rpcPosition = route.indexOf("'get_freetrust_admin_paid_ad_summary'")
  assert.ok(authPosition >= 0 && rpcPosition > authPosition)
  assert.match(route, /p_period_start: overviewPeriod\.start/)
  assert.match(route, /p_period_end: overviewPeriod\.end/)
  assert.match(route, /p_start_date: overviewPeriod\.startDate/)
  assert.match(route, /p_end_date_exclusive: overviewPeriod\.endDateExclusive/)
  assert.match(route, /source: 'paid_ad_summary'/)
})

test('aggregate RPC denies browser roles and grants only service_role execution', () => {
  assert.match(migration, /security definer/i)
  assert.match(migration, /set search_path = public, pg_temp/i)
  assert.match(migration, /revoke all on function public\.get_freetrust_admin_paid_ad_summary[\s\S]*?from public, anon, authenticated/i)
  assert.match(migration, /grant execute on function public\.get_freetrust_admin_paid_ad_summary[\s\S]*?to service_role/i)
})

test('period is bounded to at most 400 calendar days and daily output is zero-filled', () => {
  assert.match(migration, /v_day_count < 1 or v_day_count > 400/i)
  assert.match(migration, /generate_series\(0, v_day_count - 1\)/i)
  assert.match(migration, /coalesce\(\(\s*select jsonb_agg/i)
})
