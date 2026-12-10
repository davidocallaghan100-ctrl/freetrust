-- Local additive workflow for one fail-closed CJ supplier product.
-- No IOSS values are stored: the supplier request is fixed to no-IOSS in code.
-- Do not apply until tests/review pass; the app must verify the seller against
-- the official CRO API on every public read and checkout. Product evidence and
-- normal returns/withdrawal gates remain separate publication requirements.

alter table public.cj_supplier_catalogue
  add column if not exists fx_usd_to_eur_rate numeric(14, 8)
    check (fx_usd_to_eur_rate is null or fx_usd_to_eur_rate > 0),
  add column if not exists max_supplier_payment_usd_cents integer
    check (max_supplier_payment_usd_cents is null or max_supplier_payment_usd_cents > 0),
  add column if not exists shipping_estimate text,
  add column if not exists last_sync_error_code text,
  add column if not exists stock_auto_restore_eligible boolean not null default false,
  add column if not exists legal_product_category text,
  add column if not exists product_characteristics text,
  add column if not exists seller_legal_name text,
  add column if not exists seller_display_name text,
  add column if not exists seller_registered_address text,
  add column if not exists seller_contact_email text,
  add column if not exists delivery_disclosure text,
  add column if not exists price_and_charges_disclosure text,
  add column if not exists withdrawal_period_days integer
    check (withdrawal_period_days is null or withdrawal_period_days = 14),
  add column if not exists returns_arrangements_evidence jsonb not null default '{}'::jsonb,
  add column if not exists returns_arrangements_verified_at timestamptz,
  add column if not exists returns_arrangements_verified_by uuid references auth.users(id) on delete restrict,
  add column if not exists product_compliance_evidence jsonb not null default '{}'::jsonb,
  add column if not exists product_evidence_verified_at timestamptz,
  add column if not exists product_evidence_verified_by uuid references auth.users(id) on delete restrict;

-- Approval booleans remain in the already-applied schema for compatibility,
-- but neither compliance_approved nor returns_policy_approved is evidence.
create or replace function public.cj_product_compliance_evidence_complete(p_evidence jsonb)
returns boolean
language plpgsql
immutable
parallel safe
set search_path = pg_catalog, public
as $$
declare
  v_role text;
  v_applicability text;
  v_item jsonb;
