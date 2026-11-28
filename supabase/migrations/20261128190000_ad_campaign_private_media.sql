-- Private advertiser-uploaded campaign media. This migration is additive and
-- must be applied only to an explicitly approved test/production database.

begin;

alter table public.ad_campaigns
  add column if not exists ad_media_storage_path text;

alter table public.ad_campaigns
  drop constraint if exists ad_campaign_media_pair_check,
  drop constraint if exists ad_campaign_media_source_check,
  drop constraint if exists ad_campaign_media_storage_path_check;

alter table public.ad_campaigns
  add constraint ad_campaign_media_source_check check (
    (media_url is null and ad_media_storage_path is null and media_type is null)
    or (media_url is not null and ad_media_storage_path is null and media_type is not null)
    or (media_url is null and ad_media_storage_path is not null and media_type is not null)
  ),
  add constraint ad_campaign_media_storage_path_check check (
    ad_media_storage_path is null or ad_media_storage_path ~
      '^staging/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/campaign-media/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|jpeg|png|gif|webp|heic|heif|mp4|webm|mov|m4v|3gp)$'
  );

create unique index if not exists ad_campaigns_media_path_unique_idx
  on public.ad_campaigns(ad_media_storage_path)
  where ad_media_storage_path is not null;

-- Keep uploaded objects registered while staged or attached. Cleanup first
-- claims the row; a campaign trigger locks that same row before attachment,
-- preventing a check-then-delete race from removing newly referenced media.
create table if not exists public.ad_campaign_media_uploads (
  storage_path text primary key,
  uploaded_by uuid not null references auth.users(id) on delete cascade,
  content_type text not null check (content_type in (
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif',
    'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'video/3gpp'
  )),
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 314572800),
  upload_state text not null default 'ready',
  cleanup_claimed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint ad_campaign_media_uploads_path_check check (
    storage_path ~
      '^staging/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/campaign-media/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|jpeg|png|gif|webp|heic|heif|mp4|webm|mov|m4v|3gp)$'
  )
 );

alter table public.ad_campaign_media_uploads
  add column if not exists upload_state text not null default 'ready';

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.ad_campaign_media_uploads'::regclass
       and conname = 'ad_campaign_media_uploads_state_check'
  ) then
    alter table public.ad_campaign_media_uploads
      add constraint ad_campaign_media_uploads_state_check check (upload_state in ('uploading', 'ready'));
  end if;
end;
$$;

create index if not exists ad_campaign_media_uploads_staged_owner_idx
  on public.ad_campaign_media_uploads(uploaded_by, upload_state, created_at)
  where cleanup_claimed_at is null;

alter table public.ad_campaign_media_uploads enable row level security;
revoke all on table public.ad_campaign_media_uploads from public, anon, authenticated;
grant select, insert, update, delete on table public.ad_campaign_media_uploads to service_role;

create or replace function public.guard_ad_campaign_media_upload()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uploaded_by uuid;
  v_upload_state text;
  v_cleanup_claimed_at timestamptz;
begin
  if new.ad_media_storage_path is null then
    return new;
  end if;

  if tg_op = 'UPDATE'
    and new.ad_media_storage_path is not distinct from old.ad_media_storage_path
    and new.created_by is not distinct from old.created_by then
    return new;
  end if;

  select uploaded_by, upload_state, cleanup_claimed_at
    into v_uploaded_by, v_upload_state, v_cleanup_claimed_at
    from public.ad_campaign_media_uploads
   where storage_path = new.ad_media_storage_path
   for update;

  if not found or v_uploaded_by is distinct from new.created_by
     or v_upload_state is distinct from 'ready' or v_cleanup_claimed_at is not null then
    raise exception 'Campaign media upload is missing, incomplete, belongs to another creator, or is being deleted';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_ad_campaign_media_upload() from public, anon, authenticated;
grant execute on function public.guard_ad_campaign_media_upload() to service_role;

