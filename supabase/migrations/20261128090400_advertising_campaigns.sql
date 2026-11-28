-- Migration 20261128090400: prepaid FreeTrust sponsored-content delivery, billing, and aggregate metrics.
-- Additive only. Browser roles never receive direct access to these tables.

create extension if not exists pgcrypto;

create table if not exists public.monetization_ad_settings (
  singleton_id smallint primary key default 1 check (singleton_id = 1),
  organic_posts_between_ads smallint not null default 5
    check (organic_posts_between_ads in (4, 5)),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

insert into public.monetization_ad_settings(singleton_id, organic_posts_between_ads)
values (1, 5)
on conflict (singleton_id) do nothing;

create table if not exists public.ad_campaigns (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null references auth.users(id) on delete restrict,
  owner_type text not null check (owner_type in ('personal', 'business', 'organisation')),
  owner_id uuid not null,
  -- Chosen by the server from the configured Stripe key at campaign creation.
  -- No default: callers must make the environment explicit.
  livemode boolean not null,
  campaign_name text not null check (char_length(btrim(campaign_name)) between 1 and 120),
  objective text not null check (objective in (
    'brand_awareness', 'promote_business', 'promote_service', 'promote_product',
    'generate_enquiries', 'marketplace_transactions', 'profile_visits'
  )),
  headline text not null check (char_length(btrim(headline)) between 1 and 120),
  description text not null check (char_length(btrim(description)) between 1 and 700),
  media_url text,
  media_type text check (media_type is null or media_type in ('image', 'video')),
  destination_url text,
  listing_id uuid references public.listings(id) on delete set null,
  targeting jsonb not null default '{}'::jsonb,
  start_at timestamptz not null,
  end_at timestamptz not null,
  daily_budget_cents integer not null check (daily_budget_cents > 0),
  lifetime_budget_cents integer not null check (lifetime_budget_cents > 0),
  cost_per_click_cents integer check (cost_per_click_cents is null or cost_per_click_cents > 0),
  funded_balance_cents integer not null default 0 check (funded_balance_cents >= 0),
  total_funded_cents integer not null default 0 check (total_funded_cents >= 0),
  spent_cents integer not null default 0 check (spent_cents >= 0),
  status text not null default 'draft' check (status in (
    'draft', 'pending_approval', 'active', 'paused', 'completed', 'rejected'
  )),
  pause_reason text,
  moderated_by uuid references auth.users(id) on delete set null,
  moderated_at timestamptz,
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  rejection_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ad_campaign_schedule_check check (end_at > start_at),
  constraint ad_campaign_lifetime_daily_check check (lifetime_budget_cents >= daily_budget_cents),
  constraint ad_campaign_destination_check check ((destination_url is null) <> (listing_id is null)),
  constraint ad_campaign_media_pair_check check (
    (media_url is null and media_type is null) or (media_url is not null and media_type is not null)
  )
);

create index if not exists ad_campaigns_delivery_idx
  on public.ad_campaigns(status, start_at, end_at, created_at);
create index if not exists ad_campaigns_owner_idx
  on public.ad_campaigns(owner_type, owner_id, created_at desc);

create table if not exists public.ad_campaign_funding (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.ad_campaigns(id) on delete restrict,
  funded_by uuid not null references auth.users(id) on delete restrict,
  amount_cents integer not null check (amount_cents > 0),
  currency text not null default 'eur' check (currency = 'eur'),
  livemode boolean not null,
  stripe_checkout_session_id text unique,
  stripe_payment_intent_id text,
  status text not null default 'pending'
    check (status in ('pending', 'paid', 'failed', 'reconciliation_required')),
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ad_campaign_funding_campaign_idx
  on public.ad_campaign_funding(campaign_id, created_at desc);

-- Campaigns are permanently bound to the Stripe environment selected when
-- they are created. A new campaign is required to move between test/live.
create or replace function public.prevent_ad_campaign_livemode_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.livemode is distinct from old.livemode then
    raise exception 'Campaign Stripe livemode is immutable';
  end if;
  return new;
end;
$$;

drop trigger if exists ad_campaign_livemode_immutable on public.ad_campaigns;
create trigger ad_campaign_livemode_immutable
before update of livemode on public.ad_campaigns
for each row execute function public.prevent_ad_campaign_livemode_change();

-- Funding intents cannot be moved between campaigns or Stripe modes. The
-- trigger also protects service-role writes that bypass the reservation RPC.
create or replace function public.enforce_ad_funding_campaign_livemode()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_campaign_livemode boolean;
begin
  if tg_op = 'UPDATE' and (
    new.campaign_id is distinct from old.campaign_id
    or new.livemode is distinct from old.livemode
  ) then
    raise exception 'Funding intent campaign and Stripe livemode are immutable';
  end if;

  select c.livemode into v_campaign_livemode
    from public.ad_campaigns c
   where c.id = new.campaign_id
   for update;
  if not found then
    raise exception 'Funding campaign not found';
  end if;
  if new.livemode is distinct from v_campaign_livemode then
    raise exception 'Funding livemode must match its campaign';
  end if;
  return new;
end;
$$;

drop trigger if exists ad_funding_campaign_livemode on public.ad_campaign_funding;
create trigger ad_funding_campaign_livemode
before insert or update of campaign_id, livemode on public.ad_campaign_funding
for each row execute function public.enforce_ad_funding_campaign_livemode();

create table if not exists public.ad_deliveries (
  delivery_token uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.ad_campaigns(id) on delete cascade,
  -- Random per-placement nonce; never derived from or linked to a viewer.
  slot_key uuid not null,
  delivered_at timestamptz not null default now(),
  unique (campaign_id, slot_key)
);
create index if not exists ad_deliveries_campaign_time_idx
  on public.ad_deliveries(campaign_id, delivered_at desc);

create table if not exists public.ad_impressions (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.ad_campaigns(id) on delete cascade,
  delivery_token uuid not null unique references public.ad_deliveries(delivery_token) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists ad_impressions_campaign_time_idx
  on public.ad_impressions(campaign_id, created_at desc);

create table if not exists public.ad_clicks (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.ad_campaigns(id) on delete cascade,
  delivery_token uuid not null unique references public.ad_deliveries(delivery_token) on delete cascade,
  click_day date not null default (timezone('Europe/Dublin', now()))::date,
  billable_cents integer not null check (billable_cents > 0),
  created_at timestamptz not null default now()
);
create index if not exists ad_clicks_campaign_time_idx
  on public.ad_clicks(campaign_id, created_at desc);

create table if not exists public.ad_campaign_daily_metrics (
  campaign_id uuid not null references public.ad_campaigns(id) on delete cascade,
  metric_day date not null,
  impressions_count integer not null default 0 check (impressions_count >= 0),
  clicks_count integer not null default 0 check (clicks_count >= 0),
  spend_cents integer not null default 0 check (spend_cents >= 0),
  updated_at timestamptz not null default now(),
  primary key (campaign_id, metric_day)
);

create table if not exists public.ad_campaign_reports (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.ad_campaigns(id) on delete cascade,
  reporter_id uuid references auth.users(id) on delete set null,
  reason text not null check (reason in ('misleading', 'unsafe', 'spam', 'privacy', 'other')),
  details text check (details is null or char_length(details) <= 1000),
  status text not null default 'open' check (status in ('open', 'reviewing', 'resolved', 'dismissed')),
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (campaign_id, reporter_id)
);

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'monetization_ad_settings', 'ad_campaigns', 'ad_campaign_funding',
    'ad_deliveries', 'ad_impressions', 'ad_clicks', 'ad_campaign_daily_metrics',
    'ad_campaign_reports'
  ] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from anon, authenticated', table_name);
    execute format('grant select, insert, update, delete on public.%I to service_role', table_name);
  end loop;
end $$;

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
  if v_campaign.livemode is distinct from p_livemode then
    raise exception 'Funding livemode must match the campaign Stripe environment';
  end if;
  if v_campaign.status in ('completed', 'rejected') then
    raise exception 'Campaign cannot be funded in its current state';
  end if;

  -- The campaign row lock serializes this check with every other reservation.
  -- Reuse one outstanding intent per funder/campaign so request retries cannot
  -- create parallel Checkout sessions or reserve the same budget repeatedly.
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
     and c.funded_balance_cents > 0
     and c.spent_cents < c.lifetime_budget_cents
     and coalesce((select m.spend_cents from public.ad_campaign_daily_metrics m
                    where m.campaign_id = c.id and m.metric_day = v_today), 0) < c.daily_budget_cents;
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

  -- A random per-placement nonce makes retries idempotent without identifying
  -- or correlating the viewer.
  select delivery_token into v_delivery_token
    from public.ad_deliveries
   where campaign_id = p_campaign_id and slot_key = p_slot_key;
  if found then return v_delivery_token; end if;

  if v_campaign.status <> 'active' or v_campaign.approved_at is null
     or v_campaign.start_at > now() or v_campaign.end_at <= now()
     or v_campaign.funded_balance_cents <= 0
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
     or v_campaign.start_at > now() or v_campaign.end_at <= now()
     or v_campaign.funded_balance_cents <= 0
     or v_campaign.spent_cents >= v_campaign.lifetime_budget_cents then
    return false;
  end if;

  insert into public.ad_impressions(campaign_id, delivery_token)
  values (v_campaign.id, p_delivery_token)
  on conflict (delivery_token) do nothing
  returning id into v_inserted;
  if v_inserted is null then return false; end if;

  insert into public.ad_campaign_daily_metrics(
    campaign_id, metric_day, impressions_count, clicks_count, spend_cents, updated_at
  ) values (
    v_campaign.id, v_today, 1, 0, 0, now()
  )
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
  if not exists (
    select 1 from public.ad_impressions
     where delivery_token = p_delivery_token
  ) then
    return jsonb_build_object('accepted', false, 'reason', 'impression_required');
  end if;

  select * into v_campaign from public.ad_campaigns where id = v_delivery.campaign_id for update;
  if not found or v_campaign.status <> 'active' or v_campaign.approved_at is null
     or v_campaign.start_at > now() or v_campaign.end_at <= now() then
    return jsonb_build_object('accepted', false, 'reason', 'campaign_inactive');
  end if;
  v_cents := v_campaign.cost_per_click_cents;
  if v_cents is null or v_cents <= 0 then
    return jsonb_build_object('accepted', false, 'reason', 'campaign_price_unset');
  end if;

  if exists (
    select 1 from public.ad_clicks
     where delivery_token = p_delivery_token
  ) then
    return jsonb_build_object('accepted', false, 'reason', 'duplicate_click');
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
  ) values (
    v_campaign.id, v_today, 0, 1, v_cents, now()
  )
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

create or replace function public.prune_freetrust_ad_tracking()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_pruned integer := 0;
  v_count integer := 0;
begin
  -- Keep click accounting rows and their delivery link; discard old
  -- non-accounting impression rows after 90 days.
  delete from public.ad_impressions i
   where i.created_at < now() - interval '90 days'
     and not exists (select 1 from public.ad_clicks c where c.delivery_token = i.delivery_token);
  get diagnostics v_count = row_count;
  v_pruned := v_pruned + v_count;

  delete from public.ad_deliveries d
   where d.delivered_at < now() - interval '90 days'
     and not exists (select 1 from public.ad_clicks c where c.delivery_token = d.delivery_token);
  get diagnostics v_count = row_count;
  v_pruned := v_pruned + v_count;

  return v_pruned;
end;
$$;

revoke all on function public.reserve_ad_campaign_funding(uuid, uuid, integer, boolean) from public, anon, authenticated;
revoke all on function public.settle_ad_campaign_funding(uuid, text, text, integer, text, boolean) from public, anon, authenticated;
revoke all on function public.resume_eligible_ad_campaigns() from public, anon, authenticated;
revoke all on function public.create_ad_delivery(uuid, uuid) from public, anon, authenticated;
revoke all on function public.record_ad_impression(uuid) from public, anon, authenticated;
revoke all on function public.record_ad_click(uuid) from public, anon, authenticated;
revoke all on function public.prune_freetrust_ad_tracking() from public, anon, authenticated;

grant execute on function public.reserve_ad_campaign_funding(uuid, uuid, integer, boolean) to service_role;
grant execute on function public.settle_ad_campaign_funding(uuid, text, text, integer, text, boolean) to service_role;
grant execute on function public.resume_eligible_ad_campaigns() to service_role;
grant execute on function public.create_ad_delivery(uuid, uuid) to service_role;
grant execute on function public.record_ad_impression(uuid) to service_role;
grant execute on function public.record_ad_click(uuid) to service_role;
grant execute on function public.prune_freetrust_ad_tracking() to service_role;
