-- Migration 20261128090700: admin-authored FreeTrust ads are zero-charge placements.
-- This migration is additive to 20261128090400_advertising_campaigns and must be
-- reviewed/applied explicitly; it is not bundled with unrelated local migrations.

begin;

alter table public.ad_campaigns
  add column if not exists billing_mode text not null default 'prepaid';

alter table public.ad_campaigns
  drop constraint if exists ad_campaigns_billing_mode_check,
  drop constraint if exists ad_campaign_billing_mode_check,
  drop constraint if exists ad_campaigns_daily_budget_cents_check,
  drop constraint if exists ad_campaigns_lifetime_budget_cents_check;

alter table public.ad_campaigns
  alter column livemode drop not null;

alter table public.ad_campaigns
  add constraint ad_campaigns_billing_mode_check
    check (billing_mode in ('prepaid', 'admin_free')),
  add constraint ad_campaigns_billing_contract_check
    check (
      (
        billing_mode = 'prepaid'
        and livemode is not null
        and daily_budget_cents > 0
        and lifetime_budget_cents > 0
      )
      or
      (
        billing_mode = 'admin_free'
        and livemode is null
        and owner_type = 'personal'
        and owner_id = created_by
        and daily_budget_cents = 0
        and lifetime_budget_cents = 0
        and cost_per_click_cents is null
        and funded_balance_cents = 0
        and total_funded_cents = 0
        and spent_cents = 0
      )
    );

alter table public.ad_clicks
  drop constraint if exists ad_clicks_billable_cents_check;
alter table public.ad_clicks
  add constraint ad_clicks_billable_cents_nonnegative_check check (billable_cents >= 0);

create or replace function public.prevent_ad_campaign_billing_mode_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.billing_mode is distinct from old.billing_mode then
    raise exception 'Campaign billing mode is immutable';
  end if;
  return new;
end;
$$;

drop trigger if exists ad_campaign_billing_mode_immutable on public.ad_campaigns;
create trigger ad_campaign_billing_mode_immutable
before update of billing_mode on public.ad_campaigns
for each row execute function public.prevent_ad_campaign_billing_mode_change();

