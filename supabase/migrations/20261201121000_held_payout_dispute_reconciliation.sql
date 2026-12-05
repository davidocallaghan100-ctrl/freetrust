-- ALREADY APPLIED TO PRODUCTION — DO NOT RE-RUN
-- Stripe dispute evidence and operator reconciliation for the isolated
-- held-payout pilot. Source-only until separately approved for a test DB.

create table public.settlement_dispute_snapshots (
  dispute_id text not null,
  charge_id text not null,
  ledger_id uuid not null references public.settlement_ledger(id) on delete restrict,
  order_id uuid not null references public.orders(id) on delete restrict,
  snapshot jsonb not null,
  created_at timestamptz not null default now(),
  primary key (dispute_id, ledger_id)
);
alter table public.settlement_dispute_snapshots enable row level security;

create table public.settlement_dispute_events (
  stripe_event_id text primary key,
  dispute_id text not null,
  charge_id text not null,
  event_type text not null check (event_type in (
    'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'
  )),
  status text not null,
  amount_cents integer not null check (amount_cents >= 0),
  currency text not null,
  reason text,
  event_created_at timestamptz not null,
  balance_transactions jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index settlement_dispute_events_charge_idx
  on public.settlement_dispute_events(charge_id, event_created_at desc);
create index settlement_dispute_events_dispute_idx
  on public.settlement_dispute_events(dispute_id, event_created_at desc);
alter table public.settlement_dispute_events enable row level security;

-- Operator action is keyed to the exact final Stripe close event. This makes
-- retries idempotent while allowing a later, genuinely new close event.
create table public.settlement_dispute_resolutions (
  closing_event_id text primary key references public.settlement_dispute_events(stripe_event_id) on delete restrict,
  dispute_id text not null,
  charge_id text not null,
  closing_event_created_at timestamptz not null,
  action text not null check (action in ('restore_seller', 'confirm_chargeback')),
  state text not null check (state in ('processing', 'failed', 'completed')),
  actor text not null,
  reason text not null,
  transfer_ids jsonb not null default '[]'::jsonb,
  attempt_count integer not null default 1 check (attempt_count > 0),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
create index settlement_dispute_resolutions_dispute_idx
  on public.settlement_dispute_resolutions(dispute_id, created_at desc);
alter table public.settlement_dispute_resolutions enable row level security;

create unique index settlement_refunds_stripe_refund_id_unique
  on public.settlement_refunds(stripe_refund_id)
  where stripe_refund_id is not null;

create or replace function public.reject_held_dispute_history_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'held_payout_dispute_history_is_append_only' using errcode = '55000';
end;
$$;

create trigger settlement_dispute_snapshots_append_only
  before update or delete on public.settlement_dispute_snapshots
  for each row execute function public.reject_held_dispute_history_mutation();
create trigger settlement_dispute_events_append_only
  before update or delete on public.settlement_dispute_events
  for each row execute function public.reject_held_dispute_history_mutation();

create or replace function public.claim_held_dispute_resolution(
  p_closing_event_id text,
  p_dispute_id text,
  p_charge_id text,
  p_action text,
  p_actor text,
  p_reason text
) returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_event public.settlement_dispute_events%rowtype;
  v_resolution public.settlement_dispute_resolutions%rowtype;
  v_inserted integer := 0;
begin
  if p_action not in ('restore_seller', 'confirm_chargeback') then
    raise exception 'invalid_held_dispute_action' using errcode = '22023';
  end if;
  if nullif(trim(p_reason), '') is null or length(p_reason) > 1000 then
    raise exception 'held_dispute_action_reason_required' using errcode = '22023';
  end if;

  select * into v_event
    from public.settlement_dispute_events
   where stripe_event_id = p_closing_event_id
     and dispute_id = p_dispute_id
     and charge_id = p_charge_id
     and event_type = 'charge.dispute.closed'
   for share;
  if not found then
    raise exception 'final_stripe_dispute_close_event_not_found' using errcode = 'P0001';
  end if;
  if (p_action = 'restore_seller' and v_event.status <> 'won')
     or (p_action = 'confirm_chargeback' and v_event.status <> 'lost') then
    raise exception 'operator_action_does_not_match_provider_outcome' using errcode = '22023';
  end if;

  insert into public.settlement_dispute_resolutions (
    closing_event_id, dispute_id, charge_id, closing_event_created_at, action, state, actor, reason
  ) values (
    p_closing_event_id, p_dispute_id, p_charge_id, v_event.event_created_at, p_action, 'processing', p_actor, trim(p_reason)
  ) on conflict (closing_event_id) do nothing;
  get diagnostics v_inserted = row_count;

  select * into v_resolution
    from public.settlement_dispute_resolutions
   where closing_event_id = p_closing_event_id
   for update;

  if v_resolution.action <> p_action then
    raise exception 'stripe_dispute_already_has_a_different_admin_action' using errcode = '23505';
  end if;
  if v_inserted = 1 then return 'claimed'; end if;
  if v_resolution.state = 'completed' then
    return 'completed';
  end if;
  if v_resolution.state = 'processing'
     and v_resolution.updated_at > now() - interval '5 minutes' then
    return 'in_progress';
  end if;

  update public.settlement_dispute_resolutions
     set state = 'processing',
          attempt_count = v_resolution.attempt_count + 1,
          actor = p_actor,
          reason = trim(p_reason),
          last_error = null,
          updated_at = now()
   where closing_event_id = p_closing_event_id;
  return 'claimed';
end;
$$;

create or replace function public.complete_held_dispute_resolution(
  p_closing_event_id text,
  p_order_id uuid,
  p_transfer_ids jsonb default '[]'::jsonb
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_resolution public.settlement_dispute_resolutions%rowtype;
  v_before_status text;
  v_after_status text;
begin
  select * into v_resolution
    from public.settlement_dispute_resolutions
   where closing_event_id = p_closing_event_id
   for update;
  if not found then
    raise exception 'held_dispute_resolution_claim_not_found' using errcode = 'P0001';
  end if;
  if v_resolution.state = 'completed' then return true; end if;
  if v_resolution.state <> 'processing' then
    raise exception 'held_dispute_resolution_not_processing' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_transfer_ids, '[]'::jsonb)) <> 'array' then
    raise exception 'held_dispute_transfer_ids_must_be_array' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.settlement_dispute_snapshots
     where dispute_id = v_resolution.dispute_id and order_id = p_order_id
  ) then
    raise exception 'held_dispute_order_snapshot_not_found' using errcode = 'P0001';
  end if;

  select status into v_before_status from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'held_dispute_order_not_found' using errcode = 'P0001';
  end if;

  update public.settlement_dispute_resolutions
     set state = 'completed',
         transfer_ids = coalesce(p_transfer_ids, '[]'::jsonb),
         last_error = null,
         updated_at = now(),
         completed_at = now()
   where closing_event_id = p_closing_event_id;

  v_after_status := case when v_resolution.action = 'restore_seller' then 'seller_restored' else 'chargeback_confirmed' end;
  insert into public.settlement_audit_log (
    who, what, order_id, before_state, after_state, metadata
  ) values (
    v_resolution.actor,
    case when v_resolution.action = 'restore_seller'
      then 'stripe_dispute_seller_restored'
      else 'stripe_dispute_chargeback_confirmed' end,
    p_order_id,
    coalesce(v_before_status, 'unknown'),
    v_after_status,
    jsonb_build_object(
      'stripe_dispute_id', v_resolution.dispute_id,
      'stripe_charge_id', v_resolution.charge_id,
      'closing_event_id', p_closing_event_id,
      'action', v_resolution.action,
      'reason', v_resolution.reason,
      'transfer_ids', coalesce(p_transfer_ids, '[]'::jsonb)
    )
  );
  return true;
end;
$$;

create or replace function public.fail_held_dispute_resolution(
  p_closing_event_id text,
  p_error text
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.settlement_dispute_resolutions
     set state = 'failed', last_error = left(coalesce(p_error, 'Unknown reconciliation error'), 1000), updated_at = now()
   where closing_event_id = p_closing_event_id and state = 'processing';
  return found;
end;
$$;

revoke all on function public.claim_held_dispute_resolution(text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.complete_held_dispute_resolution(text, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.fail_held_dispute_resolution(text, text) from public, anon, authenticated;
grant execute on function public.claim_held_dispute_resolution(text, text, text, text, text, text) to service_role;
grant execute on function public.complete_held_dispute_resolution(text, uuid, jsonb) to service_role;
grant execute on function public.fail_held_dispute_resolution(text, text) to service_role;