begin
  if jsonb_typeof(p_evidence) is distinct from 'object'
    or p_evidence->>'schemaVersion' is distinct from '1'
    or coalesce(length(btrim(p_evidence->>'manufacturerName')), 0) < 2
    or coalesce(p_evidence->>'manufacturerCountryCode', '') !~ '^[A-Z]{2}$'
    or coalesce(p_evidence->>'manufacturerEvidenceReference', '') !~ '^https://[^[:space:]]+$'
    or coalesce(length(btrim(p_evidence->>'productEvidenceReferences')), 0) = 0
    or coalesce(p_evidence->>'categoryRuleReference', '') !~ '^https://[^[:space:]]+$'
    or coalesce(length(btrim(p_evidence->>'categoryAssessment')), 0) < 30 then
    return false;
  end if;

  v_role := coalesce(p_evidence->>'responsiblePersonRole', '');
  if v_role not in ('manufacturer', 'authorised_representative', 'importer', 'not_applicable') then
    return false;
  end if;
  if v_role = 'not_applicable' then
    if coalesce(length(btrim(p_evidence->>'responsiblePersonNotApplicableReason')), 0) < 20 then
      return false;
    end if;
  elsif coalesce(length(btrim(p_evidence->>'responsiblePersonName')), 0) < 2
    or coalesce(p_evidence->>'responsiblePersonEvidenceReference', '') !~ '^https://[^[:space:]]+$' then
    return false;
  end if;

  if jsonb_typeof(p_evidence->'productEvidenceReferences') is distinct from 'array'
    or jsonb_array_length(p_evidence->'productEvidenceReferences') < 1
    or jsonb_array_length(p_evidence->'productEvidenceReferences') > 20 then
    return false;
  end if;
  for v_item in select value from jsonb_array_elements(p_evidence->'productEvidenceReferences') as evidence(value) loop
    if jsonb_typeof(v_item) is distinct from 'string'
      or coalesce(v_item #>> '{}', '') !~ '^https://[^[:space:]]+$' then
      return false;
    end if;
  end loop;

  v_applicability := coalesce(p_evidence->>'ceMarkingApplicability', '');
  if v_applicability = 'required' then
    if coalesce(p_evidence->>'ceEvidenceReference', '') !~ '^https://[^[:space:]]+$' then
      return false;
    end if;
  elsif v_applicability = 'not_required' then
    if coalesce(length(btrim(p_evidence->>'ceNotRequiredReason')), 0) < 20 then
      return false;
    end if;
  else
    return false;
  end if;

  v_applicability := coalesce(p_evidence->>'safetyInformationApplicability', '');
  if v_applicability = 'required' then
    if coalesce(length(btrim(p_evidence->>'safetyInformationLanguage')), 0) < 2
      or coalesce(p_evidence->>'safetyInformationEvidenceReference', '') !~ '^https://[^[:space:]]+$' then
      return false;
    end if;
  elsif v_applicability = 'not_required' then
    if coalesce(length(btrim(p_evidence->>'safetyInformationNotRequiredReason')), 0) < 20 then
      return false;
    end if;
  else
    return false;
  end if;

  if jsonb_typeof(p_evidence->'additionalRequirements') is distinct from 'array'
    or jsonb_array_length(p_evidence->'additionalRequirements') > 30 then
    return false;
  end if;
  for v_item in select value from jsonb_array_elements(p_evidence->'additionalRequirements') as requirement(value) loop
    if jsonb_typeof(v_item) is distinct from 'object'
      or coalesce(length(btrim(v_item->>'name')), 0) < 2 then
      return false;
    end if;
    v_applicability := coalesce(v_item->>'applicability', '');
    if v_applicability = 'required' then
      if coalesce(v_item->>'evidenceReference', '') !~ '^https://[^[:space:]]+$' then
        return false;
      end if;
    elsif v_applicability = 'not_required' then
      if coalesce(length(btrim(v_item->>'rationale')), 0) < 20 then
        return false;
      end if;
    else
      return false;
    end if;
  end loop;

  return true;
exception when others then
  return false;
end;
$$;

-- Product copy cannot override the fixed statutory rights language shown by
-- the application. Reject explicit contradictory claims in any free-text field
-- displayed to buyers.
create or replace function public.cj_catalogue_copy_has_conflicting_return_claims(p_text text)
returns boolean
language sql
immutable
parallel safe
set search_path = pg_catalog
as $$
  select coalesce(p_text, '') ~* (
    'all sales (are )?final|final sale|no[[:space:]]+(returns?|refunds?|withdrawals?)'
    || '|not accepted[[:space:]]+(returns?|refunds?|withdrawals?)'
    || '|non[-[:space:]]?(returnable|refundable)'
    || '|(return|refund|withdrawal|cancellation)[[:space:]]+(period|window|deadline)[^.!?]{0,100}([1-9]|1[0-3])[[:space:]]*days?'
    || '|(must|have to|need to)[[:space:]]+(request|return|send|notify)[^.!?]{0,100}([1-9]|1[0-3])[[:space:]]*days?'
    || '|(buyer|consumer|customer)[[:space:]]+(is|are|will be)[[:space:]]+responsible for (all|any) return costs'
    || '|(email|contact us)[[:space:]]+(is|must be)[[:space:]]+(the )?(only|exclusive)[[:space:]]+(way|method|means)'
    || '|(statutory|consumer) rights[[:space:]]+(are|is|have been)[[:space:]]+(waived|excluded|given up)'
    || '|(defective|faulty|non[-[:space:]]?conforming)[[:alnum:]_-]*[^.!?]{0,120}(buyer|consumer|customer)[^.!?]{0,120}return costs?'
  );
$$;

revoke all on function public.cj_catalogue_copy_has_conflicting_return_claims(text) from public, anon, authenticated;
grant execute on function public.cj_catalogue_copy_has_conflicting_return_claims(text) to service_role;

-- The public policy text is fixed in code. This evidence object contains only
-- reviewed operational facts: a complete destination, route, payer and (only
-- when the consumer bears a non-postal return cost) its documented estimate.
create or replace function public.cj_product_returns_arrangements_complete(p_evidence jsonb)
returns boolean
language plpgsql
immutable
parallel safe
set search_path = pg_catalog, public
as $$
declare
  v_address jsonb;
  v_lines jsonb;
  v_line jsonb;
  v_references jsonb;
  v_reference jsonb;
  v_estimate jsonb;
  v_returnable_by_post boolean;
  v_cost_payer text;
begin
  if jsonb_typeof(p_evidence) is distinct from 'object'
    or p_evidence->>'schemaVersion' is distinct from '1' then
    return false;
  end if;

  v_address := p_evidence->'returnAddress';
  v_lines := v_address->'addressLines';
  if jsonb_typeof(v_address) is distinct from 'object'
    or coalesce(length(btrim(v_address->>'recipient')), 0) < 2
    or coalesce(length(btrim(v_address->>'recipient')), 0) > 200
    or coalesce(v_address->>'recipient', '') ~* '(^|[^[:alnum:]])(tbd|tbc|unknown|not provided|not available|placeholder|sample address|example address)([^[:alnum:]]|$)'
    or jsonb_typeof(v_lines) is distinct from 'array'
    or jsonb_array_length(v_lines) < 1
    or jsonb_array_length(v_lines) > 3
    or coalesce(length(btrim(v_address->>'locality')), 0) < 2
    or coalesce(length(btrim(v_address->>'locality')), 0) > 120
    or coalesce(v_address->>'locality', '') ~* '(^|[^[:alnum:]])(tbd|tbc|unknown|not provided|not available|placeholder|sample address|example address)([^[:alnum:]]|$)'
    or coalesce(length(btrim(v_address->>'postalCode')), 0) < 2
    or coalesce(length(btrim(v_address->>'postalCode')), 0) > 32
    or coalesce(v_address->>'postalCode', '') ~* '(^|[^[:alnum:]])(tbd|tbc|unknown|not provided|not available|placeholder|sample address|example address)([^[:alnum:]]|$)'
    or coalesce(v_address->>'countryCode', '') !~ '^[A-Z]{2}$'
    or (v_address->'administrativeArea' is not null
        and jsonb_typeof(v_address->'administrativeArea') <> 'null'
        and coalesce(length(btrim(v_address->>'administrativeArea')), 0) not between 2 and 120) then
    return false;
  end if;

  for v_line in select value from jsonb_array_elements(v_lines) as line(value) loop
    if jsonb_typeof(v_line) is distinct from 'string'
      or coalesce(length(btrim(v_line #>> '{}')), 0) not between 2 and 200
      or coalesce(v_line #>> '{}', '') ~* '(^|[^[:alnum:]])(tbd|tbc|unknown|not provided|not available|placeholder|sample address|example address)([^[:alnum:]]|$)' then
      return false;
    end if;
  end loop;

  if coalesce(p_evidence->>'returnMethod', '') not in ('postal', 'courier', 'collection')
    or jsonb_typeof(p_evidence->'normallyReturnableByPost') is distinct from 'boolean' then
    return false;
  end if;
  v_returnable_by_post := (p_evidence->>'normallyReturnableByPost')::boolean;
  v_cost_payer := p_evidence->>'changeOfMindReturnCostPayer';
  if coalesce(v_cost_payer, '') not in ('consumer', 'trader') then
    return false;
  end if;

  v_estimate := p_evidence->'nonPostalReturnCostEstimate';
  if not v_returnable_by_post and v_cost_payer = 'consumer' then
    if jsonb_typeof(v_estimate) is distinct from 'object'
      or coalesce(v_estimate->>'amountEurCents', '') !~ '^[0-9]{1,15}$'
      or coalesce(v_estimate->>'basis', '') not in ('estimate', 'maximum') then
      return false;
    end if;
  elsif v_estimate is not null and jsonb_typeof(v_estimate) <> 'null' then
    return false;
  end if;

  v_references := p_evidence->'evidenceReferences';
  if jsonb_typeof(v_references) is distinct from 'array'
    or jsonb_array_length(v_references) < 1
    or jsonb_array_length(v_references) > 10
    or coalesce(length(btrim(p_evidence->>'assessment')), 0) not between 30 and 2000
    or coalesce(p_evidence->>'assessment', '') ~* '(^|[^[:alnum:]])(tbd|tbc|unknown|not provided|not available|placeholder|sample address|example address)([^[:alnum:]]|$)' then
    return false;
  end if;
  for v_reference in select value from jsonb_array_elements(v_references) as reference(value) loop
    if jsonb_typeof(v_reference) is distinct from 'string'
      or coalesce(v_reference #>> '{}', '') !~ '^https://[^[:space:]]+$' then
      return false;
    end if;
  end loop;

  return true;
exception when others then
  return false;
end;
$$;

revoke all on function public.cj_product_returns_arrangements_complete(jsonb) from public, anon, authenticated;
grant execute on function public.cj_product_returns_arrangements_complete(jsonb) to service_role;

revoke all on function public.cj_product_compliance_evidence_complete(jsonb) from public, anon, authenticated;
grant execute on function public.cj_product_compliance_evidence_complete(jsonb) to service_role;

alter table public.cj_supplier_catalogue
  drop constraint if exists cj_supplier_catalogue_live_payment_guard,
  drop constraint if exists cj_supplier_catalogue_public_guard;
alter table public.cj_supplier_catalogue
  add constraint cj_supplier_catalogue_public_guard check (
    not is_public or (
      status = 'active' and destination_country_code = 'IE'
      and verified_stock > 0 and inventory_checked_at is not null and shipping_checked_at is not null
      and supplier_unit_cost_usd_cents is not null and supplier_unit_cost_usd_cents > 0
      and shipping_cost_usd_cents is not null and shipping_cost_usd_cents >= 0
      and landed_cost_eur_cents is not null and landed_cost_eur_cents > 0
      and retail_price_eur_cents is not null and retail_price_eur_cents > 0
      and retail_price_eur_cents::bigint * 80 >= landed_cost_eur_cents::bigint * 100
      and fx_usd_to_eur_rate is not null and max_supplier_payment_usd_cents is not null
      and tax_policy_approved and pricing_approved
      and length(btrim(coalesce(legal_product_category, ''))) >= 2
      and length(btrim(coalesce(product_characteristics, ''))) >= 20
      and length(btrim(coalesce(seller_legal_name, ''))) >= 2
      and length(btrim(coalesce(seller_display_name, ''))) >= 2
      and length(btrim(coalesce(seller_registered_address, ''))) >= 12
      and coalesce(seller_contact_email, '') ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]{2,}$'
      -- These columns are display claims, not proof. Application public-read and
      -- checkout paths require a fresh exact match against the official CRO API.
      and length(btrim(coalesce(delivery_disclosure, ''))) >= 20
      and length(btrim(coalesce(price_and_charges_disclosure, ''))) >= 20
       and withdrawal_period_days is not null and withdrawal_period_days = 14
      and returns_arrangements_verified_at is not null and returns_arrangements_verified_by is not null
      and public.cj_product_returns_arrangements_complete(returns_arrangements_evidence)
      and not public.cj_catalogue_copy_has_conflicting_return_claims(title)
      and not public.cj_catalogue_copy_has_conflicting_return_claims(variant_label)
      and not public.cj_catalogue_copy_has_conflicting_return_claims(category)
      and not public.cj_catalogue_copy_has_conflicting_return_claims(legal_product_category)
      and not public.cj_catalogue_copy_has_conflicting_return_claims(product_characteristics)
      and not public.cj_catalogue_copy_has_conflicting_return_claims(delivery_disclosure)
      and not public.cj_catalogue_copy_has_conflicting_return_claims(price_and_charges_disclosure)
      and not public.cj_catalogue_copy_has_conflicting_return_claims(shipping_estimate)
      and product_evidence_verified_at is not null and product_evidence_verified_by is not null
      and public.cj_product_compliance_evidence_complete(product_compliance_evidence)
    )
  );

comment on column public.cj_supplier_catalogue.compliance_approved is
  'Legacy compatibility only; public publication requires product_compliance_evidence and a dated reviewer, not this flag.';
comment on column public.cj_supplier_catalogue.returns_policy_approved is
  'Legacy compatibility only; public publication requires explicit withdrawal/returns terms, not this flag.';
comment on column public.cj_supplier_catalogue.seller_legal_name is
  'Unverified display claim only; never treated as seller-of-record API proof or used to enable public sale.';
comment on column public.cj_supplier_catalogue.seller_registered_address is
  'Display claim only; the application requires an exact match to a live official CRO API response and never treats this column as identity proof.';
comment on column public.cj_supplier_catalogue.returns_arrangements_evidence is
  'Private evidence-backed product return destination, route, change-of-mind cost payer and any required non-postal cost estimate; never a legal-policy text field.';
comment on column public.cj_supplier_catalogue.returns_arrangements_verified_at is
  'Required timestamp of the current product-specific return-arrangement review; application freshness gate is one year.';
comment on column public.cj_supplier_catalogue.returns_arrangements_verified_by is
  'Required authenticated reviewer reference for product-specific return arrangements.';

-- David approved a one-product launch, not a bulk catalogue rollout.
create unique index if not exists cj_supplier_one_public_product_per_country_idx
  on public.cj_supplier_catalogue (destination_country_code)
  where is_public = true;

alter table public.cj_supplier_orders
  add column if not exists paid_at timestamptz,
  add column if not exists cj_step text not null default 'awaiting_payment',
  add column if not exists cj_claim_token uuid,
  add column if not exists cj_claim_expires_at timestamptz,
  add column if not exists cj_claim_attempts integer not null default 0 check (cj_claim_attempts >= 0),
  add column if not exists cj_parent_order_id text,
  add column if not exists cj_pay_id text,
  add column if not exists cj_supplier_payment_usd_cents integer
    check (cj_supplier_payment_usd_cents is null or cj_supplier_payment_usd_cents >= 0),
  add column if not exists fx_usd_to_eur_rate numeric(14, 8)
    check (fx_usd_to_eur_rate is null or fx_usd_to_eur_rate > 0),
  add column if not exists tracking_provider text,
  add column if not exists tracking_url text,
  add column if not exists shipped_at timestamptz,
  add column if not exists delivered_at timestamptz,
  add column if not exists catalogue_snapshot jsonb not null default '{}'::jsonb,
  add column if not exists refund_claim_token uuid,
  add column if not exists refund_claim_expires_at timestamptz,
  add column if not exists refund_attempts integer not null default 0 check (refund_attempts between 0 and 4),
  add column if not exists refund_next_attempt_at timestamptz not null default now(),
  add column if not exists stripe_refund_id text unique,
  add column if not exists refund_completed_at timestamptz,
  add column if not exists refund_last_error_code text,
  add column if not exists refund_notice_status text not null default 'not_required'
    check (refund_notice_status in ('not_required', 'pending', 'sending', 'sent', 'failed')),
  add column if not exists refund_notice_claim_token uuid,
  add column if not exists refund_notice_claim_expires_at timestamptz,
  add column if not exists refund_notice_attempts integer not null default 0 check (refund_notice_attempts between 0 and 4),
  add column if not exists refund_notice_next_attempt_at timestamptz not null default now(),
  add column if not exists refund_notice_last_error_code text,
  add column if not exists refund_notice_sent_at timestamptz;

alter table public.cj_supplier_orders
  drop constraint if exists cj_supplier_orders_status_check;
alter table public.cj_supplier_orders
  add constraint cj_supplier_orders_status_check check (status in (
    'checkout_pending', 'paid', 'processing', 'sandbox_created', 'refund_processing',
    'reconciliation_required', 'supplier_payment_pending', 'fulfilled',
    'shipped', 'delivered', 'refund_required', 'refunded', 'cancelled'
  ));

alter table public.cj_supplier_orders
  drop constraint if exists cj_supplier_orders_cj_step_check;
alter table public.cj_supplier_orders
  add constraint cj_supplier_orders_cj_step_check check (cj_step in (
    'awaiting_payment', 'ready_to_create', 'create_started', 'order_created',
    'cart_started', 'cart_added', 'confirm_started', 'cart_confirmed',
    'parent_started', 'parent_generated', 'payment_started', 'paid',
    'submitted', 'shipped', 'delivered', 'refund_started', 'refund_pending',
    'refund_retry', 'refunded', 'reconciliation_required'
  ));

alter table public.cj_supplier_orders enable row level security;
revoke all on public.cj_supplier_orders from anon, authenticated;
grant all on public.cj_supplier_orders to service_role;

create index if not exists cj_supplier_orders_processing_idx
  on public.cj_supplier_orders (status, cj_claim_expires_at, created_at)
  where status in ('paid', 'processing');

create or replace function public.claim_cj_supplier_orders(
  p_limit integer default 5,
  p_lease_seconds integer default 600
)
returns setof public.cj_supplier_orders
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with candidates as (
    select o.id
    from public.cj_supplier_orders as o
    where (
      o.status = 'paid'
      or (o.status = 'processing' and (o.cj_claim_expires_at is null or o.cj_claim_expires_at <= now()))
    )
    order by o.created_at asc
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 5), 10))
  )
  update public.cj_supplier_orders as o
  set status = 'processing',
      cj_claim_token = gen_random_uuid(),
      cj_claim_expires_at = now() + make_interval(secs => greatest(60, least(coalesce(p_lease_seconds, 600), 1800))),
      cj_claim_attempts = o.cj_claim_attempts + 1,
      updated_at = now()
  from candidates as c
  where o.id = c.id
  returning o.*;
end;
$$;

revoke all on function public.claim_cj_supplier_orders(integer, integer) from public, anon, authenticated;
grant execute on function public.claim_cj_supplier_orders(integer, integer) to service_role;

comment on function public.claim_cj_supplier_orders(integer, integer)
  is 'Atomically leases only paid CJ supplier orders for a service-role worker; provider retries must reconcile first.';

create index if not exists cj_supplier_orders_refund_work_idx
  on public.cj_supplier_orders (status, refund_next_attempt_at, refund_claim_expires_at)
  where status in ('refund_required', 'refund_processing');
create index if not exists cj_supplier_orders_refund_notice_work_idx
  on public.cj_supplier_orders (refund_notice_status, refund_notice_next_attempt_at, refund_notice_claim_expires_at)
  where refund_notice_status in ('pending', 'sending');

create or replace function public.claim_cj_supplier_refunds(
  p_limit integer default 5,
  p_lease_seconds integer default 600
)
returns setof public.cj_supplier_orders
language plpgsql
security definer
set search_path = public
as $$
begin
  -- If a worker crashed after the final bounded attempt, do not issue a new
  -- Stripe request. This includes a known-but-still-pending refund ID: keep it
  -- visible for support reconciliation instead of polling or creating blindly.
  update public.cj_supplier_orders as o
  set status = 'reconciliation_required',
      cj_step = 'reconciliation_required',
      refund_claim_token = null,
      refund_claim_expires_at = null,
      refund_last_error_code = coalesce(o.refund_last_error_code, 'refund_claim_expired_after_max_attempts'),
      last_error_code = coalesce(o.last_error_code, 'refund_claim_expired_after_max_attempts'),
      updated_at = now()
  where o.status in ('refund_required', 'refund_processing')
    and o.refund_attempts >= 4
    and (o.status = 'refund_required' or o.refund_claim_expires_at is null or o.refund_claim_expires_at <= now());

  return query
  with candidates as (
    select o.id
    from public.cj_supplier_orders as o
    where (
      o.status = 'refund_required'
      or (o.status = 'refund_processing' and (o.refund_claim_expires_at is null or o.refund_claim_expires_at <= now()))
    )
      and coalesce(o.refund_next_attempt_at, now()) <= now()
      and o.refund_attempts < 4
    order by o.created_at asc
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 5), 10))
  )
  update public.cj_supplier_orders as o
  set status = 'refund_processing',
      cj_step = case when o.stripe_refund_id is null then 'refund_started' else 'refund_pending' end,
      refund_claim_token = gen_random_uuid(),
      refund_claim_expires_at = now() + make_interval(secs => greatest(60, least(coalesce(p_lease_seconds, 600), 1800))),
       refund_attempts = o.refund_attempts + 1,
      updated_at = now()
  from candidates as c
  where o.id = c.id
  returning o.*;
