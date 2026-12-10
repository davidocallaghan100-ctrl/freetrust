-- Require an explicit, versioned analytics choice before optional event writes.
-- Member choices are kept in profiles.privacy_settings; anonymous view events
-- must enter through a server route that validates the first-party consent cookie.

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
  v_actor_privacy jsonb;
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

  -- The account preference is authoritative for signed-in event actors.
  -- Missing, deleted, stale-version, and rejected choices all fail closed.
  if v_actor_id is not null then
    select privacy_settings into v_actor_privacy
    from public.profiles
    where id = v_actor_id and deleted_at is null;

    if not found
       or coalesce(v_actor_privacy ->> 'analytics_consent', 'false') <> 'true'
       or coalesce(v_actor_privacy ->> 'analytics_consent_version', '') <> '2' then
      return null;
    end if;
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

-- Anonymous browser clients cannot call the RPC directly because PostgreSQL
-- cannot inspect the consent cookie. The same-origin route uses service_role
-- only after checking that cookie; authenticated RPC calls enforce stored consent above.
revoke all on function public.track_event(uuid, text, text, uuid, jsonb) from public, anon;
grant execute on function public.track_event(uuid, text, text, uuid, jsonb) to authenticated, service_role;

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
    cp.user_id,
    new.sender_id,
    'message_received',
    'message',
    new.id,
    jsonb_build_object('conversation_id', new.conversation_id)
  from public.conversation_participants cp
  join public.profiles recipient on recipient.id = cp.user_id
  where cp.conversation_id = new.conversation_id
    and cp.user_id <> new.sender_id
    and recipient.deleted_at is null
    and recipient.privacy_settings ->> 'analytics_consent' = 'true'
    and recipient.privacy_settings ->> 'analytics_consent_version' = '2'
    and not exists (
      select 1
      from public.analytics_events ae
      where ae.user_id = cp.user_id
        and ae.event_type = 'message_received'
        and ae.entity_id = new.id
    );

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
      new.following_id,
      new.follower_id,
      'follower_gained',
      'follower',
      new.follower_id,
      jsonb_build_object('follower_id', new.follower_id)
    from public.profiles recipient
    where recipient.id = new.following_id
      and recipient.deleted_at is null
      and recipient.privacy_settings ->> 'analytics_consent' = 'true'
      and recipient.privacy_settings ->> 'analytics_consent_version' = '2'
      and not exists (
        select 1
        from public.analytics_events ae
        where ae.user_id = new.following_id
          and ae.actor_id = new.follower_id
          and ae.event_type = 'follower_gained'
          and ae.entity_type = 'follower'
      );
  end if;

  return new;
end;
$$;

-- Route article view counts through the consent-checking server endpoint.
revoke all on function public.increment_article_view_count(uuid) from public, anon, authenticated;
grant execute on function public.increment_article_view_count(uuid) to service_role;

-- The legacy post-view function is not defined in the local migration set.
-- Restrict any existing public overloads to the consent-checking server page.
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