create or replace function public.reserve_ad_campaign_media_upload(
  p_storage_path text,
  p_user_id uuid,
  p_content_type text,
  p_size_bytes bigint
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing public.ad_campaign_media_uploads%rowtype;
  v_member_exists uuid;
  v_staged_bytes bigint;
  v_limit_bytes constant bigint := 629145600; -- 600 MiB per member
  v_max_file_bytes bigint;
begin
  if p_user_id is null or p_storage_path is null or p_content_type is null or p_size_bytes is null then
    raise exception 'Campaign media reservation details are required';
  end if;
  if p_content_type not in (
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif',
    'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'video/3gpp'
  ) then
    raise exception 'Campaign media type is not allowed';
  end if;
  v_max_file_bytes := case when p_content_type like 'image/%' then 10485760 else 314572800 end;
  if p_size_bytes < 1 or p_size_bytes > v_max_file_bytes then
    raise exception 'Campaign media size is not allowed';
  end if;
  if p_storage_path !~ (
    '^staging/' || p_user_id::text || '/campaign-media/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|jpeg|png|gif|webp|heic|heif|mp4|webm|mov|m4v|3gp)$'
  ) then
    raise exception 'Campaign media storage path is invalid';
  end if;
  if not (
    (p_content_type = 'image/jpeg' and p_storage_path ~ '\.jpg$')
    or (p_content_type = 'image/png' and p_storage_path ~ '\.png$')
    or (p_content_type = 'image/gif' and p_storage_path ~ '\.gif$')
    or (p_content_type = 'image/webp' and p_storage_path ~ '\.webp$')
    or (p_content_type = 'image/heic' and p_storage_path ~ '\.heic$')
    or (p_content_type = 'image/heif' and p_storage_path ~ '\.heif$')
    or (p_content_type = 'video/mp4' and p_storage_path ~ '\.mp4$')
    or (p_content_type = 'video/webm' and p_storage_path ~ '\.webm$')
    or (p_content_type = 'video/quicktime' and p_storage_path ~ '\.mov$')
    or (p_content_type = 'video/x-m4v' and p_storage_path ~ '\.m4v$')
    or (p_content_type = 'video/3gpp' and p_storage_path ~ '\.3gp$')
  ) then
    raise exception 'Campaign media extension does not match its content type';
  end if;

  -- Serialize concurrent reservations for this member before summing bytes.
  select id into v_member_exists from auth.users where id = p_user_id for update;
  if not found then raise exception 'Campaign media owner does not exist'; end if;

  select * into v_existing
    from public.ad_campaign_media_uploads
   where storage_path = p_storage_path
   for update;
  if found then
    if v_existing.uploaded_by is distinct from p_user_id
       or v_existing.content_type is distinct from p_content_type
       or v_existing.size_bytes is distinct from p_size_bytes
       or v_existing.cleanup_claimed_at is not null then
      raise exception 'Campaign media path is already reserved and cannot be reused';
    end if;
    return true;
  end if;

  select coalesce(sum(u.size_bytes), 0)::bigint into v_staged_bytes
    from public.ad_campaign_media_uploads u
   where u.uploaded_by = p_user_id
     and u.upload_state in ('uploading', 'ready')
     and u.cleanup_claimed_at is null
     and not exists (
       select 1 from public.ad_campaigns c where c.ad_media_storage_path = u.storage_path
     );
  if v_staged_bytes + p_size_bytes > v_limit_bytes then
    raise exception using message = 'AD_MEDIA_STAGING_LIMIT_REACHED';
  end if;

  insert into public.ad_campaign_media_uploads(
    storage_path, uploaded_by, content_type, size_bytes, upload_state
  ) values (
    p_storage_path, p_user_id, p_content_type, p_size_bytes, 'uploading'
  );
  return true;
end;
$$;

create or replace function public.complete_ad_campaign_media_upload(
  p_storage_path text,
  p_user_id uuid,
  p_content_type text,
  p_size_bytes bigint
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_upload public.ad_campaign_media_uploads%rowtype;
begin
  select * into v_upload
    from public.ad_campaign_media_uploads
   where storage_path = p_storage_path
   for update;
  if not found or v_upload.uploaded_by is distinct from p_user_id
     or v_upload.content_type is distinct from p_content_type
     or v_upload.size_bytes is distinct from p_size_bytes
     or v_upload.cleanup_claimed_at is not null then
    return false;
  end if;
  if v_upload.upload_state = 'ready' then return true; end if;
  update public.ad_campaign_media_uploads
     set upload_state = 'ready'
   where storage_path = p_storage_path;
  return true;
end;
$$;

-- Return only the current member's unreferenced uploads for explicit cleanup.
-- No automatic expiry is applied: media remains until the owner removes it.
create or replace function public.list_ad_campaign_media_uploads(p_user_id uuid)
returns table (
  storage_path text,
  content_type text,
  size_bytes bigint,
  upload_state text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select u.storage_path, u.content_type, u.size_bytes, u.upload_state, u.created_at
    from public.ad_campaign_media_uploads u
   where p_user_id is not null
     and u.uploaded_by = p_user_id
     and u.cleanup_claimed_at is null
     and not exists (
       select 1 from public.ad_campaigns c
        where c.ad_media_storage_path = u.storage_path
     )
   order by u.created_at desc
   limit 200;
$$;

-- Storage INSERT is allowed only for a path with a server-created quota reservation.
create or replace function public.ad_campaign_media_upload_is_reserved(
  p_storage_path text,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_reserved boolean;
begin
  if p_user_id is null or p_user_id is distinct from auth.uid() then
    return false;
  end if;

  -- Hold the reservation row through the Storage INSERT transaction. A
  -- cleanup claim locks the same row, so cleanup cannot delete the reservation
  -- after Storage has authorized an in-flight insert but before it commits.
  select true into v_reserved
    from public.ad_campaign_media_uploads u
   where u.storage_path = p_storage_path
     and u.uploaded_by = p_user_id
     and u.upload_state = 'uploading'
     and u.cleanup_claimed_at is null
   for update;
  return coalesce(v_reserved, false);
end;
$$;

revoke all on function public.reserve_ad_campaign_media_upload(text, uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.complete_ad_campaign_media_upload(text, uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.list_ad_campaign_media_uploads(uuid) from public, anon, authenticated;
revoke all on function public.ad_campaign_media_upload_is_reserved(text, uuid) from public, anon;
grant execute on function public.reserve_ad_campaign_media_upload(text, uuid, text, bigint) to service_role;
grant execute on function public.complete_ad_campaign_media_upload(text, uuid, text, bigint) to service_role;
grant execute on function public.list_ad_campaign_media_uploads(uuid) to service_role;
grant execute on function public.ad_campaign_media_upload_is_reserved(text, uuid) to authenticated;

drop trigger if exists ad_campaign_media_upload_guard on public.ad_campaigns;
create trigger ad_campaign_media_upload_guard
  before insert or update of ad_media_storage_path, created_by
  on public.ad_campaigns
  for each row execute function public.guard_ad_campaign_media_upload();

-- The HTTP handlers validate persisted campaign details before submission or
-- approval. Keep the database boundary fail-closed too, including cron-driven
-- status changes and service-role writes.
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
     or new.start_at is null or new.end_at is null or new.end_at <= new.start_at
     or new.end_at <= now()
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
  if new.status = 'active' and (new.approved_at is null or new.start_at > now()) then
    raise exception 'Only approved, currently scheduled campaigns can be active';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_ad_campaign_publication_details() from public, anon, authenticated;
grant execute on function public.guard_ad_campaign_publication_details() to service_role;

drop trigger if exists ad_campaign_publication_details_guard on public.ad_campaigns;
create trigger ad_campaign_publication_details_guard
  before insert or update of status, approved_at, campaign_name, objective, headline, description,
    destination_url, listing_id, owner_type, owner_id, start_at, end_at,
    daily_budget_cents, lifetime_budget_cents
  on public.ad_campaigns
  for each row execute function public.guard_ad_campaign_publication_details();

-- The scheduled resume worker also filters incomplete/corrupt legacy rows so
-- one invalid campaign cannot abort the entire batch.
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
     and c.end_at > c.start_at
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
      and coalesce((select m.spend_cents from public.ad_campaign_daily_metrics m
                    where m.campaign_id = c.id and m.metric_day = v_today), 0) < c.daily_budget_cents;
  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

revoke all on function public.resume_eligible_ad_campaigns() from public, anon, authenticated;
grant execute on function public.resume_eligible_ad_campaigns() to service_role;

create or replace function public.claim_ad_campaign_media_cleanup(
  p_storage_path text,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uploaded_by uuid;
  v_cleanup_claimed_at timestamptz;
begin
  select uploaded_by, cleanup_claimed_at
    into v_uploaded_by, v_cleanup_claimed_at
    from public.ad_campaign_media_uploads
   where storage_path = p_storage_path
   for update;
  if not found or v_uploaded_by is distinct from p_user_id then
    return false;
  end if;
  -- Exactly one request may delete a given object at a time. Reusing an
  -- existing claim could let a failed duplicate DELETE release another
  -- request's claim while its Storage removal is still in flight.
  if v_cleanup_claimed_at is not null then
    return false;
  end if;
  if exists (select 1 from public.ad_campaigns where ad_media_storage_path = p_storage_path) then
    return false;
  end if;
  update public.ad_campaign_media_uploads
     set cleanup_claimed_at = now()
   where storage_path = p_storage_path;
  return true;
end;
$$;

create or replace function public.release_ad_campaign_media_cleanup(
  p_storage_path text,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uploaded_by uuid;
begin
  select uploaded_by
    into v_uploaded_by
    from public.ad_campaign_media_uploads
   where storage_path = p_storage_path
     and cleanup_claimed_at is not null
   for update;
  if not found or v_uploaded_by is distinct from p_user_id then
    return false;
  end if;
  if exists (select 1 from public.ad_campaigns where ad_media_storage_path = p_storage_path) then
    return false;
  end if;
  update public.ad_campaign_media_uploads
     set cleanup_claimed_at = null
   where storage_path = p_storage_path;
  return true;
end;
$$;

create or replace function public.finalize_ad_campaign_media_cleanup(
  p_storage_path text,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uploaded_by uuid;
begin
  select uploaded_by
    into v_uploaded_by
    from public.ad_campaign_media_uploads
   where storage_path = p_storage_path
     and cleanup_claimed_at is not null
   for update;
  if not found or v_uploaded_by is distinct from p_user_id then
    return false;
  end if;
  if exists (select 1 from public.ad_campaigns where ad_media_storage_path = p_storage_path) then
    return false;
  end if;
  delete from public.ad_campaign_media_uploads where storage_path = p_storage_path;
  return true;
end;
$$;

revoke all on function public.claim_ad_campaign_media_cleanup(text, uuid) from public, anon, authenticated;
revoke all on function public.release_ad_campaign_media_cleanup(text, uuid) from public, anon, authenticated;
revoke all on function public.finalize_ad_campaign_media_cleanup(text, uuid) from public, anon, authenticated;
grant execute on function public.claim_ad_campaign_media_cleanup(text, uuid) to service_role;
grant execute on function public.release_ad_campaign_media_cleanup(text, uuid) to service_role;
grant execute on function public.finalize_ad_campaign_media_cleanup(text, uuid) to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'ad-campaign-media',
  'ad-campaign-media',
  false,
  314572800,
  array[
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif',
    'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'video/3gpp'
  ]::text[]
)
on conflict (id) do nothing;

-- Do not silently mutate a pre-existing bucket if its id was already used.
-- Continue only when the existing bucket exactly matches this feature's
-- private storage contract.
do $$
declare
  v_name text;
  v_public boolean;
  v_file_size_limit bigint;
  v_allowed_mime_types text[];
begin
  select name, public, file_size_limit, allowed_mime_types
    into v_name, v_public, v_file_size_limit, v_allowed_mime_types
    from storage.buckets
   where id = 'ad-campaign-media';

  if not found
    or v_name is distinct from 'ad-campaign-media'
    or v_public is distinct from false
    or v_file_size_limit is distinct from 314572800
    or v_allowed_mime_types is distinct from array[
      'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif',
      'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'video/3gpp'
    ]::text[] then
    raise exception 'Existing ad-campaign-media bucket does not match the required private media configuration';
  end if;
end;
$$;

drop policy if exists ad_campaign_media_insert_own on storage.objects;
create policy ad_campaign_media_insert_own
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'ad-campaign-media'
    and (storage.foldername(name))[1] = 'staging'
    and (storage.foldername(name))[2] = auth.uid()::text
    and public.ad_campaign_media_upload_is_reserved(name, auth.uid())
    and name ~ (
      '^staging/' || auth.uid()::text || '/campaign-media/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|jpeg|png|gif|webp|heic|heif|mp4|webm|mov|m4v|3gp)$'
    )
  );

drop policy if exists ad_campaign_media_select_own on storage.objects;
create policy ad_campaign_media_select_own
  on storage.objects for select to authenticated
  using (
    bucket_id = 'ad-campaign-media'
    and (storage.foldername(name))[1] = 'staging'
    and (storage.foldername(name))[2] = auth.uid()::text
  );

-- No authenticated UPDATE or DELETE policy is granted: an attached campaign
-- creative cannot be overwritten or removed directly from the browser.

commit;
