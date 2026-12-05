-- ALREADY APPLIED TO PRODUCTION — DO NOT RE-RUN
-- Additive marketplace delayed-payout ledger and audit foundation.
-- The separate status migration expands orders_status_check additively.

alter table public.orders
  add column if not exists delivered_at timestamptz,
  add column if not exists review_deadline_at timestamptz,
  add column if not exists review_extended boolean,
  add column if not exists released_at timestamptz,
  add column if not exists fulfilment_type text,
  add column if not exists refund_status text not null default 'none';

alter table public.order_items
  add column if not exists buyer_fee_cents integer not null default 0,
  add column if not exists review_deadline_at timestamptz,
  add column if not exists review_extended boolean;

-- IF NOT EXISTS preserves the existing Production definitions. Fail closed if
-- any same-named target column exists with a different type, nullability, or
-- default rather than silently treating it as compatible.
DO $held_payouts_validate_columns$
DECLARE
  v_mismatches text[];
BEGIN
  SELECT array_agg(format('%I.%I', e.table_name, e.column_name) ORDER BY e.table_name, e.column_name)
    INTO v_mismatches
    FROM (VALUES
      ('orders', 'delivered_at', 'timestamp with time zone', 'YES', NULL::text),
      ('orders', 'review_deadline_at', 'timestamp with time zone', 'YES', NULL::text),
      ('orders', 'review_extended', 'boolean', 'YES', NULL::text),
      ('orders', 'released_at', 'timestamp with time zone', 'YES', NULL::text),
      ('orders', 'fulfilment_type', 'text', 'YES', NULL::text),
      ('orders', 'refund_status', 'text', 'NO', '''none''::text'),
      ('order_items', 'buyer_fee_cents', 'integer', 'NO', '0'),
      ('order_items', 'review_deadline_at', 'timestamp with time zone', 'YES', NULL::text),
      ('order_items', 'review_extended', 'boolean', 'YES', NULL::text)
    ) AS e(table_name, column_name, expected_type, expected_nullable, expected_default)
    LEFT JOIN information_schema.columns c
      ON c.table_schema = 'public'
     AND c.table_name = e.table_name
     AND c.column_name = e.column_name
   WHERE c.column_name IS NULL
      OR c.data_type IS DISTINCT FROM e.expected_type
      OR c.is_nullable IS DISTINCT FROM e.expected_nullable
      OR c.column_default IS DISTINCT FROM e.expected_default;

  IF v_mismatches IS NOT NULL THEN
    RAISE EXCEPTION 'held-payout column definitions do not match: %', array_to_string(v_mismatches, ', ');
  END IF;
END
$held_payouts_validate_columns$;

-- Preserve the matching refund-status check already present in Production.
-- Create and validate it only when absent; do not drop or narrow any existing
-- constraint. Unexpected definitions stop the migration without replacement.
DO $held_payouts_refund_status_constraint$
DECLARE
  v_constraint_definition text;
  v_constraint_type "char";
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid, true), c.contype
    INTO v_constraint_definition, v_constraint_type
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.orders'::regclass
     AND c.conname = 'orders_refund_status_check';

  IF v_constraint_definition IS NULL THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_refund_status_check
      CHECK (refund_status IN ('none', 'pending', 'reconciliation_required', 'refunded')) NOT VALID;
    ALTER TABLE public.orders VALIDATE CONSTRAINT orders_refund_status_check;
  ELSIF v_constraint_type <> 'c'
     OR regexp_replace(lower(v_constraint_definition), '[[:space:]()]', '', 'g') <>
        'checkrefund_status=anyarray[''none''::text,''pending''::text,''reconciliation_required''::text,''refunded''::text]' THEN
    RAISE EXCEPTION 'orders_refund_status_check exists with an unexpected definition: %', v_constraint_definition;
  END IF;
END
$held_payouts_refund_status_constraint$;

DO $held_payouts_fulfilment_constraint$
DECLARE
  v_constraint_definition text;
  v_constraint_type "char";
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid, true), c.contype
    INTO v_constraint_definition, v_constraint_type
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.orders'::regclass
     AND c.conname = 'orders_fulfilment_type_check';

  IF v_constraint_definition IS NULL THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_fulfilment_type_check
      CHECK (fulfilment_type IS NULL OR fulfilment_type IN ('service', 'shipped')) NOT VALID;
    ALTER TABLE public.orders VALIDATE CONSTRAINT orders_fulfilment_type_check;
  ELSIF v_constraint_type <> 'c'
     OR regexp_replace(lower(v_constraint_definition), '[[:space:]()]', '', 'g') <>
        'checkfulfilment_typeisnullorfulfilment_type=anyarray[''service''::text,''shipped''::text]' THEN
    RAISE EXCEPTION 'orders_fulfilment_type_check exists with an unexpected definition: %', v_constraint_definition;
  END IF;
END
$held_payouts_fulfilment_constraint$;

create index if not exists orders_settlement_deadline_idx
  on public.orders(status, review_deadline_at)
  where status in ('delivered', 'release_pending');

create table if not exists public.settlement_ledger (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete restrict,
  order_line_id uuid references public.order_items(id) on delete restrict,
  seller_id uuid not null references public.profiles(id) on delete restrict,
  stripe_account_id text not null,
  amount_cents integer not null CONSTRAINT settlement_ledger_amount_cents_check CHECK (amount_cents >= 0),
  original_amount_cents integer not null CONSTRAINT settlement_ledger_original_amount_cents_check CHECK (original_amount_cents > 0),
  seller_reversed_cents integer not null default 0 CONSTRAINT settlement_ledger_seller_reversed_cents_check CHECK (seller_reversed_cents >= 0),
  gross_amount_cents integer not null CONSTRAINT settlement_ledger_gross_amount_cents_check CHECK (gross_amount_cents >= amount_cents),
  buyer_fee_cents integer not null default 0 CONSTRAINT settlement_ledger_buyer_fee_cents_check CHECK (buyer_fee_cents >= 0),
  buyer_refunded_cents integer not null default 0 CONSTRAINT settlement_ledger_buyer_refunded_cents_check CHECK (buyer_refunded_cents >= 0),
  platform_fee_cents integer not null default 0 CONSTRAINT settlement_ledger_platform_fee_cents_check CHECK (platform_fee_cents >= 0),
  currency text not null,
  charge_id text not null,
  transfer_id text,
  transfer_reversal_id text,
  refund_id text,
  payout_id text,
  payout_attempt integer not null default 0 CONSTRAINT settlement_ledger_payout_attempt_check CHECK (payout_attempt >= 0),
  overdue_alerted_at timestamptz,
  gross_refunded_cents integer not null default 0 CONSTRAINT settlement_ledger_gross_refunded_cents_check CHECK (gross_refunded_cents >= 0),
  state text not null CONSTRAINT settlement_ledger_state_check CHECK (state in (
    'held', 'release_pending', 'released', 'reversed', 'refunded', 'payout_failed', 'chargeback'
  )),
  actor text not null CONSTRAINT settlement_ledger_actor_check CHECK (actor in ('buyer', 'seller', 'admin', 'system')),
  reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists settlement_ledger_order_idx
  on public.settlement_ledger(order_id, state);
create index if not exists settlement_ledger_seller_idx
  on public.settlement_ledger(seller_id, state, created_at);
create index if not exists settlement_ledger_transfer_idx
  on public.settlement_ledger(transfer_id);
create index if not exists settlement_ledger_payout_idx
  on public.settlement_ledger(payout_id);
create unique index if not exists settlement_ledger_line_charge_unique
  on public.settlement_ledger(order_line_id, charge_id)
  where order_line_id is not null;
create unique index if not exists settlement_ledger_order_charge_unique
  on public.settlement_ledger(order_id, charge_id)
  where order_line_id is null;

create table if not exists public.settlement_refunds (
  id uuid primary key default gen_random_uuid(),
  ledger_id uuid not null references public.settlement_ledger(id) on delete restrict,
  order_id uuid not null references public.orders(id) on delete restrict,
  amount_cents integer not null CONSTRAINT settlement_refunds_amount_cents_check CHECK (amount_cents > 0),
  seller_reversal_amount_cents integer not null CONSTRAINT settlement_refunds_seller_reversal_amount_cents_check CHECK (seller_reversal_amount_cents >= 0),
  stripe_transfer_reversal_id text,
  stripe_refund_id text,
  order_status_before text,
  refund_status_before text,
  state text not null CONSTRAINT settlement_refunds_state_check CHECK (state in ('pending', 'reversal_succeeded', 'succeeded', 'failed')),
  created_by text not null,
  reason text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists settlement_refunds_ledger_idx
  on public.settlement_refunds(ledger_id, created_at);
create unique index if not exists settlement_refunds_one_pending_per_ledger
  on public.settlement_refunds(ledger_id)
  where state in ('pending', 'reversal_succeeded');
create unique index if not exists settlement_refunds_one_pending_per_order
  on public.settlement_refunds(order_id)
  where state in ('pending', 'reversal_succeeded');
alter table public.settlement_refunds enable row level security;
DO $held_payouts_refunds_read_policy$
DECLARE
  v_policy_exists boolean;
  v_policy_matches boolean;
  v_qual text;
BEGIN
  SELECT true,
         p.permissive = 'PERMISSIVE'
         AND p.cmd = 'SELECT'
         AND p.roles = ARRAY['public']::name[]
         AND p.with_check IS NULL,
         p.qual
    INTO v_policy_exists, v_policy_matches, v_qual
    FROM pg_catalog.pg_policies p
   WHERE p.schemaname = 'public'
     AND p.tablename = 'settlement_refunds'
     AND p.policyname = 'Order participants can read settlement refunds';

  IF coalesce(v_policy_exists, false) THEN
    IF NOT coalesce(v_policy_matches, false)
       OR regexp_replace(
            regexp_replace(lower(coalesce(v_qual, '')), '[[:space:]()]', '', 'g'),
            'public[.]', '', 'g'
          ) <>
          'existsselect1fromordersowhereo.id=settlement_refunds.order_idando.buyer_id=auth.uid()oro.seller_id=auth.uid()' THEN
      RAISE EXCEPTION 'existing settlement refunds read policy has an unexpected definition';
    END IF;
  ELSE
    CREATE POLICY "Order participants can read settlement refunds"
      ON public.settlement_refunds FOR SELECT
      USING (
        EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.id = settlement_refunds.order_id
            AND (o.buyer_id = auth.uid() OR o.seller_id = auth.uid())
        )
      );
  END IF;
END
$held_payouts_refunds_read_policy$;

alter table public.settlement_ledger enable row level security;
DO $held_payouts_ledger_read_policy$
DECLARE
  v_policy_exists boolean;
  v_policy_matches boolean;
  v_qual text;
BEGIN
  SELECT true,
         p.permissive = 'PERMISSIVE'
         AND p.cmd = 'SELECT'
         AND p.roles = ARRAY['public']::name[]
         AND p.with_check IS NULL,
         p.qual
    INTO v_policy_exists, v_policy_matches, v_qual
    FROM pg_catalog.pg_policies p
   WHERE p.schemaname = 'public'
     AND p.tablename = 'settlement_ledger'
     AND p.policyname = 'Order participants can read settlement ledger';

  IF coalesce(v_policy_exists, false) THEN
    IF NOT coalesce(v_policy_matches, false)
       OR regexp_replace(
            regexp_replace(lower(coalesce(v_qual, '')), '[[:space:]()]', '', 'g'),
            'public[.]', '', 'g'
          ) <>
          'existsselect1fromordersowhereo.id=settlement_ledger.order_idando.buyer_id=auth.uid()oro.seller_id=auth.uid()orexistsselect1fromorder_itemsoiwhereoi.id=settlement_ledger.order_line_idandoi.buyer_id=auth.uid()oroi.seller_id=auth.uid()' THEN
      RAISE EXCEPTION 'existing settlement ledger read policy has an unexpected definition';
    END IF;
  ELSE
    CREATE POLICY "Order participants can read settlement ledger"
      ON public.settlement_ledger FOR SELECT
      USING (
        EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.id = settlement_ledger.order_id
            AND (o.buyer_id = auth.uid() OR o.seller_id = auth.uid())
        )
        OR EXISTS (
          SELECT 1 FROM public.order_items oi
          WHERE oi.id = settlement_ledger.order_line_id
            AND (oi.buyer_id = auth.uid() OR oi.seller_id = auth.uid())
        )
      );
  END IF;
END
$held_payouts_ledger_read_policy$;

create table if not exists public.stripe_webhook_events (
  event_id text primary key,
  type text not null,
  account_id text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  result text
);
alter table public.stripe_webhook_events enable row level security;

create table if not exists public.settlement_audit_log (
  id uuid primary key default gen_random_uuid(),
  who text not null,
  what text not null,
  order_id uuid references public.orders(id) on delete set null,
  before_state text,
  after_state text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists settlement_audit_log_order_idx
  on public.settlement_audit_log(order_id, created_at desc);
alter table public.settlement_audit_log enable row level security;

-- One claim per order makes payout-completion rewards and final order status
-- idempotent even when a webhook fails after Stripe has paid the seller.
create table if not exists public.settlement_order_finalizations (
  order_id uuid primary key references public.orders(id) on delete restrict,
  payout_id text not null,
  stripe_account_id text not null,
  created_at timestamptz not null default now()
);
alter table public.settlement_order_finalizations enable row level security;

-- No client write policies are defined for ledger, webhook, or audit rows.
-- Backend access uses the service role; audit history is append-only.

-- Record every TrustCoin discount lifecycle change, including mutations made
-- inside the existing reserve/confirm/reverse service-discount RPCs.
DO $held_payouts_audit_function$
DECLARE
  v_function_oid oid;
  v_expected_source text;
  v_actual_source text;
  v_is_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.audit_order_trust_discount_status_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $function_body$
begin
  if old.trust_discount_status is distinct from new.trust_discount_status then
    insert into public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
    values (
      coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), 'system'),
      'trust_discount_status_changed',
      new.id,
      old.trust_discount_status,
      new.trust_discount_status,
      jsonb_build_object(
        'trust_discount_tokens', new.trust_discount_tokens,
        'trust_discount_cents', new.trust_discount_cents,
        'order_status', new.status
      )
    );
  end if;
  return new;
end;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'as $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.audit_order_trust_discount_status_change()');

  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.prorettype::regtype::text,
           l.lanname, p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_is_security_definer, v_settings, v_return_type,
           v_language, v_volatility, v_defaults
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;

    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_is_security_definer IS DISTINCT FROM true
       OR coalesce(array_length(v_settings, 1), 0) <> 1
       OR regexp_replace(lower(v_settings[1]), '[[:space:]]', '', 'g') <> 'search_path=public'
       OR v_return_type <> 'trigger'
       OR v_language <> 'plpgsql'
       OR v_volatility <> 'v'
       OR v_defaults <> 0 THEN
      RAISE EXCEPTION 'existing audit_order_trust_discount_status_change() differs from the migration definition';
    END IF;
  END IF;
END
$held_payouts_audit_function$;

DO $held_payouts_audit_trigger$
DECLARE
  v_trigger_oid oid;
  v_function_oid oid;
  v_trigger_type smallint;
  v_enabled "char";
  v_trigger_definition text;
BEGIN
  SELECT t.oid, t.tgfoid, t.tgtype, t.tgenabled, pg_catalog.pg_get_triggerdef(t.oid, true)
    INTO v_trigger_oid, v_function_oid, v_trigger_type, v_enabled, v_trigger_definition
    FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'public.orders'::regclass
     AND t.tgname = 'orders_audit_trust_discount_status_held_payouts'
     AND NOT t.tgisinternal;

  IF v_trigger_oid IS NOT NULL THEN
    IF v_function_oid IS DISTINCT FROM to_regprocedure('public.audit_order_trust_discount_status_change()')
       OR v_trigger_type <> 17
       OR v_enabled <> 'O'
       OR regexp_replace(lower(coalesce(v_trigger_definition, '')), '[[:space:]()]', '', 'g') <>
          'createtriggerorders_audit_trust_discount_status_held_payoutsafterupdateoftrust_discount_statusonpublic.ordersforeachrowwhenold.trust_discount_statusisdistinctfromnew.trust_discount_statusexecutefunctionpublic.audit_order_trust_discount_status_change()' THEN
      RAISE EXCEPTION 'existing held-payout audit trigger has an unexpected definition';
    END IF;
  ELSE
    CREATE TRIGGER orders_audit_trust_discount_status_held_payouts
      AFTER UPDATE OF trust_discount_status ON public.orders
      FOR EACH ROW
      WHEN (old.trust_discount_status IS DISTINCT FROM new.trust_discount_status)
      EXECUTE FUNCTION public.audit_order_trust_discount_status_change();
  END IF;
END
$held_payouts_audit_trigger$;

-- Refund a TrustCoin service discount after a confirmed full provider refund.
-- This is deliberately separate from reverse_service_discount, which only
-- handles pre-capture reservations. Row locking + the refunded terminal state
-- make retries safe and prevent duplicate TrustCoin credits.
DO $held_payouts_refund_service_discount_function$
DECLARE
  v_function_oid oid;
  v_expected_source text;
  v_actual_source text;
  v_is_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.refund_service_discount_after_payment(
  p_order_id uuid,
  p_reason text
) returns boolean
language plpgsql
security definer
set search_path = public
as $function_body$
declare
  v_buyer_id uuid;
  v_tokens integer;
  v_status text;
begin
  select buyer_id, trust_discount_tokens, trust_discount_status
    into v_buyer_id, v_tokens, v_status
    from public.orders
   where id = p_order_id
   for update;

  if not found then
    raise exception 'order_not_found: %', p_order_id using errcode = 'P0001';
  end if;

  if v_status in ('none', 'refunded') or coalesce(v_tokens, 0) <= 0 then
    return true;
  end if;

  if v_status not in ('reserved', 'spent') then
    return false;
  end if;

  perform public.issue_trust(
    v_buyer_id,
    v_tokens,
    'service_discount_refund',
    p_order_id,
    coalesce(nullif(trim(p_reason), ''), 'Service checkout discount refunded after payment')
  );

  update public.orders
     set trust_discount_status = 'refunded',
         trust_discount_refunded_at = now(),
         updated_at = now()
   where id = p_order_id;

  return true;
end;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'as $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.refund_service_discount_after_payment(uuid, text)');

  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
    EXECUTE 'REVOKE ALL ON FUNCTION public.refund_service_discount_after_payment(uuid, text) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.refund_service_discount_after_payment(uuid, text) TO service_role';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.prorettype::regtype::text,
           l.lanname, p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_is_security_definer, v_settings, v_return_type,
           v_language, v_volatility, v_defaults
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;

    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_is_security_definer IS DISTINCT FROM true
       OR coalesce(array_length(v_settings, 1), 0) <> 1
       OR regexp_replace(lower(v_settings[1]), '[[:space:]]', '', 'g') <> 'search_path=public'
       OR v_return_type <> 'boolean'
       OR v_language <> 'plpgsql'
       OR v_volatility <> 'v'
       OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing refund_service_discount_after_payment(uuid, text) differs from the migration definition or grants';
    END IF;
  END IF;
END
$held_payouts_refund_service_discount_function$;

-- Change the order-level refund lifecycle and its audit record atomically.
DO $held_payouts_order_refund_state_function$
DECLARE
  v_function_oid oid;
  v_expected_source text;
  v_actual_source text;
  v_is_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.set_held_order_refund_state(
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
set search_path = public
as $function_body$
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

  if v_status = p_new_status and v_refund_status = p_new_refund_status then
    return true;
  end if;

  if p_expected_status is not null and v_status <> p_expected_status then
    return false;
  end if;

  update public.orders
     set status = p_new_status,
         refund_status = p_new_refund_status,
         updated_at = now()
   where id = p_order_id;

  insert into public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  values (
    p_who,
    p_what,
    p_order_id,
    jsonb_build_object('status', v_status, 'refund_status', v_refund_status)::text,
    jsonb_build_object('status', p_new_status, 'refund_status', p_new_refund_status)::text,
    coalesce(p_metadata, '{}'::jsonb)
  );

  return true;
end;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'as $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.set_held_order_refund_state(uuid, text, text, text, text, text, jsonb)');

  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
    EXECUTE 'REVOKE ALL ON FUNCTION public.set_held_order_refund_state(uuid, text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.set_held_order_refund_state(uuid, text, text, text, text, text, jsonb) TO service_role';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.prorettype::regtype::text,
           l.lanname, p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_is_security_definer, v_settings, v_return_type,
           v_language, v_volatility, v_defaults
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;

    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_is_security_definer IS DISTINCT FROM true
       OR coalesce(array_length(v_settings, 1), 0) <> 1
       OR regexp_replace(lower(v_settings[1]), '[[:space:]]', '', 'g') <> 'search_path=public'
       OR v_return_type <> 'boolean'
       OR v_language <> 'plpgsql'
       OR v_volatility <> 'v'
       OR v_defaults <> 1
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing set_held_order_refund_state(...) differs from the migration definition or grants';
    END IF;
  END IF;
END
$held_payouts_order_refund_state_function$;

-- Finalize a provider-confirmed refund under order/refund/ledger row locks.
-- This makes concurrent webhook and admin reconciliation retries idempotent and
-- keeps the ledger, order refund columns, TrustCoin discount, and audit row in
-- one database transaction.
DO $held_payouts_finalize_refund_function$
DECLARE
  v_function_oid oid;
  v_expected_source text;
  v_actual_source text;
  v_is_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.finalize_held_settlement_refund(
  p_refund_request_id uuid,
  p_stripe_refund_id text,
  p_transfer_reversal_id text,
  p_who text
) returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $function_body$
declare
  v_refund public.settlement_refunds%rowtype;
  v_ledger public.settlement_ledger%rowtype;
  v_order public.orders%rowtype;
  v_remaining integer;
  v_full_order_refund boolean;
  v_next_refunded integer;
  v_next_buyer_refunded integer;
  v_next_seller_reversed integer;
  v_target_status text;
  v_target_refund_status text;
  v_reconciliation_required boolean := false;
  v_now timestamptz := now();
begin
  select * into v_refund
    from public.settlement_refunds
   where id = p_refund_request_id
   for update;

  if not found then
    raise exception 'settlement_refund_not_found: %', p_refund_request_id using errcode = 'P0001';
  end if;

  select * into v_order
    from public.orders
   where id = v_refund.order_id
   for update;

  if not found then
    raise exception 'order_not_found: %', v_refund.order_id using errcode = 'P0001';
  end if;

  if v_refund.state = 'succeeded' then
    if v_order.refund_status = 'reconciliation_required' then
      return 'reconciliation_required';
    end if;
    return 'succeeded';
  end if;

  if v_refund.state not in ('pending', 'reversal_succeeded') then
    raise exception 'settlement_refund_not_finalizable: %', v_refund.state using errcode = '22023';
  end if;
  if p_stripe_refund_id is null or p_stripe_refund_id = '' then
    raise exception 'stripe_refund_id_required' using errcode = '22023';
  end if;
  if v_refund.stripe_refund_id is not null and v_refund.stripe_refund_id <> p_stripe_refund_id then
    raise exception 'stripe_refund_id_mismatch' using errcode = '22023';
  end if;

  select * into v_ledger
    from public.settlement_ledger
   where id = v_refund.ledger_id
     and order_id = v_refund.order_id
   for update;

  if not found then
    raise exception 'settlement_ledger_not_found: %', v_refund.ledger_id using errcode = 'P0001';
  end if;

  if v_refund.amount_cents <= 0
     or v_refund.amount_cents > v_ledger.gross_amount_cents + v_ledger.buyer_fee_cents - v_ledger.buyer_refunded_cents
     or v_refund.seller_reversal_amount_cents < 0
     or v_refund.seller_reversal_amount_cents > v_ledger.original_amount_cents - v_ledger.seller_reversed_cents then
    raise exception 'settlement_refund_allocation_invalid' using errcode = '22023';
  end if;

  v_next_refunded := v_ledger.gross_refunded_cents + v_refund.amount_cents;
  v_next_buyer_refunded := v_ledger.buyer_refunded_cents + v_refund.amount_cents;
  v_next_seller_reversed := v_ledger.seller_reversed_cents + v_refund.seller_reversal_amount_cents;

  update public.settlement_ledger
     set amount_cents = greatest(0, v_ledger.original_amount_cents - v_next_seller_reversed),
         seller_reversed_cents = v_next_seller_reversed,
         gross_refunded_cents = v_next_refunded,
         buyer_refunded_cents = v_next_buyer_refunded,
         state = case
           when v_next_buyer_refunded >= v_ledger.gross_amount_cents + v_ledger.buyer_fee_cents then 'refunded'
           else v_ledger.state
         end,
         refund_id = p_stripe_refund_id,
         transfer_reversal_id = coalesce(p_transfer_reversal_id, v_ledger.transfer_reversal_id),
         updated_at = v_now
   where id = v_ledger.id;

  update public.settlement_refunds
     set stripe_refund_id = p_stripe_refund_id,
         stripe_transfer_reversal_id = coalesce(p_transfer_reversal_id, stripe_transfer_reversal_id),
         state = 'succeeded',
         updated_at = v_now
   where id = v_refund.id;

  select count(*) into v_remaining
    from public.settlement_ledger
   where order_id = v_refund.order_id
     and state not in ('refunded', 'reversed');
  v_full_order_refund := v_remaining = 0;

  if v_full_order_refund and coalesce(v_order.trust_discount_tokens, 0) > 0
     and coalesce(v_order.trust_discount_status, 'none') <> 'refunded' then
    if public.refund_service_discount_after_payment(
      v_order.id,
      format('Full Stripe refund %s', p_stripe_refund_id)
    ) is not true then
      raise exception 'trust_discount_refund_not_confirmed' using errcode = 'P0001';
    end if;
  end if;

  if v_full_order_refund then
    v_target_status := 'refunded';
    v_target_refund_status := 'refunded';
  else
    v_target_status := coalesce(v_refund.order_status_before, 'paid_held');
    v_target_refund_status := coalesce(v_refund.refund_status_before, 'none');
  end if;

  if v_order.status not in ('refund_pending', v_target_status)
     and v_order.status is distinct from v_refund.order_status_before then
    v_reconciliation_required := true;
  end if;

  if v_reconciliation_required then
    update public.orders
       set refund_status = 'reconciliation_required', updated_at = v_now
     where id = v_order.id;
  else
    update public.orders
       set status = v_target_status,
           refund_status = v_target_refund_status,
           updated_at = v_now
     where id = v_order.id;
  end if;

  insert into public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  values (
    coalesce(nullif(p_who, ''), 'system'),
    case when v_reconciliation_required then 'buyer_refund_succeeded_reconciliation_required' else 'buyer_refund_succeeded' end,
    v_order.id,
    jsonb_build_object('status', v_order.status, 'refund_status', v_order.refund_status)::text,
    jsonb_build_object(
      'status', case when v_reconciliation_required then v_order.status else v_target_status end,
      'refund_status', case when v_reconciliation_required then 'reconciliation_required' else v_target_refund_status end
    )::text,
    jsonb_build_object(
      'refund_id', p_stripe_refund_id,
      'reversal_id', p_transfer_reversal_id,
      'amount_cents', v_refund.amount_cents,
      'seller_reversal_cents', v_refund.seller_reversal_amount_cents,
      'ledger_id', v_ledger.id,
      'full_order_refund', v_full_order_refund
    )
  );

  if v_full_order_refund and not v_reconciliation_required then
    update public.disputes
       set status = 'resolved', closed_at = v_now, updated_at = v_now
     where order_id = v_order.id
       and status = 'reviewing'
       and resolved_in_favour_of in ('buyer', 'split');
  end if;

  if v_reconciliation_required then
    return 'reconciliation_required';
  end if;
  return 'succeeded';
end;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'as $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.finalize_held_settlement_refund(uuid, text, text, text)');

  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
    EXECUTE 'REVOKE ALL ON FUNCTION public.finalize_held_settlement_refund(uuid, text, text, text) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.finalize_held_settlement_refund(uuid, text, text, text) TO service_role';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.prorettype::regtype::text,
           l.lanname, p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_is_security_definer, v_settings, v_return_type,
           v_language, v_volatility, v_defaults
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;

    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_is_security_definer IS DISTINCT FROM true
       OR coalesce(array_length(v_settings, 1), 0) <> 1
       OR regexp_replace(lower(v_settings[1]), '[[:space:]]', '', 'g') <> 'search_path=public,pg_temp'
       OR v_return_type <> 'text'
       OR v_language <> 'plpgsql'
       OR v_volatility <> 'v'
       OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing finalize_held_settlement_refund(...) differs from the migration definition or grants';
    END IF;
  END IF;
END
$held_payouts_finalize_refund_function$;

-- Finalize an order only after every settlement row is paid out, refunded, or
-- reversed. The order row lock and primary-key claim prevent duplicate
-- completion rewards when multiple payout webhooks race or are retried.
DO $held_payouts_finalize_order_payout_function$
DECLARE
  v_function_oid oid;
  v_expected_source text;
  v_actual_source text;
  v_is_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.finalize_held_order_payout(
  p_order_id uuid,
  p_payout_id text,
  p_stripe_account_id text
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $function_body$
declare
  v_buyer_id uuid;
  v_seller_id uuid;
  v_title text;
  v_status text;
  v_claimed uuid;
begin
  select buyer_id, seller_id, title, status
    into v_buyer_id, v_seller_id, v_title, v_status
    from public.orders
   where id = p_order_id
   for update;

  if not found then
    raise exception 'order_not_found: %', p_order_id using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from public.settlement_ledger
     where order_id = p_order_id
       and payout_id = p_payout_id
       and stripe_account_id = p_stripe_account_id
       and state = 'released'
  ) then
    return false;
  end if;

  if exists (
    select 1 from public.settlement_ledger
     where order_id = p_order_id
       and state not in ('released', 'refunded', 'reversed')
  ) then
    return false;
  end if;

  if v_status = 'refunded' then
    return true;
  end if;

  insert into public.settlement_order_finalizations (order_id, payout_id, stripe_account_id)
  values (p_order_id, p_payout_id, p_stripe_account_id)
  on conflict (order_id) do nothing
  returning order_id into v_claimed;

  if v_claimed is null then
    return true;
  end if;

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
    'system',
    'seller_bank_payout_paid',
    p_order_id,
    'release_pending',
    'released',
    jsonb_build_object('payout_id', p_payout_id, 'stripe_account_id', p_stripe_account_id)
  );

  return true;
end;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'as $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.finalize_held_order_payout(uuid, text, text)');

  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
    EXECUTE 'REVOKE ALL ON FUNCTION public.finalize_held_order_payout(uuid, text, text) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.finalize_held_order_payout(uuid, text, text) TO service_role';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.prorettype::regtype::text,
           l.lanname, p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_is_security_definer, v_settings, v_return_type,
           v_language, v_volatility, v_defaults
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;

    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_is_security_definer IS DISTINCT FROM true
       OR coalesce(array_length(v_settings, 1), 0) <> 1
       OR regexp_replace(lower(v_settings[1]), '[[:space:]]', '', 'g') <> 'search_path=public,pg_temp'
       OR v_return_type <> 'boolean'
       OR v_language <> 'plpgsql'
       OR v_volatility <> 'v'
       OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing finalize_held_order_payout(...) differs from the migration definition or grants';
    END IF;
  END IF;
END
$held_payouts_finalize_order_payout_function$;
