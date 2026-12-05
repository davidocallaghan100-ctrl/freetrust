-- ALREADY APPLIED TO PRODUCTION — DO NOT RE-RUN
-- Quarantine successful Stripe refunds that were created outside the app.
-- Source-only: do not apply to Production without separate approval.

-- Keep the existing unique provider-refund index intact. Per-ledger rows link
-- through external_refund_id; only a one-line refund also stores stripe_refund_id
-- on settlement_refunds. The complete line-level provider result remains saved
-- on settlement_unallocated_refund_resolutions.result.

alter table public.settlement_refunds
  add column if not exists seller_reversal_shortfall_cents integer not null default 0
    check (seller_reversal_shortfall_cents >= 0),
  add column if not exists platform_loss_cents integer not null default 0
    check (platform_loss_cents >= 0);

-- Immutable evidence for a succeeded Refund without a matching app refund
-- request. The first event ID is retained; webhook receipts separately retain
-- every Stripe event ID that is delivered.
create table public.settlement_unallocated_refunds (
  refund_id text primary key,
  charge_id text not null,
  order_id uuid not null references public.orders(id) on delete restrict,
  amount_cents integer not null check (amount_cents > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null,
  observation_source text not null default 'stripe_webhook'
    check (observation_source in ('stripe_webhook', 'release_preflight')),
  raw_event_id text,
  observed_at timestamptz not null default now(),
  order_status_before text not null,
  refund_status_before text not null,
  metadata jsonb not null default '{}'::jsonb,
  check (observation_source <> 'stripe_webhook' or raw_event_id is not null),
  check (observation_source <> 'release_preflight' or raw_event_id is null),
  check (raw_event_id is null or btrim(raw_event_id) <> '')
);
create index settlement_unallocated_refunds_order_idx
  on public.settlement_unallocated_refunds(order_id, observed_at desc);
create index settlement_unallocated_refunds_charge_idx
  on public.settlement_unallocated_refunds(charge_id, created_at desc);
alter table public.settlement_refunds
  add column if not exists external_refund_id text
    references public.settlement_unallocated_refunds(refund_id) on delete restrict;
create unique index if not exists settlement_refunds_external_refund_ledger_unique
  on public.settlement_refunds(external_refund_id, ledger_id)
  where external_refund_id is not null;
alter table public.settlement_unallocated_refunds enable row level security;
revoke all on public.settlement_unallocated_refunds from public, anon, authenticated;
grant all on public.settlement_unallocated_refunds to service_role;
create or replace function public.reject_held_refund_evidence_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'held_payout_refund_evidence_is_append_only' using errcode = '55000';
end;
$$;
create trigger settlement_unallocated_refunds_append_only
  before update or delete on public.settlement_unallocated_refunds
  for each row execute function public.reject_held_refund_evidence_mutation();

-- Mutable operator state is kept separately from the append-only provider
-- evidence. A persisted immutable allocation plan makes retries deterministic.
create table public.settlement_unallocated_refund_resolutions (
  refund_id text primary key references public.settlement_unallocated_refunds(refund_id) on delete restrict,
  order_id uuid not null references public.orders(id) on delete restrict,
  action text check (action in ('recover_seller', 'absorb_platform_loss')),
  state text not null default 'pending' check (state in ('pending', 'processing', 'failed', 'completed')),
  actor text,
  reason text,
  allocation_plan jsonb not null default '[]'::jsonb check (jsonb_typeof(allocation_plan) = 'array'),
  result jsonb not null default '[]'::jsonb check (jsonb_typeof(result) = 'array'),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  alert_claimed_at timestamptz,
  alert_sent_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  check (state = 'pending' or (action is not null and actor is not null and reason is not null))
);
create index settlement_unallocated_refund_resolutions_order_idx
  on public.settlement_unallocated_refund_resolutions(order_id, state, created_at);
alter table public.settlement_unallocated_refund_resolutions enable row level security;
revoke all on public.settlement_unallocated_refund_resolutions from public, anon, authenticated;
grant all on public.settlement_unallocated_refund_resolutions to service_role;

create or replace function public.record_unallocated_held_refund(
  p_refund_id text,
  p_charge_id text,
  p_order_id uuid,
  p_amount_cents integer,
  p_currency text,
  p_refund_created_at timestamptz,
  p_raw_event_id text,
  p_metadata jsonb default '{}'::jsonb,
  p_observation_source text default 'stripe_webhook'
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders%rowtype;
  v_existing public.settlement_unallocated_refunds%rowtype;
  v_baseline_order_status text;
  v_baseline_refund_status text;
  v_inserted integer := 0;
  v_alert_sent_at timestamptz;
  v_resolution_state text;
begin
  if nullif(trim(p_refund_id), '') is null
     or nullif(trim(p_charge_id), '') is null
     or p_amount_cents is null or p_amount_cents <= 0
     or p_refund_created_at is null
     or p_currency is null or p_currency !~* '^[A-Z]{3}$'
     or jsonb_typeof(coalesce(p_metadata, '{}'::jsonb)) <> 'object'
     or p_observation_source is null
     or p_observation_source not in ('stripe_webhook', 'release_preflight')
     or (p_observation_source = 'stripe_webhook' and nullif(trim(p_raw_event_id), '') is null)
     or (p_observation_source = 'release_preflight' and p_raw_event_id is not null) then
    raise exception 'invalid_external_refund_evidence' using errcode = '22023';
  end if;

  select * into v_order
    from public.orders
   where id = p_order_id
   for update;
  if not found then
    raise exception 'external_refund_order_not_found' using errcode = 'P0001';
  end if;

  -- If several external refunds arrive before an admin can reconcile them,
  -- retain the original pre-quarantine state from the earliest open record.
  select evidence.order_status_before, evidence.refund_status_before
    into v_baseline_order_status, v_baseline_refund_status
    from public.settlement_unallocated_refunds evidence
    join public.settlement_unallocated_refund_resolutions resolution
      on resolution.refund_id = evidence.refund_id
   where evidence.order_id = p_order_id
     and resolution.state <> 'completed'
   order by evidence.observed_at, evidence.refund_id
   limit 1;

  insert into public.settlement_unallocated_refunds (
    refund_id, charge_id, order_id, amount_cents, currency, created_at,
    observation_source, raw_event_id, order_status_before, refund_status_before, metadata
  ) values (
    trim(p_refund_id), trim(p_charge_id), p_order_id, p_amount_cents,
    upper(p_currency), p_refund_created_at, p_observation_source, nullif(trim(p_raw_event_id), ''),
    coalesce(v_baseline_order_status, v_order.status),
    coalesce(v_baseline_refund_status, v_order.refund_status, 'none'),
    coalesce(p_metadata, '{}'::jsonb)
  ) on conflict (refund_id) do nothing;
  get diagnostics v_inserted = row_count;

  if v_inserted = 0 then
    select * into v_existing
      from public.settlement_unallocated_refunds
     where refund_id = trim(p_refund_id);
    if not found
       or v_existing.charge_id <> trim(p_charge_id)
       or v_existing.order_id <> p_order_id
       or v_existing.amount_cents <> p_amount_cents
       or v_existing.currency <> upper(p_currency) then
      raise exception 'external_refund_evidence_conflict' using errcode = '23505';
    end if;
  else
    insert into public.settlement_unallocated_refund_resolutions (refund_id, order_id)
    values (trim(p_refund_id), p_order_id);

    update public.orders
       set refund_status = 'reconciliation_required',
           updated_at = now()
     where id = p_order_id;

    insert into public.settlement_audit_log (
      who, what, order_id, before_state, after_state, metadata
    ) values (
      'system',
       'stripe_external_refund_quarantined',
       p_order_id,
       jsonb_build_object('status', v_order.status, 'refund_status', v_order.refund_status)::text,
       jsonb_build_object('status', v_order.status, 'refund_status', 'reconciliation_required')::text,
       jsonb_build_object(
         'refund_id', trim(p_refund_id),
          'charge_id', trim(p_charge_id),
          'amount_cents', p_amount_cents,
          'currency', upper(p_currency),
          'observation_source', p_observation_source,
          'raw_event_id', nullif(trim(p_raw_event_id), '')
        )
      );
  end if;

   select alert_sent_at, state into v_alert_sent_at, v_resolution_state
     from public.settlement_unallocated_refund_resolutions
    where refund_id = trim(p_refund_id);

   if v_resolution_state is distinct from 'completed'
      and coalesce(v_order.refund_status, 'none') <> 'reconciliation_required' then
     update public.orders
        set refund_status = 'reconciliation_required', updated_at = now()
      where id = p_order_id;
     if v_inserted = 0 then
       insert into public.settlement_audit_log (
         who, what, order_id, before_state, after_state, metadata
       ) values (
         'system', 'stripe_external_refund_quarantine_lock_repaired', p_order_id,
         jsonb_build_object('status', v_order.status, 'refund_status', v_order.refund_status)::text,
         jsonb_build_object('status', v_order.status, 'refund_status', 'reconciliation_required')::text,
          jsonb_build_object(
            'refund_id', trim(p_refund_id),
            'observation_source', p_observation_source,
            'raw_event_id', nullif(trim(p_raw_event_id), '')
          )
       );
     end if;
   end if;

  return jsonb_build_object(
    'inserted', v_inserted = 1,
    'alert_sent_at', v_alert_sent_at,
    'order_title', v_order.title,
    'order_status', v_order.status
  );
end;
$$;

create or replace function public.mark_unallocated_held_refund_alert_sent(p_refund_id text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.settlement_unallocated_refund_resolutions
     set alert_sent_at = coalesce(alert_sent_at, now()),
         alert_claimed_at = null,
         updated_at = now()
   where refund_id = p_refund_id;
  return found;
end;
$$;

create or replace function public.claim_unallocated_held_refund_alert(p_refund_id text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_resolution public.settlement_unallocated_refund_resolutions%rowtype;
begin
  select * into v_resolution
    from public.settlement_unallocated_refund_resolutions
   where refund_id = p_refund_id
   for update;
  if not found then return 'missing'; end if;
  if v_resolution.alert_sent_at is not null then return 'sent'; end if;
  if v_resolution.alert_claimed_at is not null
     and v_resolution.alert_claimed_at > now() - interval '5 minutes' then
    return 'in_progress';
  end if;
  update public.settlement_unallocated_refund_resolutions
     set alert_claimed_at = now(), updated_at = now()
   where refund_id = p_refund_id;
  return 'claimed';
end;
$$;

create or replace function public.release_unallocated_held_refund_alert_claim(p_refund_id text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.settlement_unallocated_refund_resolutions
     set alert_claimed_at = null, updated_at = now()
   where refund_id = p_refund_id and alert_sent_at is null;
  return found;
end;
$$;

-- Do not let an app refund race clear the order-scoped quarantine after a
-- successful external refund has already been observed.
create or replace function public.set_held_order_refund_state(
  p_order_id uuid,
  p_expected_status text,
  p_new_status text,
  p_new_refund_status text,
  p_who text,
  p_what text,
  p_metadata jsonb default '{}'::jsonb
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_refund_status text;
begin
  if p_new_status not in (
    'pending_escrow', 'paid', 'in_progress', 'delivered', 'completed', 'disputed', 'refunded', 'cancelled',
    'awaiting_payment', 'paid_held', 'release_pending', 'released', 'refund_pending', 'chargeback_open', 'payout_failed', 'payment_failed'
  ) then
    raise exception 'invalid_order_status: %', p_new_status using errcode = '22023';
  end if;
  if p_new_refund_status not in ('none', 'pending', 'reconciliation_required', 'refunded') then
    raise exception 'invalid_refund_status: %', p_new_refund_status using errcode = '22023';
  end if;

  select status, coalesce(refund_status, 'none')
    into v_status, v_refund_status
    from public.orders
   where id = p_order_id
   for update;
  if not found then
    raise exception 'order_not_found: %', p_order_id using errcode = 'P0001';
  end if;
  if p_new_refund_status <> 'reconciliation_required' and exists (
    select 1
      from public.settlement_unallocated_refunds evidence
      join public.settlement_unallocated_refund_resolutions resolution
        on resolution.refund_id = evidence.refund_id
     where evidence.order_id = p_order_id and resolution.state <> 'completed'
  ) then
    raise exception 'unallocated_external_refund_blocks_order_refund_transition' using errcode = 'P0001';
  end if;
  if v_status = p_new_status and v_refund_status = p_new_refund_status then return true; end if;
  if p_expected_status is not null and v_status <> p_expected_status then return false; end if;

  update public.orders
     set status = p_new_status, refund_status = p_new_refund_status, updated_at = now()
   where id = p_order_id;
  insert into public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  values (
    p_who, p_what, p_order_id,
    jsonb_build_object('status', v_status, 'refund_status', v_refund_status)::text,
    jsonb_build_object('status', p_new_status, 'refund_status', p_new_refund_status)::text,
    coalesce(p_metadata, '{}'::jsonb)
  );
  return true;
end;
$$;

create or replace function public.assert_held_order_release_allowed(p_order_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_refund_status text;
  v_order_status text;
begin
  select status, coalesce(refund_status, 'none') into v_order_status, v_refund_status
    from public.orders where id = p_order_id;
  if not found then
    raise exception 'order_not_found: %', p_order_id using errcode = 'P0001';
  end if;
  if v_order_status = 'refunded'
     or v_refund_status in ('pending', 'reconciliation_required', 'refunded') then
    raise exception 'order_refund_reconciliation_blocks_release' using errcode = 'P0001';
  end if;
  if exists (
    select 1
      from public.settlement_unallocated_refunds evidence
      join public.settlement_unallocated_refund_resolutions resolution
        on resolution.refund_id = evidence.refund_id
     where evidence.order_id = p_order_id
       and resolution.state <> 'completed'
  ) then
    raise exception 'unallocated_external_refund_blocks_release' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.settlement_refunds
     where order_id = p_order_id and state in ('pending', 'reversal_succeeded')
  ) then
    raise exception 'pending_settlement_refund_blocks_release' using errcode = 'P0001';
  end if;
  return true;
end;
$$;

create or replace function public.claim_held_order_release(
  p_order_id uuid,
  p_expected_status text,
  p_actor text,
  p_reason text
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders%rowtype;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order_not_found: %', p_order_id using errcode = 'P0001';
  end if;
  if v_order.status = 'refunded'
     or coalesce(v_order.refund_status, 'none') in ('pending', 'reconciliation_required', 'refunded')
     or exists (
       select 1
         from public.settlement_unallocated_refunds evidence
         join public.settlement_unallocated_refund_resolutions resolution
           on resolution.refund_id = evidence.refund_id
        where evidence.order_id = p_order_id and resolution.state <> 'completed'
     )
     or exists (
       select 1 from public.settlement_refunds
        where order_id = p_order_id and state in ('pending', 'reversal_succeeded')
     ) then
    raise exception 'unresolved_refund_blocks_order_release' using errcode = 'P0001';
  end if;
  if v_order.status <> p_expected_status then
    return false;
  end if;
  if v_order.status = 'release_pending' then
    return true;
  end if;
  if v_order.status not in ('delivered', 'paid_held', 'disputed', 'payout_failed') then
    raise exception 'order_status_cannot_enter_release: %', v_order.status using errcode = '22023';
  end if;

  update public.orders
     set status = 'release_pending', updated_at = now()
   where id = p_order_id;
  insert into public.settlement_audit_log (
    who, what, order_id, before_state, after_state, metadata
  ) values (
    p_actor,
    'seller_bank_payout_release_started',
    p_order_id,
    v_order.status,
    'release_pending',
    jsonb_build_object('reason', p_reason)
  );
  return true;
end;
$$;

create or replace function public.claim_unallocated_held_refund_allocation(
  p_refund_id text,
  p_order_id uuid,
  p_action text,
  p_actor text,
  p_reason text,
  p_allocations jsonb
) returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_evidence public.settlement_unallocated_refunds%rowtype;
  v_resolution public.settlement_unallocated_refund_resolutions%rowtype;
  v_order public.orders%rowtype;
  v_item jsonb;
  v_ledger public.settlement_ledger%rowtype;
  v_ledger_id uuid;
  v_amount integer;
  v_expected integer;
  v_buyer_total bigint;
  v_remaining bigint;
  v_target bigint;
  v_total bigint := 0;
  v_count integer := 0;
  v_distinct_count integer := 0;
  v_requested jsonb;
  v_normalized jsonb := '[]'::jsonb;
begin
  if p_action is null or p_action not in ('recover_seller', 'absorb_platform_loss') then
    raise exception 'invalid_external_refund_action' using errcode = '22023';
  end if;
  if nullif(trim(p_reason), '') is null or length(p_reason) > 1000 then
    raise exception 'external_refund_reason_required' using errcode = '22023';
  end if;
  if jsonb_typeof(p_allocations) <> 'array' or jsonb_array_length(p_allocations) = 0 then
    raise exception 'external_refund_allocations_required' using errcode = '22023';
  end if;

  select * into v_evidence
    from public.settlement_unallocated_refunds
   where refund_id = p_refund_id and order_id = p_order_id
   for share;
  if not found then
    raise exception 'unallocated_external_refund_not_found' using errcode = 'P0001';
  end if;
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'external_refund_order_not_found' using errcode = 'P0001';
  end if;
  select * into v_resolution
    from public.settlement_unallocated_refund_resolutions
   where refund_id = p_refund_id and order_id = p_order_id
   for update;
  if not found then
    raise exception 'external_refund_resolution_not_found' using errcode = 'P0001';
  end if;
  if v_resolution.state = 'completed' then return 'completed'; end if;
  if v_resolution.state = 'processing'
     and v_resolution.updated_at > now() - interval '5 minutes' then
    return 'in_progress';
  end if;
  if coalesce(v_order.refund_status, 'none') not in ('reconciliation_required', 'pending') then
    raise exception 'external_refund_order_is_not_quarantined' using errcode = '22023';
  end if;
  if exists (
    select 1
      from public.settlement_unallocated_refunds other_evidence
      join public.settlement_unallocated_refund_resolutions other_resolution
        on other_resolution.refund_id = other_evidence.refund_id
     where other_evidence.order_id = p_order_id
       and other_evidence.refund_id <> p_refund_id
       and other_resolution.state <> 'completed'
  ) then
    raise exception 'resolve_other_external_refunds_for_order_first' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.settlement_refunds
     where order_id = p_order_id and state in ('pending', 'reversal_succeeded')
  ) then
    raise exception 'pending_app_refund_blocks_external_allocation' using errcode = 'P0001';
  end if;

  select count(*), count(distinct allocation->>'ledger_id')
    into v_count, v_distinct_count
    from jsonb_array_elements(p_allocations) allocation;
  if v_count = 0 or v_count <> v_distinct_count then
    raise exception 'external_refund_lines_must_be_unique' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_allocations) item
     where jsonb_typeof(item) <> 'object'
        or coalesce(item->>'ledger_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or coalesce(item->>'amount_cents', '') !~ '^[1-9][0-9]*$'
  ) then
    raise exception 'external_refund_line_amounts_must_be_positive_integer_cents' using errcode = '22023';
  end if;
  select jsonb_agg(jsonb_build_object('ledger_id', x.ledger_id, 'amount_cents', x.amount_cents) order by x.ledger_id)
    into v_requested
    from jsonb_to_recordset(p_allocations) as x(ledger_id uuid, amount_cents integer);

  for v_item in
    select value from jsonb_array_elements(p_allocations)
     order by (value->>'ledger_id')::uuid
  loop
    v_ledger_id := (v_item->>'ledger_id')::uuid;
    v_amount := (v_item->>'amount_cents')::integer;
    select * into v_ledger
      from public.settlement_ledger
      where id = v_ledger_id and order_id = p_order_id and charge_id = v_evidence.charge_id
     for update;
    if not found then
      raise exception 'external_refund_line_not_found_for_order: %', v_ledger_id using errcode = 'P0001';
    end if;
    if upper(v_ledger.currency) <> upper(v_evidence.currency) then
      raise exception 'external_refund_line_currency_mismatch' using errcode = '22023';
    end if;
    if v_ledger.state in ('refunded', 'reversed', 'chargeback') then
      raise exception 'external_refund_line_is_terminal: %', v_ledger.state using errcode = '22023';
    end if;
    v_buyer_total := v_ledger.gross_amount_cents::bigint + v_ledger.buyer_fee_cents::bigint;
    v_remaining := v_buyer_total - v_ledger.buyer_refunded_cents::bigint;
    if v_remaining <= 0 or v_amount > v_remaining then
      raise exception 'external_refund_line_allocation_exceeds_remaining_amount' using errcode = '22023';
    end if;
    if v_ledger.seller_reversed_cents > v_ledger.original_amount_cents then
      raise exception 'external_refund_line_seller_recovery_exceeds_original' using errcode = '22023';
    end if;
    if v_amount = v_remaining then
      v_target := v_ledger.original_amount_cents;
    else
      v_target := least(
        v_ledger.original_amount_cents::bigint,
        round(
          v_ledger.original_amount_cents::numeric
          * (v_ledger.buyer_refunded_cents::bigint + v_amount)::numeric
          / v_buyer_total::numeric
        )::bigint
      );
    end if;
    v_expected := greatest(0, v_target - v_ledger.seller_reversed_cents::bigint)::integer;
    v_normalized := v_normalized || jsonb_build_array(jsonb_build_object(
      'ledger_id', v_ledger.id,
      'line_id', coalesce(v_ledger.order_line_id::text, v_ledger.id::text),
      'amount_cents', v_amount,
      'expected_seller_reversal_cents', v_expected,
      'seller_reversed_before_cents', v_ledger.seller_reversed_cents,
      'buyer_refunded_before_cents', v_ledger.buyer_refunded_cents
    ));
    v_total := v_total + v_amount;
  end loop;

  if v_resolution.state in ('processing', 'failed')
     and (v_resolution.action is distinct from p_action
       or v_resolution.reason is distinct from trim(p_reason)
       or (select jsonb_agg(jsonb_build_object('ledger_id', item->>'ledger_id', 'amount_cents', (item->>'amount_cents')::integer) order by item->>'ledger_id')
             from jsonb_array_elements(v_resolution.allocation_plan) item) is distinct from v_requested) then
    raise exception 'external_refund_retry_must_reuse_original_plan' using errcode = '22023';
  end if;

  if v_total <> v_evidence.amount_cents then
    raise exception 'external_refund_allocations_must_equal_provider_amount' using errcode = '22023';
  end if;

  update public.settlement_unallocated_refund_resolutions
     set action = p_action,
         state = 'processing',
         actor = p_actor,
         reason = trim(p_reason),
          allocation_plan = v_normalized,
         attempt_count = attempt_count + 1,
         last_error = null,
         updated_at = now(),
         completed_at = null
   where refund_id = p_refund_id;
  return 'claimed';
end;
$$;

create or replace function public.complete_unallocated_held_refund_allocation(
  p_refund_id text,
  p_actor text,
  p_results jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_evidence public.settlement_unallocated_refunds%rowtype;
  v_resolution public.settlement_unallocated_refund_resolutions%rowtype;
  v_order public.orders%rowtype;
  v_plan jsonb;
  v_result jsonb;
  v_ledger public.settlement_ledger%rowtype;
  v_ledger_id uuid;
  v_plan_count integer := 0;
  v_result_count integer := 0;
  v_plan_amount integer;
  v_expected integer;
  v_before_reversed integer;
  v_before_buyer_refunded integer;
  v_actual integer;
  v_shortfall integer;
  v_platform_loss integer;
  v_reversal_id text;
  v_result_total bigint := 0;
  v_unresolved_other boolean;
  v_full_order boolean := false;
  v_before_state jsonb;
  v_after_status text;
  v_after_refund_status text;
  v_is_first_line boolean := true;
begin
  select * into v_evidence
    from public.settlement_unallocated_refunds
   where refund_id = p_refund_id
   for share;
  if not found then
    raise exception 'unallocated_external_refund_not_found' using errcode = 'P0001';
  end if;
  -- Match the order-before-resolution lock order used by the claim RPC.
  select * into v_order from public.orders where id = v_evidence.order_id for update;
  if not found then
    raise exception 'external_refund_order_not_found' using errcode = 'P0001';
  end if;
  select * into v_resolution
    from public.settlement_unallocated_refund_resolutions
   where refund_id = p_refund_id
   for update;
  if not found then
    raise exception 'external_refund_resolution_not_found' using errcode = 'P0001';
  end if;
  if v_resolution.state = 'completed' then
    return coalesce(v_resolution.result, '[]'::jsonb);
  end if;
  if v_resolution.state <> 'processing' then
    raise exception 'external_refund_resolution_not_processing' using errcode = '22023';
  end if;
  if v_resolution.actor is distinct from p_actor then
    raise exception 'external_refund_allocation_actor_mismatch' using errcode = '55000';
  end if;
  if jsonb_typeof(p_results) <> 'array' then
    raise exception 'external_refund_results_must_be_array' using errcode = '22023';
  end if;
  v_before_state := jsonb_build_object('status', v_order.status, 'refund_status', coalesce(v_order.refund_status, 'none'));

  select count(*) into v_plan_count from jsonb_array_elements(v_resolution.allocation_plan);
  select count(*) into v_result_count from jsonb_array_elements(p_results);
  if v_plan_count = 0 or v_plan_count <> v_result_count then
    raise exception 'external_refund_result_count_mismatch' using errcode = '22023';
  end if;
  if (select count(distinct value->>'ledger_id') from jsonb_array_elements(p_results)) <> v_result_count then
    raise exception 'external_refund_results_must_be_unique' using errcode = '22023';
  end if;

  for v_plan in select value from jsonb_array_elements(v_resolution.allocation_plan) loop
    v_ledger_id := (v_plan->>'ledger_id')::uuid;
    select value into v_result
      from jsonb_array_elements(p_results)
     where value->>'ledger_id' = v_plan->>'ledger_id';
    if v_result is null then
      raise exception 'external_refund_result_missing_line' using errcode = '22023';
    end if;

    v_plan_amount := (v_plan->>'amount_cents')::integer;
    v_expected := (v_plan->>'expected_seller_reversal_cents')::integer;
    v_before_reversed := (v_plan->>'seller_reversed_before_cents')::integer;
    v_before_buyer_refunded := (v_plan->>'buyer_refunded_before_cents')::integer;
    v_actual := coalesce((v_result->>'actual_seller_reversal_cents')::integer, 0);
    v_shortfall := coalesce((v_result->>'seller_reversal_shortfall_cents')::integer, 0);
    v_platform_loss := coalesce((v_result->>'platform_loss_cents')::integer, 0);
    v_reversal_id := nullif(v_result->>'reversal_id', '');

    if (v_result->>'amount_cents')::integer <> v_plan_amount
       or (v_result->>'expected_seller_reversal_cents')::integer <> v_expected
       or v_actual < 0 or v_actual > v_expected
       or v_shortfall <> (case when v_resolution.action = 'recover_seller' then v_expected - v_actual else 0 end)
       or v_platform_loss <> v_plan_amount - v_actual then
      raise exception 'external_refund_result_does_not_match_allocation_plan' using errcode = '22023';
    end if;
    if (v_actual > 0 and v_reversal_id is null)
       or (v_resolution.action = 'absorb_platform_loss' and v_actual <> 0) then
      raise exception 'external_refund_reversal_result_invalid' using errcode = '22023';
    end if;

    select * into v_ledger
      from public.settlement_ledger
     where id = v_ledger_id and order_id = v_evidence.order_id and charge_id = v_evidence.charge_id
     for update;
    if not found or v_ledger.seller_reversed_cents <> v_before_reversed
       or v_ledger.buyer_refunded_cents <> v_before_buyer_refunded
       or v_ledger.state not in ('held', 'release_pending', 'released', 'payout_failed') then
      raise exception 'external_refund_line_changed_during_allocation' using errcode = 'P0001';
    end if;
    if v_plan_amount > v_ledger.gross_amount_cents + v_ledger.buyer_fee_cents - v_ledger.buyer_refunded_cents then
      raise exception 'external_refund_line_buyer_balance_changed_during_allocation' using errcode = '22023';
    end if;
    if v_actual > v_ledger.original_amount_cents - v_ledger.seller_reversed_cents then
      raise exception 'external_refund_actual_reversal_exceeds_line_balance' using errcode = '22023';
    end if;
    if v_actual = 0 and v_reversal_id is not null then
      raise exception 'external_refund_zero_reversal_has_provider_id' using errcode = '22023';
    end if;

    update public.settlement_ledger
       set amount_cents = greatest(0, v_ledger.original_amount_cents - v_ledger.seller_reversed_cents - v_actual),
           seller_reversed_cents = v_ledger.seller_reversed_cents + v_actual,
           gross_refunded_cents = v_ledger.gross_refunded_cents + v_plan_amount,
           buyer_refunded_cents = v_ledger.buyer_refunded_cents + v_plan_amount,
           state = case
             when v_ledger.buyer_refunded_cents + v_plan_amount >= v_ledger.gross_amount_cents + v_ledger.buyer_fee_cents then 'refunded'
             else v_ledger.state
           end,
           refund_id = v_evidence.refund_id,
           transfer_reversal_id = coalesce(v_reversal_id, v_ledger.transfer_reversal_id),
           updated_at = now()
     where id = v_ledger.id;

    -- `stripe_refund_id` is globally unique on the historical table. Keep it
    -- on the one-line summary only; external_refund_id maps each ledger line.
    insert into public.settlement_refunds (
      ledger_id, order_id, amount_cents, seller_reversal_amount_cents,
      seller_reversal_shortfall_cents, platform_loss_cents,
      stripe_transfer_reversal_id, stripe_refund_id, external_refund_id,
      order_status_before, refund_status_before, state, created_by, reason
    ) values (
      v_ledger.id, v_evidence.order_id, v_plan_amount, v_actual,
      v_shortfall, v_platform_loss, v_reversal_id,
      case when v_is_first_line then v_evidence.refund_id else null end,
      v_evidence.refund_id,
      v_evidence.order_status_before, v_evidence.refund_status_before,
      'succeeded', p_actor,
      format('External Stripe refund %s: %s', v_evidence.refund_id, v_resolution.reason)
    );
    v_is_first_line := false;
    v_result_total := v_result_total + v_plan_amount;
  end loop;

  if v_result_total <> v_evidence.amount_cents then
    raise exception 'external_refund_final_amount_mismatch' using errcode = '22023';
  end if;

  update public.settlement_unallocated_refund_resolutions
     set state = 'completed',
         actor = p_actor,
         result = p_results,
         last_error = null,
         updated_at = now(),
         completed_at = now()
   where refund_id = p_refund_id;

  select exists (
    select 1
      from public.settlement_unallocated_refunds evidence
      join public.settlement_unallocated_refund_resolutions resolution
        on resolution.refund_id = evidence.refund_id
     where evidence.order_id = v_evidence.order_id
       and resolution.state <> 'completed'
  ) or exists (
    select 1 from public.settlement_refunds
     where order_id = v_evidence.order_id and state in ('pending', 'reversal_succeeded')
  ) into v_unresolved_other;

  select not exists (
    select 1 from public.settlement_ledger
     where order_id = v_evidence.order_id
       and state not in ('refunded', 'reversed')
  ) into v_full_order;

  if v_full_order and coalesce(v_order.trust_discount_tokens, 0) > 0
     and coalesce(v_order.trust_discount_status, 'none') <> 'refunded' then
    if public.refund_service_discount_after_payment(
      v_order.id, format('Full Stripe refund %s', v_evidence.refund_id)
    ) is not true then
      raise exception 'trust_discount_refund_not_confirmed' using errcode = 'P0001';
    end if;
  end if;

  v_after_status := case when v_full_order then 'refunded' else v_order.status end;
  v_after_refund_status := case
    when v_unresolved_other then 'reconciliation_required'
    when v_full_order then 'refunded'
    -- A local refund may have been pending when this external refund was
    -- first observed, then completed before allocation. Do not restore that
    -- stale transient state after every refund is reconciled.
    when v_evidence.refund_status_before = 'pending' then 'none'
    else coalesce(v_evidence.refund_status_before, 'none')
  end;
  if v_after_status is distinct from v_order.status
     or v_after_refund_status is distinct from coalesce(v_order.refund_status, 'none') then
    update public.orders
       set status = v_after_status,
           refund_status = v_after_refund_status,
           updated_at = now()
     where id = v_evidence.order_id;
  end if;

  if v_full_order then
    update public.disputes
       set status = 'resolved', closed_at = now(), updated_at = now()
     where order_id = v_evidence.order_id
       and status = 'reviewing'
       and resolved_in_favour_of in ('buyer', 'split');
  end if;

  insert into public.settlement_audit_log (
    who, what, order_id, before_state, after_state, metadata
  ) values (
    p_actor,
    'stripe_external_refund_allocated',
    v_evidence.order_id,
    v_before_state::text,
    jsonb_build_object('status', v_after_status, 'refund_status', v_after_refund_status)::text,
    jsonb_build_object(
      'refund_id', v_evidence.refund_id,
      'charge_id', v_evidence.charge_id,
      'action', v_resolution.action,
      'reason', v_resolution.reason,
      'allocations', p_results,
      'unresolved_external_refunds_remain', v_unresolved_other,
      'full_order_refund', v_full_order
    )
  );
  return p_results;
end;
$$;

create or replace function public.fail_unallocated_held_refund_allocation(
  p_refund_id text,
  p_error text
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.settlement_unallocated_refund_resolutions
     set state = 'failed',
         last_error = left(coalesce(p_error, 'Unknown external refund allocation error'), 1000),
         updated_at = now()
   where refund_id = p_refund_id and state = 'processing';
  return found;
end;
$$;

-- Make payout completion itself respect the order-scoped reconciliation gate.
-- A Stripe payout that already completed remains release_pending locally until
-- the external refund is allocated; the cron can then safely confirm it again.
create or replace function public.finalize_held_order_payout(
  p_order_id uuid,
  p_payout_id text,
  p_stripe_account_id text
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_buyer_id uuid;
  v_seller_id uuid;
  v_title text;
  v_status text;
  v_refund_status text;
  v_claimed uuid;
begin
  select buyer_id, seller_id, title, status, coalesce(refund_status, 'none')
    into v_buyer_id, v_seller_id, v_title, v_status, v_refund_status
    from public.orders
   where id = p_order_id
   for update;
  if not found then
    raise exception 'order_not_found: %', p_order_id using errcode = 'P0001';
  end if;

  if v_status = 'refunded'
     or v_refund_status in ('pending', 'reconciliation_required', 'refunded')
     or exists (
       select 1
         from public.settlement_unallocated_refunds evidence
         join public.settlement_unallocated_refund_resolutions resolution
           on resolution.refund_id = evidence.refund_id
        where evidence.order_id = p_order_id and resolution.state <> 'completed'
      )
      or exists (
        select 1 from public.settlement_refunds
         where order_id = p_order_id and state in ('pending', 'reversal_succeeded')
      ) then
    return false;
  end if;

  if not exists (
    select 1 from public.settlement_ledger
     where order_id = p_order_id
       and payout_id = p_payout_id
       and stripe_account_id = p_stripe_account_id
       and state in ('release_pending', 'released')
  ) then
    return false;
  end if;

  update public.settlement_ledger
     set state = 'released', updated_at = now()
   where order_id = p_order_id
     and payout_id = p_payout_id
     and stripe_account_id = p_stripe_account_id
     and state = 'release_pending';

  if exists (
    select 1 from public.settlement_ledger
     where order_id = p_order_id
       and state not in ('released', 'refunded', 'reversed')
  ) then
    return false;
  end if;
  insert into public.settlement_order_finalizations (order_id, payout_id, stripe_account_id)
  values (p_order_id, p_payout_id, p_stripe_account_id)
  on conflict (order_id) do nothing
  returning order_id into v_claimed;
  if v_claimed is null then return true; end if;

  update public.orders
     set status = 'released',
         released_at = now(),
         escrow_released_at = now(),
         updated_at = now()
   where id = p_order_id;

  update public.disputes
     set status = 'resolved', closed_at = now(), updated_at = now()
   where order_id = p_order_id
     and status = 'reviewing'
     and resolved_in_favour_of in ('seller', 'split');

  if v_seller_id is not null then
    perform public.issue_trust(
      v_seller_id,
      100,
      'complete_order',
      p_order_id,
      format('Marketplace order payout completed: %s', coalesce(v_title, p_order_id::text))
    );
  end if;

  insert into public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  values (
    'system', 'seller_bank_payout_paid', p_order_id, 'release_pending', 'released',
    jsonb_build_object('payout_id', p_payout_id, 'stripe_account_id', p_stripe_account_id)
  );
  return true;
end;
$$;

revoke all on function public.record_unallocated_held_refund(text, text, uuid, integer, text, timestamptz, text, jsonb, text) from public, anon, authenticated;
revoke all on function public.mark_unallocated_held_refund_alert_sent(text) from public, anon, authenticated;
revoke all on function public.claim_unallocated_held_refund_alert(text) from public, anon, authenticated;
revoke all on function public.release_unallocated_held_refund_alert_claim(text) from public, anon, authenticated;
revoke all on function public.assert_held_order_release_allowed(uuid) from public, anon, authenticated;
revoke all on function public.claim_held_order_release(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.claim_unallocated_held_refund_allocation(text, uuid, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.complete_unallocated_held_refund_allocation(text, text, jsonb) from public, anon, authenticated;
revoke all on function public.fail_unallocated_held_refund_allocation(text, text) from public, anon, authenticated;
revoke all on function public.finalize_held_order_payout(uuid, text, text) from public, anon, authenticated;

grant execute on function public.record_unallocated_held_refund(text, text, uuid, integer, text, timestamptz, text, jsonb, text) to service_role;
grant execute on function public.mark_unallocated_held_refund_alert_sent(text) to service_role;
grant execute on function public.claim_unallocated_held_refund_alert(text) to service_role;
grant execute on function public.release_unallocated_held_refund_alert_claim(text) to service_role;
grant execute on function public.assert_held_order_release_allowed(uuid) to service_role;
grant execute on function public.claim_held_order_release(uuid, text, text, text) to service_role;
grant execute on function public.claim_unallocated_held_refund_allocation(text, uuid, text, text, text, jsonb) to service_role;
grant execute on function public.complete_unallocated_held_refund_allocation(text, text, jsonb) to service_role;
grant execute on function public.fail_unallocated_held_refund_allocation(text, text) to service_role;
grant execute on function public.finalize_held_order_payout(uuid, text, text) to service_role;
