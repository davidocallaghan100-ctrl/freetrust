-- Database-backed, aggregate-only revenue reporting for the David-only admin.
-- Stripe test-mode records are excluded. Prepaid ad funding is reported as
-- cash collected separately from ad-click spend recognised by delivery.

alter table public.monetization_payments
  add column if not exists livemode boolean not null default false;

alter table public.ad_campaign_funding
  add column if not exists livemode boolean not null default false;

alter table public.ad_campaigns
  add column if not exists livemode boolean not null default false;

create or replace function public.get_freetrust_admin_monetization_summary()
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $function$
with params as (
  select
    now() as now_at,
    (now() at time zone 'Europe/Dublin')::date as today_dublin
),
paid_active_subscriptions as (
  select
    s.plan_key,
    case
      when s.billing_interval = 'month' then p.monthly_price_cents::numeric
      else p.annual_price_cents::numeric / 12
    end as mrr_cents
  from public.monetization_subscriptions s
  join public.monetization_plan_catalog p on p.plan_key = s.plan_key
  cross join params prm
  where s.livemode = true
    and s.status = 'active'
    and s.payment_state = 'paid'
    and s.current_period_end > prm.now_at
),
subscription_totals as (
  select
    count(*)::integer as paid_active,
    coalesce(sum(mrr_cents), 0)::numeric as mrr_cents,
    count(*) filter (where false)::integer as unused
  from paid_active_subscriptions
),
subscription_status_totals as (
  select
    count(*) filter (where s.livemode and s.status = 'trialing')::integer as trialing,
    count(*) filter (
      where s.livemode
        and (s.status = 'past_due' or s.payment_state in ('past_due', 'requires_action'))
    )::integer as past_due
  from public.monetization_subscriptions s
),
subscription_plan_breakdown as (
  select
    plan_key,
    count(*)::integer as active_paid,
    coalesce(sum(mrr_cents), 0)::numeric as mrr_cents
  from paid_active_subscriptions
  group by plan_key
),
payment_totals as (
  select
    coalesce(sum(p.amount_paid_cents) filter (where p.livemode and p.paid_at is not null), 0)::numeric as gross_all_time_cents,
    coalesce(sum(p.amount_refunded_cents) filter (where p.livemode), 0)::numeric as refunded_all_time_cents,
    coalesce(sum(greatest(p.amount_paid_cents - p.amount_refunded_cents, 0))
      filter (where p.livemode and p.paid_at is not null and p.status <> 'disputed'), 0)::numeric as net_all_time_cents,
    coalesce(sum(greatest(p.amount_paid_cents - p.amount_refunded_cents, 0))
      filter (where p.livemode and p.paid_at >= prm.now_at - interval '30 days' and p.status <> 'disputed'), 0)::numeric as net_30d_cents,
    coalesce(sum(greatest(p.amount_paid_cents - p.amount_refunded_cents, 0))
      filter (where p.livemode and p.status = 'disputed'), 0)::numeric as disputed_outstanding_cents,
    count(*) filter (
      where p.livemode and p.paid_at >= prm.now_at - interval '30 days'
        and p.status in ('paid', 'refunded', 'disputed')
    )::integer as paid_invoices_30d
  from public.monetization_payments p
  cross join params prm
),
live_campaigns as (
  select c.*
  from public.ad_campaigns c
  where c.livemode = true
),
campaign_totals as (
  select
    count(*)::integer as total_campaigns,
    count(*) filter (
      where c.status = 'active' and c.approved_at is not null
        and c.start_at <= prm.now_at and c.end_at > prm.now_at
    )::integer as active_campaigns,
    count(*) filter (where c.status = 'pending_approval')::integer as pending_approval_campaigns,
    coalesce(sum(c.spent_cents), 0)::numeric as click_spend_all_time_cents,
    coalesce(sum(c.funded_balance_cents), 0)::numeric as unspent_balance_cents
  from live_campaigns c
  cross join params prm
),
funding_totals as (
  select coalesce(sum(f.amount_cents), 0)::numeric as paid_funding_all_time_cents
  from public.ad_campaign_funding f
  join live_campaigns c on c.id = f.campaign_id
  where f.status = 'paid' and f.livemode = true
),
ad_activity_totals as (
  select
    count(*)::integer as clicks_all_time,
    count(*) filter (where a.created_at >= prm.now_at - interval '30 days')::integer as clicks_30d
  from public.ad_clicks a
  join live_campaigns c on c.id = a.campaign_id
  cross join params prm
),
ad_30d_totals as (
  select
    coalesce(sum(m.impressions_count), 0)::numeric as impressions_30d,
    coalesce(sum(m.spend_cents), 0)::numeric as click_spend_30d_cents
  from public.ad_campaign_daily_metrics m
  join live_campaigns c on c.id = m.campaign_id
  cross join params prm
  where m.metric_day >= prm.today_dublin - 29
    and m.metric_day <= prm.today_dublin
),
days as (
  select (prm.today_dublin - offsets.day_offset)::date as day
  from params prm
  cross join generate_series(0, 29) as offsets(day_offset)
),
subscription_daily as (
  select
    (p.paid_at at time zone 'Europe/Dublin')::date as day,
    coalesce(sum(greatest(p.amount_paid_cents - p.amount_refunded_cents, 0)), 0)::numeric as net_cents
  from public.monetization_payments p
  cross join params prm
  where p.livemode = true
    and p.paid_at >= (prm.today_dublin - 29)::timestamp at time zone 'Europe/Dublin'
    and p.status <> 'disputed'
  group by (p.paid_at at time zone 'Europe/Dublin')::date
),
ad_daily as (
  select
    m.metric_day as day,
    coalesce(sum(m.spend_cents), 0)::numeric as spend_cents
  from public.ad_campaign_daily_metrics m
  join live_campaigns c on c.id = m.campaign_id
  cross join params prm
  where m.metric_day >= prm.today_dublin - 29
    and m.metric_day <= prm.today_dublin
  group by m.metric_day
),
daily_totals as (
  select
    d.day,
    coalesce(s.net_cents, 0)::numeric as subscription_net_cents,
    coalesce(a.spend_cents, 0)::numeric as ad_spend_cents,
    (coalesce(s.net_cents, 0) + coalesce(a.spend_cents, 0))::numeric as total_recognized_cents
  from days d
  left join subscription_daily s on s.day = d.day
  left join ad_daily a on a.day = d.day
)
select jsonb_build_object(
  'available', true,
  'queriedAt', (select now_at from params),
  'currency', 'eur',
  'subscriptions', jsonb_build_object(
    'paidActive', (select paid_active from subscription_totals),
    'trialing', (select trialing from subscription_status_totals),
    'pastDue', (select past_due from subscription_status_totals),
    'mrrCents', (select mrr_cents from subscription_totals),
    'planBreakdown', coalesce((
      select jsonb_agg(jsonb_build_object(
        'planKey', plan_key,
        'activePaid', active_paid,
        'mrrCents', mrr_cents
      ) order by plan_key)
      from subscription_plan_breakdown
    ), '[]'::jsonb)
  ),
  'subscriptionPayments', jsonb_build_object(
    'netAllTimeCents', (select net_all_time_cents from payment_totals),
    'net30dCents', (select net_30d_cents from payment_totals),
    'grossAllTimeCents', (select gross_all_time_cents from payment_totals),
    'refundedAllTimeCents', (select refunded_all_time_cents from payment_totals),
    'disputedOutstandingCents', (select disputed_outstanding_cents from payment_totals),
    'paidInvoices30d', (select paid_invoices_30d from payment_totals)
  ),
  'advertising', jsonb_build_object(
    'totalCampaigns', (select total_campaigns from campaign_totals),
    'activeCampaigns', (select active_campaigns from campaign_totals),
    'pendingApprovalCampaigns', (select pending_approval_campaigns from campaign_totals),
    'clicksAllTime', (select clicks_all_time from ad_activity_totals),
    'clicks30d', (select clicks_30d from ad_activity_totals),
    'impressions30d', (select impressions_30d from ad_30d_totals),
    'paidFundingAllTimeCents', (select paid_funding_all_time_cents from funding_totals),
    'clickSpendAllTimeCents', (select click_spend_all_time_cents from campaign_totals),
    'clickSpend30dCents', (select click_spend_30d_cents from ad_30d_totals),
    'unspentBalanceCents', (select unspent_balance_cents from campaign_totals)
  ),
  'daily', coalesce((
    select jsonb_agg(jsonb_build_object(
      'day', day,
      'subscriptionNetCents', subscription_net_cents,
      'adSpendCents', ad_spend_cents,
      'totalRecognizedCents', total_recognized_cents
    ) order by day)
    from daily_totals
  ), '[]'::jsonb)
);
$function$;

revoke all on function public.get_freetrust_admin_monetization_summary() from public, anon, authenticated;
grant execute on function public.get_freetrust_admin_monetization_summary() to service_role;