create or replace function public.reserve_ad_campaign_funding(
  p_campaign_id uuid,
  p_funded_by uuid,
  p_amount_cents integer,
  p_livemode boolean
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_campaign public.ad_campaigns%rowtype;
  v_pending_cents integer;
  v_funding_id uuid;
  v_existing_amount integer;
begin
  if p_campaign_id is null or p_funded_by is null or p_amount_cents is null or p_amount_cents < 100 then
    raise exception 'Campaign funding must be at least EUR 1.00';
  end if;
  if p_livemode is null then
    raise exception 'Campaign funding Stripe livemode is required';
  end if;

  select * into v_campaign from public.ad_campaigns where id = p_campaign_id for update;
  if not found then raise exception 'Campaign not found'; end if;
  if v_campaign.billing_mode <> 'prepaid' then
    raise exception 'Admin-free placements cannot use paid campaign funding';
  end if;
  if v_campaign.livemode is distinct from p_livemode then
    raise exception 'Funding livemode must match the campaign Stripe environment';
  end if;
  if v_campaign.status in ('completed', 'rejected') then
    raise exception 'Campaign cannot be funded in its current state';
  end if;

  select id, amount_cents into v_funding_id, v_existing_amount
    from public.ad_campaign_funding
   where campaign_id = p_campaign_id
     and funded_by = p_funded_by
     and status = 'pending'
   order by created_at desc
   limit 1
   for update;
  if found then
    if v_existing_amount <> p_amount_cents then
      raise exception 'A funding Checkout is already pending for a different amount';
    end if;
    if exists (
      select 1 from public.ad_campaign_funding
       where id = v_funding_id and livemode is distinct from p_livemode
    ) then
      raise exception 'Pending funding intent Stripe livemode does not match';
    end if;
    return v_funding_id;
  end if;

  select coalesce(sum(amount_cents), 0)::integer into v_pending_cents
    from public.ad_campaign_funding
   where campaign_id = p_campaign_id and status = 'pending';
  if v_campaign.spent_cents + v_campaign.funded_balance_cents + v_pending_cents + p_amount_cents
     > v_campaign.lifetime_budget_cents then
    raise exception 'Funding exceeds the remaining campaign lifetime budget';
  end if;

  insert into public.ad_campaign_funding(campaign_id, funded_by, amount_cents, currency, livemode, status)
  values (p_campaign_id, p_funded_by, p_amount_cents, 'eur', p_livemode, 'pending')
  returning id into v_funding_id;
  return v_funding_id;
end;
$$;

create or replace function public.settle_ad_campaign_funding(
  p_funding_id uuid,
  p_stripe_session_id text,
  p_payment_intent_id text,
  p_amount_cents integer,
  p_currency text,
  p_livemode boolean
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_funding public.ad_campaign_funding%rowtype;
  v_campaign public.ad_campaigns%rowtype;
  v_pending_cents integer;
  v_today date := (timezone('Europe/Dublin', now()))::date;
begin
  select * into v_funding from public.ad_campaign_funding where id = p_funding_id for update;
  if not found then raise exception 'Funding intent not found'; end if;
  select * into v_campaign from public.ad_campaigns where id = v_funding.campaign_id for update;
  if not found then raise exception 'Campaign not found'; end if;

  if v_campaign.billing_mode <> 'prepaid' then
    if v_funding.status = 'pending' then
      update public.ad_campaign_funding
         set status = 'reconciliation_required', updated_at = now()
       where id = p_funding_id;
      return false;
    end if;
    raise exception 'Admin-free placements cannot settle paid funding';
  end if;

  if p_livemode is null or v_funding.livemode is distinct from p_livemode then
    if v_funding.status = 'pending' then
      update public.ad_campaign_funding
         set status = 'reconciliation_required', updated_at = now()
       where id = p_funding_id;
      return false;
    end if;
    raise exception 'Stripe Checkout livemode does not match funding intent';
  end if;
  if v_campaign.livemode is distinct from v_funding.livemode then
    if v_funding.status = 'pending' then
      update public.ad_campaign_funding
         set status = 'reconciliation_required', updated_at = now()
       where id = p_funding_id;
      return false;
    end if;
    raise exception 'Campaign Stripe livemode does not match funding intent';
  end if;

  if v_funding.status = 'paid' then
    if v_funding.stripe_checkout_session_id = p_stripe_session_id
       and v_funding.amount_cents = p_amount_cents
       and v_funding.stripe_payment_intent_id is not distinct from p_payment_intent_id
       and v_funding.livemode = p_livemode
       and lower(coalesce(p_currency, '')) = 'eur' then
      return false;
    end if;
    raise exception 'Funding intent was already settled by a different payment';
  end if;

  if v_funding.status <> 'pending'
     or v_funding.amount_cents <> p_amount_cents
     or lower(coalesce(p_currency, '')) <> 'eur'
     or p_stripe_session_id is null then
    update public.ad_campaign_funding
       set status = 'reconciliation_required', updated_at = now()
     where id = p_funding_id;
    return false;
  end if;
  if v_funding.stripe_checkout_session_id is null
     or v_funding.stripe_checkout_session_id <> p_stripe_session_id then
    update public.ad_campaign_funding
       set status = 'reconciliation_required', updated_at = now()
     where id = p_funding_id;
    return false;
  end if;

  select coalesce(sum(amount_cents), 0)::integer into v_pending_cents
    from public.ad_campaign_funding
   where campaign_id = v_campaign.id and status = 'pending' and id <> p_funding_id;
  if v_campaign.spent_cents + v_campaign.funded_balance_cents + v_pending_cents + p_amount_cents
     > v_campaign.lifetime_budget_cents then
    update public.ad_campaign_funding
       set status = 'reconciliation_required', updated_at = now()
     where id = p_funding_id;
    return false;
  end if;

  update public.ad_campaign_funding
     set status = 'paid', stripe_checkout_session_id = p_stripe_session_id,
         stripe_payment_intent_id = p_payment_intent_id, paid_at = now(), updated_at = now()
   where id = p_funding_id;

  update public.ad_campaigns c
     set funded_balance_cents = c.funded_balance_cents + p_amount_cents,
         total_funded_cents = c.total_funded_cents + p_amount_cents,
         status = case
           when c.approved_at is not null and c.status = 'paused'
             and c.pause_reason in ('awaiting_funds', 'funds_exhausted')
             and c.start_at <= now() and c.end_at > now()
             and c.spent_cents < c.lifetime_budget_cents
             and coalesce((select spend_cents from public.ad_campaign_daily_metrics
                            where campaign_id = c.id and metric_day = v_today), 0) < c.daily_budget_cents
             then 'active'
           else c.status
         end,
         pause_reason = case
           when c.approved_at is not null and c.status = 'paused'
             and c.pause_reason in ('awaiting_funds', 'funds_exhausted')
             and c.start_at <= now() and c.end_at > now()
             and c.spent_cents < c.lifetime_budget_cents
             and coalesce((select spend_cents from public.ad_campaign_daily_metrics
                            where campaign_id = c.id and metric_day = v_today), 0) < c.daily_budget_cents
             then null
           else c.pause_reason
         end,
         updated_at = now()
   where c.id = v_campaign.id;
  return true;
end;
$$;

create or replace function public.resume_eligible_ad_campaigns()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_today date := (timezone('Europe/Dublin', now()))::date;
  v_updated integer;
begin
  update public.ad_campaigns c
     set status = 'active', pause_reason = null, updated_at = now()
   where c.status = 'paused'
     and c.approved_at is not null
     and c.pause_reason in ('daily_budget_exhausted', 'scheduled')
     and c.start_at <= now()
     and c.end_at > now()
     and (
       c.billing_mode = 'admin_free'
       or (
         c.billing_mode = 'prepaid'
         and c.funded_balance_cents > 0
         and c.spent_cents < c.lifetime_budget_cents
         and coalesce((select m.spend_cents from public.ad_campaign_daily_metrics m
                        where m.campaign_id = c.id and m.metric_day = v_today), 0) < c.daily_budget_cents
       )
     );
  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

create or replace function public.create_ad_delivery(
  p_campaign_id uuid,
  p_slot_key uuid
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_campaign public.ad_campaigns%rowtype;
  v_delivery_token uuid;
  v_today date := (timezone('Europe/Dublin', now()))::date;
  v_today_spend integer;
begin
  if p_campaign_id is null or p_slot_key is null then
    raise exception 'Invalid ad delivery request';
  end if;

  select * into v_campaign from public.ad_campaigns where id = p_campaign_id for update;
  if not found then return null; end if;

  select delivery_token into v_delivery_token
    from public.ad_deliveries
   where campaign_id = p_campaign_id and slot_key = p_slot_key;
  if found then return v_delivery_token; end if;

  if v_campaign.status <> 'active' or v_campaign.approved_at is null
     or v_campaign.start_at > now() or v_campaign.end_at <= now() then
    return null;
  end if;

  if v_campaign.billing_mode = 'prepaid' then
    if v_campaign.funded_balance_cents <= 0
       or v_campaign.spent_cents >= v_campaign.lifetime_budget_cents
       or v_campaign.cost_per_click_cents is null or v_campaign.cost_per_click_cents <= 0 then
      return null;
    end if;
    select coalesce(spend_cents, 0)::integer into v_today_spend
      from public.ad_campaign_daily_metrics
     where campaign_id = p_campaign_id and metric_day = v_today;
    v_today_spend := coalesce(v_today_spend, 0);
    if v_today_spend + v_campaign.cost_per_click_cents > v_campaign.daily_budget_cents then
      update public.ad_campaigns
         set status = 'paused', pause_reason = 'daily_budget_exhausted', updated_at = now()
       where id = p_campaign_id;
      return null;
    end if;
  elsif v_campaign.billing_mode <> 'admin_free' then
    return null;
  end if;

  insert into public.ad_deliveries(campaign_id, slot_key)
  values (p_campaign_id, p_slot_key)
  returning delivery_token into v_delivery_token;
  return v_delivery_token;
end;
$$;

create or replace function public.record_ad_impression(p_delivery_token uuid) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_delivery public.ad_deliveries%rowtype;
  v_campaign public.ad_campaigns%rowtype;
  v_inserted uuid;
  v_today date := (timezone('Europe/Dublin', now()))::date;
begin
  select * into v_delivery from public.ad_deliveries where delivery_token = p_delivery_token;
  if not found then return false; end if;

  select * into v_campaign from public.ad_campaigns where id = v_delivery.campaign_id for update;
  if not found or v_campaign.status <> 'active' or v_campaign.approved_at is null
     or v_campaign.start_at > now() or v_campaign.end_at <= now() then
    return false;
  end if;
  if v_campaign.billing_mode = 'prepaid'
     and (v_campaign.funded_balance_cents <= 0 or v_campaign.spent_cents >= v_campaign.lifetime_budget_cents) then
    return false;
  end if;
  if v_campaign.billing_mode not in ('prepaid', 'admin_free') then return false; end if;

  insert into public.ad_impressions(campaign_id, delivery_token)
  values (v_campaign.id, p_delivery_token)
  on conflict (delivery_token) do nothing
  returning id into v_inserted;
  if v_inserted is null then return false; end if;

  insert into public.ad_campaign_daily_metrics(
    campaign_id, metric_day, impressions_count, clicks_count, spend_cents, updated_at
  ) values (v_campaign.id, v_today, 1, 0, 0, now())
  on conflict (campaign_id, metric_day) do update
    set impressions_count = public.ad_campaign_daily_metrics.impressions_count + 1,
        updated_at = now();
  return true;
end;
$$;

create or replace function public.record_ad_click(p_delivery_token uuid) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_delivery public.ad_deliveries%rowtype;
  v_campaign public.ad_campaigns%rowtype;
  v_today date := (timezone('Europe/Dublin', now()))::date;
  v_cents integer;
  v_today_spend integer;
  v_inserted uuid;
  v_pause_reason text;
begin
  select * into v_delivery from public.ad_deliveries where delivery_token = p_delivery_token;
  if not found then
    return jsonb_build_object('accepted', false, 'reason', 'invalid_delivery');
  end if;
  if not exists (select 1 from public.ad_impressions where delivery_token = p_delivery_token) then
    return jsonb_build_object('accepted', false, 'reason', 'impression_required');
  end if;

  select * into v_campaign from public.ad_campaigns where id = v_delivery.campaign_id for update;
  if not found or v_campaign.status <> 'active' or v_campaign.approved_at is null
     or v_campaign.start_at > now() or v_campaign.end_at <= now() then
    return jsonb_build_object('accepted', false, 'reason', 'campaign_inactive');
  end if;
  if v_campaign.billing_mode not in ('prepaid', 'admin_free') then
    return jsonb_build_object('accepted', false, 'reason', 'campaign_inactive');
  end if;
  if exists (select 1 from public.ad_clicks where delivery_token = p_delivery_token) then
    return jsonb_build_object('accepted', false, 'reason', 'duplicate_click');
  end if;

  if v_campaign.billing_mode = 'admin_free' then
    insert into public.ad_clicks(campaign_id, delivery_token, click_day, billable_cents)
    values (v_campaign.id, p_delivery_token, v_today, 0)
    on conflict do nothing
    returning id into v_inserted;
    if v_inserted is null then
      return jsonb_build_object('accepted', false, 'reason', 'duplicate_click');
    end if;

    insert into public.ad_campaign_daily_metrics(
      campaign_id, metric_day, impressions_count, clicks_count, spend_cents, updated_at
    ) values (v_campaign.id, v_today, 0, 1, 0, now())
    on conflict (campaign_id, metric_day) do update
      set clicks_count = public.ad_campaign_daily_metrics.clicks_count + 1,
          updated_at = now();
    return jsonb_build_object('accepted', true, 'charged_cents', 0, 'remaining_cents', 0);
  end if;

  v_cents := v_campaign.cost_per_click_cents;
  if v_cents is null or v_cents <= 0 then
    return jsonb_build_object('accepted', false, 'reason', 'campaign_price_unset');
  end if;

  select coalesce(spend_cents, 0)::integer into v_today_spend
    from public.ad_campaign_daily_metrics
   where campaign_id = v_campaign.id and metric_day = v_today;
  v_today_spend := coalesce(v_today_spend, 0);

  if v_campaign.funded_balance_cents < v_cents then
    v_pause_reason := 'funds_exhausted';
  elsif v_campaign.spent_cents + v_cents > v_campaign.lifetime_budget_cents then
    v_pause_reason := 'lifetime_budget_exhausted';
  elsif v_today_spend + v_cents > v_campaign.daily_budget_cents then
    v_pause_reason := 'daily_budget_exhausted';
  end if;
  if v_pause_reason is not null then
    update public.ad_campaigns
       set status = case when v_pause_reason = 'lifetime_budget_exhausted' then 'completed' else 'paused' end,
           pause_reason = v_pause_reason,
           updated_at = now()
     where id = v_campaign.id;
    return jsonb_build_object('accepted', false, 'reason', v_pause_reason);
  end if;

  insert into public.ad_clicks(campaign_id, delivery_token, click_day, billable_cents)
  values (v_campaign.id, p_delivery_token, v_today, v_cents)
  on conflict do nothing
  returning id into v_inserted;
  if v_inserted is null then
    return jsonb_build_object('accepted', false, 'reason', 'duplicate_click');
  end if;

  insert into public.ad_campaign_daily_metrics(
    campaign_id, metric_day, impressions_count, clicks_count, spend_cents, updated_at
  ) values (v_campaign.id, v_today, 0, 1, v_cents, now())
  on conflict (campaign_id, metric_day) do update
    set clicks_count = public.ad_campaign_daily_metrics.clicks_count + 1,
        spend_cents = public.ad_campaign_daily_metrics.spend_cents + v_cents,
        updated_at = now();

  update public.ad_campaigns c
     set funded_balance_cents = c.funded_balance_cents - v_cents,
         spent_cents = c.spent_cents + v_cents,
         status = case
           when c.spent_cents + v_cents >= c.lifetime_budget_cents then 'completed'
           when c.funded_balance_cents - v_cents <= 0 then 'paused'
           when v_today_spend + v_cents >= c.daily_budget_cents then 'paused'
           else c.status
         end,
         pause_reason = case
           when c.spent_cents + v_cents >= c.lifetime_budget_cents then 'lifetime_budget_exhausted'
           when c.funded_balance_cents - v_cents <= 0 then 'funds_exhausted'
           when v_today_spend + v_cents >= c.daily_budget_cents then 'daily_budget_exhausted'
           else c.pause_reason
         end,
         updated_at = now()
   where c.id = v_campaign.id
  returning c.funded_balance_cents into v_cents;

  return jsonb_build_object(
    'accepted', true,
    'charged_cents', v_campaign.cost_per_click_cents,
    'remaining_cents', v_cents
  );
end;
$$;

commit;
