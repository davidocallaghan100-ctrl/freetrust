-- Privacy-safe, opt-in profile visitor history.
-- Identifiable visitor rows are retained for 90 days only; daily aggregates
-- contain counts without visitor identifiers and are retained longer.

create extension if not exists pgcrypto;

create table if not exists public.profile_view_events (
  id uuid primary key default gen_random_uuid(),
  owner_type text not null check (owner_type in ('personal', 'business', 'organisation')),
  owner_id uuid not null,
  view_token uuid not null,
  visitor_id uuid null references auth.users(id) on delete set null,
  viewed_at timestamptz not null default now(),
  constraint profile_view_events_owner_token_key unique (owner_type, owner_id, view_token),
  constraint profile_view_events_no_self_view check (visitor_id is null or owner_id <> visitor_id)
);

create index if not exists profile_view_events_owner_viewed_idx
  on public.profile_view_events (owner_type, owner_id, viewed_at desc);

create index if not exists profile_view_events_identified_visitor_idx
  on public.profile_view_events (owner_type, owner_id, visitor_id, viewed_at desc)
  where visitor_id is not null;

create table if not exists public.profile_view_daily_aggregates (
  owner_type text not null check (owner_type in ('personal', 'business', 'organisation')),
  owner_id uuid not null,
  view_date date not null,
  total_views bigint not null default 0 check (total_views >= 0),
  identified_views bigint not null default 0 check (identified_views >= 0 and identified_views <= total_views),
  updated_at timestamptz not null default now(),
  primary key (owner_type, owner_id, view_date)
);

create index if not exists profile_view_daily_aggregates_owner_date_idx
  on public.profile_view_daily_aggregates (owner_type, owner_id, view_date desc);

-- Preserve existing profile-view totals as non-identifying daily aggregates.
-- These historical actor IDs were collected before an explicit visitor opt-in
-- existed, so they are not eligible for named visitor history.
insert into public.profile_view_daily_aggregates (
  owner_type, owner_id, view_date, total_views, identified_views
)
select
  'personal',
  ae.user_id,
  (ae.created_at at time zone 'UTC')::date,
  count(*)::bigint,
  -- No pre-consent actor is treated as an identified view.
  0::bigint
from public.analytics_events ae
where ae.event_type = 'profile_view'
group by ae.user_id, (ae.created_at at time zone 'UTC')::date
on conflict (owner_type, owner_id, view_date) do nothing;

update public.analytics_events
set actor_id = null
where event_type = 'profile_view'
  and actor_id is not null;

alter table public.profile_view_events enable row level security;
alter table public.profile_view_daily_aggregates enable row level security;

revoke all on public.profile_view_events from public, anon, authenticated;
revoke all on public.profile_view_daily_aggregates from public, anon, authenticated;
grant all on public.profile_view_events to service_role;
grant all on public.profile_view_daily_aggregates to service_role;

-- Revoke table-wide analytics reads, then allow only non-identity columns to
-- authenticated clients. The owner-scoped RLS policy remains in force.
revoke all on public.analytics_events from anon, authenticated;
grant select (id, user_id, event_type, entity_type, entity_id, metadata, created_at)
  on public.analytics_events to authenticated;

