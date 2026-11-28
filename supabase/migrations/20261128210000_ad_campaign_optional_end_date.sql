-- Allow advertiser campaigns to have no scheduled end. A NULL end_at means
-- delivery continues until the owner/admin pauses it or its budget is spent.
-- Admin-authored placements still require an explicit end in their API.

begin;

alter table public.ad_campaigns
  alter column end_at drop not null;

alter table public.ad_campaigns
  drop constraint if exists ad_campaign_schedule_check;

alter table public.ad_campaigns
  add constraint ad_campaign_schedule_check
  check (end_at is null or end_at > start_at);

comment on column public.ad_campaigns.end_at is
  'Nullable scheduled campaign end; NULL means no scheduled end.';

create or replace function public.guard_ad_campaign_publication_details()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status not in ('pending_approval', 'active') and new.approved_at is null then
    return new;
  end if;

  if nullif(btrim(new.campaign_name), '') is null
     or char_length(btrim(new.campaign_name)) > 120
     or new.objective not in (
       'brand_awareness', 'promote_business', 'promote_service', 'promote_product',
       'generate_enquiries', 'marketplace_transactions', 'profile_visits'
     )
     or nullif(btrim(new.headline), '') is null or char_length(btrim(new.headline)) > 120
     or nullif(btrim(new.description), '') is null or char_length(btrim(new.description)) > 700
     or new.start_at is null
     or (new.end_at is not null and new.end_at <= new.start_at)
     or (new.end_at is not null and new.end_at <= now())
     or ((new.destination_url is null) = (new.listing_id is null)) then
    raise exception 'Campaign is missing required details or has an invalid schedule/destination';
  end if;

  if new.destination_url is not null and not (
    (new.destination_url ~ '^https://[^/@[:space:]]+([/?#][^[:space:]]*)?$')
    or (left(new.destination_url, 1) = '/' and left(new.destination_url, 2) <> '//'
        and new.destination_url !~ '[[:space:]\\]')
  ) then
    raise exception 'Campaign destination must be a safe HTTPS URL or same-site path';
  end if;

  if new.listing_id is not null and not exists (
    select 1 from public.listings l
     where l.id = new.listing_id
       and l.status = 'active'
       and (
         (new.owner_type = 'personal' and l.seller_id = new.owner_id)
         or (new.owner_type = 'business' and l.business_id = new.owner_id)
         or (new.owner_type = 'organisation' and l.organisation_id = new.owner_id)
       )
  ) then
    raise exception 'Campaign listing must be active and owned by its campaign account';
  end if;

  if new.billing_mode = 'prepaid'
     and (new.daily_budget_cents <= 0 or new.lifetime_budget_cents < new.daily_budget_cents) then
    raise exception 'Paid campaigns require valid positive budgets before publication';
  end if;
  if new.billing_mode = 'admin_free'
     and (new.daily_budget_cents <> 0 or new.lifetime_budget_cents <> 0) then
    raise exception 'Admin-free campaigns must remain zero budget';
  end if;
  if new.status = 'active' and (
    new.approved_at is null
    or new.start_at > now()
    or (new.end_at is not null and new.end_at <= now())
  ) then
    raise exception 'Only approved, currently scheduled campaigns can be active';
  end if;
  return new;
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
             and c.start_at <= now() and (c.end_at is null or c.end_at > now())
             and c.spent_cents < c.lifetime_budget_cents
             and coalesce((select spend_cents from public.ad_campaign_daily_metrics
                            where campaign_id = c.id and metric_day = v_today), 0) < c.daily_budget_cents
             then 'active'
           else c.status
         end,
         pause_reason = case
           when c.approved_at is not null and c.status = 'paused'
             and c.pause_reason in ('awaiting_funds', 'funds_exhausted')
             and c.start_at <= now() and (c.end_at is null or c.end_at > now())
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
     and (c.end_at is null or c.end_at > now())
     and (c.end_at is null or c.end_at > c.start_at)
     and nullif(btrim(c.campaign_name), '') is not null
     and c.objective in (
       'brand_awareness', 'promote_business', 'promote_service', 'promote_product',
       'generate_enquiries', 'marketplace_transactions', 'profile_visits'
     )
     and nullif(btrim(c.headline), '') is not null
     and nullif(btrim(c.description), '') is not null
      and (
        (
          c.billing_mode = 'admin_free'
          and c.daily_budget_cents = 0
          and c.lifetime_budget_cents = 0
          and c.cost_per_click_cents is null
          and c.funded_balance_cents = 0
          and c.total_funded_cents = 0
          and c.spent_cents = 0
        )
        or (
          c.billing_mode = 'prepaid'
          and c.daily_budget_cents > 0
          and c.lifetime_budget_cents >= c.daily_budget_cents
          and c.cost_per_click_cents > 0
          and c.funded_balance_cents > 0
          and c.spent_cents < c.lifetime_budget_cents
        )
      )
     and (
       (c.destination_url is not null and c.listing_id is null
        and c.destination_url ~ '^https://[^/@[:space:]]+([/?#][^[:space:]]*)?$')
       or (c.listing_id is not null and c.destination_url is null and exists (
         select 1 from public.listings l
          where l.id = c.listing_id and l.status = 'active'
            and ((c.owner_type = 'personal' and l.seller_id = c.owner_id)
              or (c.owner_type = 'business' and l.business_id = c.owner_id)
              or (c.owner_type = 'organisation' and l.organisation_id = c.owner_id))
       ))
      )
     and (
       c.ad_media_storage_path is null
       or exists (
         select 1 from public.ad_campaign_media_uploads u
          where u.storage_path = c.ad_media_storage_path
            and u.uploaded_by = c.created_by
            and u.upload_state = 'ready'
            and u.cleanup_claimed_at is null
       )
     )
      and (
        c.billing_mode = 'admin_free'
        or coalesce((select m.spend_cents from public.ad_campaign_daily_metrics m
                      where m.campaign_id = c.id and m.metric_day = v_today), 0) < c.daily_budget_cents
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
     or v_campaign.start_at > now()
     or (v_campaign.end_at is not null and v_campaign.end_at <= now()) then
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
     or v_campaign.start_at > now()
     or (v_campaign.end_at is not null and v_campaign.end_at <= now()) then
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
     or v_campaign.start_at > now()
     or (v_campaign.end_at is not null and v_campaign.end_at <= now()) then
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

revoke all on function public.guard_ad_campaign_publication_details() from public, anon, authenticated;
revoke all on function public.settle_ad_campaign_funding(uuid, text, text, integer, text, boolean) from public, anon, authenticated;
revoke all on function public.resume_eligible_ad_campaigns() from public, anon, authenticated;
revoke all on function public.create_ad_delivery(uuid, uuid) from public, anon, authenticated;
revoke all on function public.record_ad_impression(uuid) from public, anon, authenticated;
revoke all on function public.record_ad_click(uuid) from public, anon, authenticated;

grant execute on function public.guard_ad_campaign_publication_details() to service_role;
grant execute on function public.settle_ad_campaign_funding(uuid, text, text, integer, text, boolean) to service_role;
grant execute on function public.resume_eligible_ad_campaigns() to service_role;
grant execute on function public.create_ad_delivery(uuid, uuid) to service_role;
grant execute on function public.record_ad_impression(uuid) to service_role;
grant execute on function public.record_ad_click(uuid) to service_role;

commit;
