-- Optional analytics writes require explicit, current consent. Same-origin
-- request handlers validate the browser cookie; this migration hardens the
-- database boundaries and makes their privileged RPCs server-only.

create or replace function public.record_consented_analytics_event(
  p_user_id uuid,
  p_actor_id uuid,
  p_event_type text,
  p_entity_type text,
  p_entity_id uuid,
  p_metadata jsonb default null
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor_privacy jsonb;
  v_owner_id uuid;
  v_event_id uuid;
begin
  if p_user_id is null or p_event_type is null or p_entity_id is null then
    raise exception 'Analytics owner, event, and target are required';
  end if;

  if p_metadata is not null and pg_column_size(p_metadata) > 8192 then
    raise exception 'Analytics metadata is too large';
  end if;

  if p_event_type not in (
    'service_view', 'product_view', 'post_view',
    'post_like', 'post_comment', 'post_share',
    'service_enquiry', 'product_enquiry', 'profile_search_appearance'
  ) then
    raise exception 'This analytics event must be recorded by its trusted server path';
  end if;

  if p_event_type = 'profile_search_appearance' then
    if p_entity_type is distinct from 'profile' or p_entity_id is distinct from p_user_id then
      raise exception 'Invalid profile analytics target';
    end if;
    select id into v_owner_id
    from public.profiles
    where id = p_entity_id
      and deleted_at is null
      and coalesce(privacy_settings ->> 'profile_visibility', 'public') = 'public';
  elsif p_event_type in ('service_view', 'service_enquiry') then
    if p_entity_type is distinct from 'service' then
      raise exception 'Invalid service analytics target';
    end if;
    select seller_id into v_owner_id
    from public.listings
    where id = p_entity_id
      and product_type = 'service'
      and status = 'active';
  elsif p_event_type in ('product_view', 'product_enquiry') then
    if p_entity_type is distinct from 'product' then
      raise exception 'Invalid product analytics target';
    end if;
    select seller_id into v_owner_id
    from public.listings
    where id = p_entity_id
      and product_type <> 'service'
      and status = 'active';
  elsif p_event_type in ('post_view', 'post_like', 'post_comment', 'post_share') then
    if p_entity_type is distinct from 'post' then
      raise exception 'Invalid post analytics target';
    end if;
    select user_id into v_owner_id
    from public.feed_posts
    where id = p_entity_id;
  end if;

  if v_owner_id is distinct from p_user_id then
    raise exception 'Analytics target does not belong to owner';
  end if;

  if p_actor_id is null and p_event_type not in ('service_view', 'product_view', 'post_view') then
    raise exception 'Anonymous analytics is limited to public views';
  end if;

  -- Member consent is checked again at the write boundary. The API route also
  -- verifies the current browser cookie, which PostgreSQL cannot inspect.
  if p_actor_id is not null then
    select privacy_settings into v_actor_privacy
    from public.profiles
    where id = p_actor_id and deleted_at is null;

    if not found
       or v_actor_privacy ->> 'analytics_consent' is distinct from 'true'
       or v_actor_privacy ->> 'analytics_consent_version' is distinct from '2' then
      return null;
    end if;
  end if;

  if p_event_type in ('service_view', 'product_view', 'post_view')
     and p_actor_id = p_user_id then
    return null;
  end if;

  insert into public.analytics_events (
    user_id, actor_id, event_type, entity_type, entity_id, metadata
  ) values (
    p_user_id, p_actor_id, p_event_type, p_entity_type, p_entity_id, p_metadata
  )
  returning id into v_event_id;

  return v_event_id;
end;
$$;

revoke all on function public.record_consented_analytics_event(uuid, uuid, text, text, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.record_consented_analytics_event(uuid, uuid, text, text, uuid, jsonb)
  to service_role;

-- The legacy RPC cannot inspect the first-party cookie. Force browser event
-- writes through /api/analytics/events, which verifies cookie + member consent.
revoke all on function public.track_event(uuid, text, text, uuid, jsonb)
  from public, anon, authenticated, service_role;

create or replace function public.track_message_received_analytics()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.analytics_events (
    user_id, actor_id, event_type, entity_type, entity_id, metadata
  )
  select
    recipient.id, null, 'message_received', 'message', null, null
  from public.conversation_participants cp
  join public.profiles recipient on recipient.id = cp.user_id
  where cp.conversation_id = new.conversation_id
    and cp.user_id <> new.sender_id
    and recipient.deleted_at is null
    and recipient.privacy_settings ->> 'analytics_consent' = 'true'
    and recipient.privacy_settings ->> 'analytics_consent_version' = '2';

  return new;
end;
$$;

create or replace function public.track_follower_gained_analytics()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.following_id is distinct from new.follower_id then
    insert into public.analytics_events (
      user_id, actor_id, event_type, entity_type, entity_id, metadata
    )
    select
      recipient.id, null, 'follower_gained', 'follower', null, null
    from public.profiles recipient
    where recipient.id = new.following_id
      and recipient.deleted_at is null
      and recipient.privacy_settings ->> 'analytics_consent' = 'true'
      and recipient.privacy_settings ->> 'analytics_consent_version' = '2';
  end if;

  return new;
end;
$$;

-- Optional article and post counters are callable only from the consent-checked
-- server paths; the database functions remain atomic.
revoke all on function public.increment_article_view_count(uuid)
  from public, anon, authenticated;
grant execute on function public.increment_article_view_count(uuid) to service_role;

create or replace function public.increment_public_listing_view_count(p_listing_id uuid)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  next_count integer;
begin
  if p_listing_id is null then
    return null;
  end if;

  update public.listings
     set views = coalesce(views, 0) + 1
   where id = p_listing_id
     and status = 'active'
  returning views into next_count;

  return next_count;
end;
$$;

revoke all on function public.increment_public_listing_view_count(uuid)
  from public, anon, authenticated;
grant execute on function public.increment_public_listing_view_count(uuid) to service_role;

do $$
declare
  function_signature regprocedure;
begin
  for function_signature in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public'
      and p.proname = 'increment_post_views'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', function_signature);
    execute format('grant execute on function %s to service_role', function_signature);
  end loop;
end;
$$;