create or replace function public.record_profile_view_event(
  p_owner_type text,
  p_owner_id uuid,
  p_view_token uuid,
  p_visitor_id uuid default null
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner_privacy jsonb;
  v_visitor_privacy jsonb;
  v_safe_visitor_id uuid := p_visitor_id;
  v_inserted_id uuid;
  v_view_date date := (now() at time zone 'UTC')::date;
begin
  if p_owner_type not in ('personal', 'business', 'organisation')
     or p_owner_id is null
     or p_view_token is null then
    raise exception 'Invalid profile view target';
  end if;

  if p_owner_type = 'personal' then
    select privacy_settings into v_owner_privacy
    from public.profiles
    where id = p_owner_id and deleted_at is null;

    if not found then
      raise exception 'Profile view target not found';
    end if;

    if coalesce(v_owner_privacy ->> 'profile_visibility', 'public') <> 'public' then
      raise exception 'Profile view target is not public';
    end if;
  elsif p_owner_type = 'business' then
    if not exists (select 1 from public.businesses where id = p_owner_id) then
      raise exception 'Business view target not found';
    end if;
  elsif p_owner_type = 'organisation' then
    if not exists (select 1 from public.organisations where id = p_owner_id) then
      raise exception 'Organisation view target not found';
    end if;
  end if;

  -- Identity is opt-in. Missing/invalid preferences remain anonymous. A
  -- private or deleted visitor profile is never attached to a view event.
  if v_safe_visitor_id is not null then
    if v_safe_visitor_id = p_owner_id then
      v_safe_visitor_id := null;
    else
      select privacy_settings into v_visitor_privacy
      from public.profiles
      where id = v_safe_visitor_id and deleted_at is null;

      if not found
         or coalesce(v_visitor_privacy ->> 'anonymous_profile_views', 'true') <> 'false'
         or coalesce(v_visitor_privacy ->> 'profile_visibility', 'public') <> 'public' then
        v_safe_visitor_id := null;
      end if;
    end if;
  end if;

  insert into public.profile_view_events (
    owner_type, owner_id, view_token, visitor_id, viewed_at
  ) values (
    p_owner_type, p_owner_id, p_view_token, v_safe_visitor_id, now()
  )
  on conflict (owner_type, owner_id, view_token) do nothing
  returning id into v_inserted_id;

  if v_inserted_id is null then
    return false;
  end if;

  insert into public.profile_view_daily_aggregates (
    owner_type, owner_id, view_date, total_views, identified_views, updated_at
  ) values (
    p_owner_type, p_owner_id, v_view_date, 1,
    case when v_safe_visitor_id is null then 0 else 1 end,
    now()
  )
  on conflict (owner_type, owner_id, view_date) do update
    set total_views = public.profile_view_daily_aggregates.total_views + 1,
        identified_views = public.profile_view_daily_aggregates.identified_views
          + case when v_safe_visitor_id is null then 0 else 1 end,
        updated_at = now();

  -- Keep the existing personal analytics dashboard backed by its established
  -- event table; no raw visitor ID is exposed to browser clients.
  if p_owner_type = 'personal' then
    insert into public.analytics_events (
      user_id, actor_id, event_type, entity_type, entity_id, metadata
    ) values (
      p_owner_id, v_safe_visitor_id, 'profile_view', 'profile', p_owner_id,
      jsonb_build_object('source', 'profile_page', 'view_id', p_view_token)
    );
  end if;

  return true;
end;
$$;

revoke all on function public.record_profile_view_event(text, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.record_profile_view_event(text, uuid, uuid, uuid)
  to service_role;

create or replace function public.get_profile_visitor_summary(
  p_owner_type text,
  p_owner_id uuid,
  p_since timestamptz,
  p_limit integer default 25,
  p_offset integer default 0
) returns table (
  visitor_id uuid,
  first_seen_at timestamptz,
  last_seen_at timestamptz,
  visit_count bigint,
  total_visitors bigint
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_owner_type not in ('personal', 'business', 'organisation')
     or p_owner_id is null then
    raise exception 'Invalid visitor analytics scope';
  end if;
  if p_limit < 1 or p_limit > 50 or p_offset < 0 or p_offset > 100000 then
    raise exception 'Invalid visitor analytics page';
  end if;

  return query
  with visitor_rollup as (
    select
      pve.visitor_id,
      min(pve.viewed_at) as first_seen_at,
      max(pve.viewed_at) as last_seen_at,
      count(*)::bigint as visit_count
    from public.profile_view_events pve
    where pve.owner_type = p_owner_type
      and pve.owner_id = p_owner_id
      and pve.visitor_id is not null
      and pve.viewed_at >= now() - interval '90 days'
    group by pve.visitor_id
  ), visible_rollup as (
    select vr.*
    from visitor_rollup vr
    where vr.last_seen_at >= greatest(p_since, now() - interval '90 days')
  )
  select
    vr.visitor_id,
    vr.first_seen_at,
    vr.last_seen_at,
    vr.visit_count,
    count(*) over ()::bigint as total_visitors
  from visible_rollup vr
  order by vr.last_seen_at desc
  limit p_limit offset p_offset;
end;
$$;

revoke all on function public.get_profile_visitor_summary(text, uuid, timestamptz, integer, integer)
  from public, anon, authenticated;
grant execute on function public.get_profile_visitor_summary(text, uuid, timestamptz, integer, integer)
  to service_role;

create or replace function public.purge_expired_profile_visitor_data()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer := 0;
  v_deleted_analytics integer := 0;
begin
  delete from public.profile_view_events
  where viewed_at < now() - interval '90 days';
  get diagnostics v_deleted = row_count;

  -- Keep only the daily count aggregates beyond the identifiable-history
  -- window; event-level profile-view rows must not live indefinitely.
  delete from public.analytics_events
  where event_type = 'profile_view'
    and created_at < now() - interval '90 days';
  get diagnostics v_deleted_analytics = row_count;

  return v_deleted + v_deleted_analytics;
end;
$$;

revoke all on function public.purge_expired_profile_visitor_data() from public, anon, authenticated;
grant execute on function public.purge_expired_profile_visitor_data() to service_role;

-- If the Supabase project has pg_cron available, schedule the retention sweep
-- daily. The cleanup function remains available to an approved external
-- scheduler if pg_cron is not enabled in the target project.
do $$
begin
  begin
    execute 'create extension if not exists pg_cron';
    execute $schedule$
      select cron.schedule(
        'freetrust-profile-visitor-retention',
        '17 3 * * *',
        'select public.purge_expired_profile_visitor_data();'
      )
    $schedule$;
  exception when others then
    raise notice 'Could not install pg_cron profile visitor retention schedule: %', sqlerrm;
  end;
end;
$$;

-- The legacy client RPC could write profile_view rows without the new privacy
-- consent, bot, and dedupe checks. Force all profile views through the trusted
-- /api/analytics/profile-view route from this migration onward.
create or replace function public.track_event(
  p_user_id uuid,
  p_event_type text,
  p_entity_type text default null,
  p_entity_id uuid default null,
  p_metadata jsonb default null
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor_id uuid := auth.uid();
  v_owner_id uuid;
  v_event_id uuid;
begin
  if p_user_id is null then
    raise exception 'Analytics owner is required';
  end if;

  if p_metadata is not null and pg_column_size(p_metadata) > 8192 then
    raise exception 'Analytics metadata is too large';
  end if;

  if p_event_type not in (
    'service_view', 'product_view', 'post_view',
    'post_like', 'post_comment', 'post_share',
    'service_enquiry', 'product_enquiry', 'profile_search_appearance'
  ) then
    raise exception 'This analytics event must be recorded server-side';
  end if;

  if p_event_type = 'profile_search_appearance' then
    if p_entity_type <> 'profile' or p_entity_id is distinct from p_user_id then
      raise exception 'Invalid profile analytics target';
    end if;
    v_owner_id := p_entity_id;
  elsif p_event_type in ('service_view', 'service_enquiry') then
    if p_entity_type <> 'service' or p_entity_id is null then
      raise exception 'Invalid service analytics target';
    end if;
    select seller_id into v_owner_id
    from public.listings
    where id = p_entity_id and product_type = 'service';
  elsif p_event_type in ('product_view', 'product_enquiry') then
    if p_entity_type <> 'product' or p_entity_id is null then
      raise exception 'Invalid product analytics target';
    end if;
    select seller_id into v_owner_id
    from public.listings
    where id = p_entity_id and product_type <> 'service';
  elsif p_event_type in ('post_view', 'post_like', 'post_comment', 'post_share') then
    if p_entity_type <> 'post' or p_entity_id is null then
      raise exception 'Invalid post analytics target';
    end if;
    select user_id into v_owner_id from public.feed_posts where id = p_entity_id;
  end if;

  if v_owner_id is distinct from p_user_id then
    raise exception 'Analytics target does not belong to owner';
  end if;

  if v_actor_id is null and p_event_type not in ('service_view', 'product_view', 'post_view') then
    raise exception 'Anonymous analytics is limited to views';
  end if;

  insert into public.analytics_events (
    user_id, actor_id, event_type, entity_type, entity_id, metadata
  ) values (
    p_user_id, v_actor_id, p_event_type, p_entity_type, p_entity_id, p_metadata
  )
  returning id into v_event_id;

  return v_event_id;
end;
$$;

revoke all on function public.track_event(uuid, text, text, uuid, jsonb) from public;
grant execute on function public.track_event(uuid, text, text, uuid, jsonb) to anon;
grant execute on function public.track_event(uuid, text, text, uuid, jsonb) to authenticated;
