-- Migration 20261128090300: durable Stripe webhook lease/receipt; payloads are not stored.
create table if not exists public.stripe_webhook_event_receipts (
  event_id text primary key,
  event_type text not null,
  status text not null default 'processing'
    check (status in ('processing', 'processed', 'failed')),
  attempt_count integer not null default 1 check (attempt_count > 0),
  locked_until timestamptz not null,
  lease_token uuid,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  processed_at timestamptz
);

create index if not exists stripe_webhook_event_receipts_status_lock_idx
  on public.stripe_webhook_event_receipts(status, locked_until)
  where status <> 'processed';

alter table public.stripe_webhook_event_receipts enable row level security;
revoke all on public.stripe_webhook_event_receipts from public, anon, authenticated;
grant select, insert, update on public.stripe_webhook_event_receipts to service_role;

create or replace function public.claim_stripe_webhook_event(
  p_event_id text,
  p_event_type text,
  p_lease_seconds integer default 300
) returns table (claim_status text, lease_token uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_lease_token uuid := gen_random_uuid();
  v_claimed_token uuid;
  v_status text;
  v_event_type text;
  v_locked_until timestamptz;
begin
  if p_event_id is null or length(p_event_id) < 5 or length(p_event_id) > 255
     or p_event_type is null or length(p_event_type) < 3 or length(p_event_type) > 120
     or p_lease_seconds is null or p_lease_seconds < 30 or p_lease_seconds > 900 then
    raise exception 'Invalid Stripe event receipt';
  end if;

  insert into public.stripe_webhook_event_receipts as receipt (
    event_id, event_type, status, attempt_count, locked_until, lease_token, updated_at
  ) values (
    p_event_id, p_event_type, 'processing', 1,
    now() + make_interval(secs => p_lease_seconds), v_lease_token, now()
  )
  on conflict (event_id) do update set
    status = 'processing',
    attempt_count = receipt.attempt_count + 1,
    locked_until = now() + make_interval(secs => p_lease_seconds),
    lease_token = v_lease_token,
    last_error = null,
    updated_at = now()
  where receipt.event_type = excluded.event_type
    and (
      receipt.status = 'failed'
      or (receipt.status = 'processing' and receipt.locked_until < now())
    )
  returning receipt.lease_token into v_claimed_token;

  if found then
    return query select 'claimed'::text, v_claimed_token;
    return;
  end if;

  select status, event_type, locked_until
    into v_status, v_event_type, v_locked_until
    from public.stripe_webhook_event_receipts
    where event_id = p_event_id
    for update;

  if v_event_type is distinct from p_event_type then
    raise exception 'Stripe event ID was reused with a different event type';
  end if;

  if v_status = 'processed' then
    return query select 'processed'::text, null::uuid;
    return;
  end if;

  if v_status = 'processing' and v_locked_until > now() then
    return query select 'busy'::text, null::uuid;
    return;
  end if;

  -- A retryable/ambiguous receipt is never acknowledged as complete.
  return query select 'busy'::text, null::uuid;
end;
$$;

create or replace function public.complete_stripe_webhook_event(
  p_event_id text,
  p_lease_token uuid
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.stripe_webhook_event_receipts
     set status = 'processed', locked_until = now(), lease_token = null,
         last_error = null, processed_at = now(), updated_at = now()
   where event_id = p_event_id and status = 'processing' and lease_token = p_lease_token;
  return found;
end;
$$;

create or replace function public.fail_stripe_webhook_event(
  p_event_id text,
  p_lease_token uuid,
  p_error text default null
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.stripe_webhook_event_receipts
     set status = 'failed', locked_until = now(), lease_token = null,
         last_error = left(coalesce(p_error, 'Webhook handler failed'), 1000), updated_at = now()
   where event_id = p_event_id and status = 'processing' and lease_token = p_lease_token;
  return found;
end;
$$;

revoke all on function public.claim_stripe_webhook_event(text, text, integer) from public, anon, authenticated;
revoke all on function public.complete_stripe_webhook_event(text, uuid) from public, anon, authenticated;
revoke all on function public.fail_stripe_webhook_event(text, uuid, text) from public, anon, authenticated;
grant execute on function public.claim_stripe_webhook_event(text, text, integer) to service_role;
grant execute on function public.complete_stripe_webhook_event(text, uuid) to service_role;
grant execute on function public.fail_stripe_webhook_event(text, uuid, text) to service_role;