end;
$$;

revoke all on function public.claim_cj_supplier_refunds(integer, integer) from public, anon, authenticated;
grant execute on function public.claim_cj_supplier_refunds(integer, integer) to service_role;

create or replace function public.claim_cj_supplier_refund_notices(
  p_limit integer default 5,
  p_lease_seconds integer default 600
)
returns setof public.cj_supplier_orders
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.cj_supplier_orders as o
  set refund_notice_status = 'failed',
      refund_notice_claim_token = null,
      refund_notice_claim_expires_at = null,
      refund_notice_last_error_code = coalesce(o.refund_notice_last_error_code, 'refund_notice_lease_expired_after_max_attempts'),
      updated_at = now()
  where o.status = 'refunded'
    and o.refund_notice_status = 'sending'
    and o.refund_notice_attempts >= 4
    and (o.refund_notice_claim_expires_at is null or o.refund_notice_claim_expires_at <= now());

  return query
  with candidates as (
    select o.id
    from public.cj_supplier_orders as o
    where o.status = 'refunded'
      and o.refund_notice_status in ('pending', 'sending')
      and (o.refund_notice_claim_expires_at is null or o.refund_notice_claim_expires_at <= now())
      and coalesce(o.refund_notice_next_attempt_at, now()) <= now()
      and o.refund_notice_attempts < 4
    order by o.refund_completed_at asc nulls first
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 5), 10))
  )
  update public.cj_supplier_orders as o
  set refund_notice_status = 'sending',
      refund_notice_claim_token = gen_random_uuid(),
      refund_notice_claim_expires_at = now() + make_interval(secs => greatest(60, least(coalesce(p_lease_seconds, 600), 1800))),
      refund_notice_attempts = o.refund_notice_attempts + 1,
      updated_at = now()
  from candidates as c
  where o.id = c.id
  returning o.*;
end;
$$;

revoke all on function public.claim_cj_supplier_refund_notices(integer, integer) from public, anon, authenticated;
grant execute on function public.claim_cj_supplier_refund_notices(integer, integer) to service_role;

comment on function public.claim_cj_supplier_refunds(integer, integer)
  is 'Atomically leases bounded, idempotent CJ customer-refund work; calls Stripe only and never calls CJ.';
comment on function public.claim_cj_supplier_refund_notices(integer, integer)
  is 'Atomically leases buyer refund notices after a confirmed Stripe refund; notices use a stable email idempotency key.';
