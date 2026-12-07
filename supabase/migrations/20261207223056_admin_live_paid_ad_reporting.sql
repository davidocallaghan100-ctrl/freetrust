-- Aggregate-only, admin-only paid advertising analytics.
-- This deliberately does not report subscription income, GMV, profit, or other
-- accounting figures. Prepaid funds and unspent campaign balances are shown
-- separately from click spend.

create or replace function public.get_freetrust_admin_paid_ad_summary(
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_start_date date,
  p_end_date_exclusive date
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_day_count integer;
begin
  if p_period_start is null or p_period_end is null
     or p_start_date is null or p_end_date_exclusive is null
     or p_period_end <= p_period_start then
    raise exception using errcode = '22023', message = 'Invalid paid-ad reporting period';
  end if;

  v_day_count := p_end_date_exclusive - p_start_date;
  if v_day_count < 1 or v_day_count > 400 then
    raise exception using errcode = '22023', message = 'Paid-ad reporting period must contain 1 to 400 calendar days';
  end if;

  return (
    with params as (
      select
        p_period_start as period_start,
        p_period_end as period_end,
        p_start_date as start_date,
        p_end_date_exclusive as end_date_exclusive,
        now() as now_at
    ),
    paid_campaigns as (
      select
        c.id,
        c.status,
        c.approved_at,
        c.start_at,
        c.end_at,
        c.total_funded_cents,
        c.funded_balance_cents,
        c.spent_cents
      from public.ad_campaigns c
      where c.billing_mode = 'prepaid'
        and c.livemode is true
    ),
    campaign_totals as (
      select
        count(*)::bigint as total_live_paid_campaigns,
        count(*) filter (
          where c.status = 'active'
            and c.approved_at is not null
            and c.start_at <= prm.now_at
            and (c.end_at is null or c.end_at > prm.now_at)
        )::bigint as active_live_paid_campaigns,
        count(*) filter (where c.status = 'pending_approval')::bigint as pending_approval_live_paid_campaigns,
        coalesce(sum(c.total_funded_cents), 0)::numeric as campaign_funding_ledger_cents,
        coalesce(sum(c.funded_balance_cents), 0)::numeric as current_unspent_balance_cents,
        coalesce(sum(c.spent_cents), 0)::numeric as campaign_spend_ledger_cents
      from paid_campaigns c
      cross join params prm
    ),
    funding_totals as (
      select
        coalesce(sum(f.amount_cents), 0)::numeric as paid_funding_records_cents,
        count(*)::bigint as paid_funding_record_count
      from public.ad_campaign_funding f
      join paid_campaigns c on c.id = f.campaign_id
      where f.status = 'paid'
        and f.livemode is true
        and f.paid_at is not null
    ),
    reconciliation_required_funding_totals as (
      select
        coalesce(sum(f.amount_cents), 0)::numeric as reconciliation_required_amount_cents,
        count(*)::bigint as reconciliation_required_record_count
      from public.ad_campaign_funding f
      join paid_campaigns c on c.id = f.campaign_id
      where f.status = 'reconciliation_required'
        and f.livemode is true
    ),
    period_metric_totals as (
      select
        coalesce(sum(m.impressions_count), 0)::bigint as impressions,
        coalesce(sum(m.clicks_count), 0)::bigint as clicks,
        coalesce(sum(m.spend_cents), 0)::numeric as spend_cents
      from public.ad_campaign_daily_metrics m
      join paid_campaigns c on c.id = m.campaign_id
      cross join params prm
      where m.metric_day >= prm.start_date
        and m.metric_day < prm.end_date_exclusive
    ),
    period_click_log_totals as (
      select
        count(*)::bigint as click_log_count,
        coalesce(sum(a.billable_cents), 0)::numeric as click_log_spend_cents
      from public.ad_clicks a
      join paid_campaigns c on c.id = a.campaign_id
      cross join params prm
      where a.billable_cents > 0
        and a.click_day >= prm.start_date
        and a.click_day < prm.end_date_exclusive
        and a.created_at >= prm.period_start
        and a.created_at < prm.period_end
    ),
    daily_metrics as (
      select
        m.metric_day,
        coalesce(sum(m.impressions_count), 0)::bigint as impressions,
        coalesce(sum(m.clicks_count), 0)::bigint as clicks,
        coalesce(sum(m.spend_cents), 0)::numeric as spend_cents
      from public.ad_campaign_daily_metrics m
      join paid_campaigns c on c.id = m.campaign_id
      cross join params prm
      where m.metric_day >= prm.start_date
       and m.metric_day < prm.end_date_exclusive
      group by m.metric_day
    ),
    daily_click_log_totals as (
      select
        a.click_day as metric_day,
        count(*)::bigint as click_log_count,
        coalesce(sum(a.billable_cents), 0)::numeric as click_log_spend_cents
      from public.ad_clicks a
      join paid_campaigns c on c.id = a.campaign_id
      cross join params prm
      where a.billable_cents > 0
        and a.click_day >= prm.start_date
        and a.click_day < prm.end_date_exclusive
        and a.created_at >= prm.period_start
        and a.created_at < prm.period_end
      group by a.click_day
    ),
    days as (
      select (prm.start_date + offsets.day_offset)::date as metric_day
      from params prm
      cross join generate_series(0, v_day_count - 1) as offsets(day_offset)
    ),
    daily_activity as (
      select
        d.metric_day,
        coalesce(m.impressions, 0)::bigint as impressions,
        coalesce(m.clicks, 0)::bigint as clicks,
        coalesce(m.spend_cents, 0)::numeric as spend_cents,
        coalesce(l.click_log_count, 0)::bigint as click_log_count,
        coalesce(l.click_log_spend_cents, 0)::numeric as click_log_spend_cents,
        coalesce(m.clicks, 0)::bigint = coalesce(l.click_log_count, 0)::bigint as click_count_reconciled,
        coalesce(m.spend_cents, 0)::numeric = coalesce(l.click_log_spend_cents, 0)::numeric as spend_reconciled
      from days d
      left join daily_metrics m on m.metric_day = d.metric_day
      left join daily_click_log_totals l on l.metric_day = d.metric_day
    )
    select jsonb_build_object(
      'available', true,
      'currency', 'eur',
      'period', jsonb_build_object(
        'start', (select period_start from params),
        'end', (select period_end from params),
        'startDate', (select start_date from params),
        'endDateExclusive', (select end_date_exclusive from params)
      ),
      'campaigns', jsonb_build_object(
        'totalLivePaid', (select total_live_paid_campaigns from campaign_totals),
        'activeLivePaid', (select active_live_paid_campaigns from campaign_totals),
        'pendingApprovalLivePaid', (select pending_approval_live_paid_campaigns from campaign_totals),
        'paidFundingRecordsCents', (select paid_funding_records_cents from funding_totals),
        'paidFundingRecordCount', (select paid_funding_record_count from funding_totals),
        'reconciliationRequiredFundingAmountCents', (select reconciliation_required_amount_cents from reconciliation_required_funding_totals),
        'reconciliationRequiredFundingRecordCount', (select reconciliation_required_record_count from reconciliation_required_funding_totals),
        'campaignFundingLedgerCents', (select campaign_funding_ledger_cents from campaign_totals),
        'currentUnspentBalanceCents', (select current_unspent_balance_cents from campaign_totals),
        'campaignSpendLedgerCents', (select campaign_spend_ledger_cents from campaign_totals),
        'fundingReconciled',
          (select paid_funding_records_cents from funding_totals)
            = (select campaign_funding_ledger_cents from campaign_totals)
          and (select reconciliation_required_record_count from reconciliation_required_funding_totals) = 0
      ),
      'selectedPeriod', jsonb_build_object(
        'impressions', (select impressions from period_metric_totals),
        'clicks', (select clicks from period_metric_totals),
        'spendCents', (select spend_cents from period_metric_totals),
        'clickLogCount', (select click_log_count from period_click_log_totals),
        'clickLogSpendCents', (select click_log_spend_cents from period_click_log_totals),
        'clickCountReconciled',
          coalesce((select bool_and(click_count_reconciled) from daily_activity), false),
        'spendReconciled',
          coalesce((select bool_and(spend_reconciled) from daily_activity), false),
        'daily', coalesce((
          select jsonb_agg(jsonb_build_object(
            'day', metric_day,
            'impressions', impressions,
            'clicks', clicks,
            'spendCents', spend_cents,
            'clickCountReconciled', click_count_reconciled,
            'spendReconciled', spend_reconciled
          ) order by metric_day)
          from daily_activity
        ), '[]'::jsonb)
      )
    )
  );
end;
$function$;

revoke all on function public.get_freetrust_admin_paid_ad_summary(timestamptz, timestamptz, date, date)
  from public, anon, authenticated;
grant execute on function public.get_freetrust_admin_paid_ad_summary(timestamptz, timestamptz, date, date)
  to service_role;
