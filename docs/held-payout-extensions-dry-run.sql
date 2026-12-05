-- Rollback-only user-run dry run for the new held-payout extensions migration only.

-- Run in one Supabase SQL Editor request/session; never execute as an applied migration.

BEGIN;

SET LOCAL lock_timeout = '3s';

SET LOCAL statement_timeout = '60s';

-- Source: supabase/migrations/20261204190000_held_payout_extensions.sql
-- Buyer acceptance evidence and item-scoped settlement guards for the
-- combined held-payout extension. Additive only; existing orders remain intact.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS custom_order_accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS custom_order_terms_snapshot jsonb;

-- Record provider refund attempts independently from the request ID. Retries
-- reuse the same attempt after an unknown outcome and advance only after Stripe
-- confirms the previous attempt failed/canceled.
ALTER TABLE public.settlement_refunds
  ADD COLUMN IF NOT EXISTS provider_attempt integer NOT NULL DEFAULT 0;

DO $held_payout_refund_recovery_columns$
DECLARE
  v_mismatches text[];
  v_definition text;
  v_type "char";
  v_validated boolean;
BEGIN
  SELECT array_agg(expected.column_name ORDER BY expected.column_name)
    INTO v_mismatches
    FROM (VALUES
      ('provider_attempt', 'integer', 'NO', '0')
    ) AS expected(column_name, data_type, is_nullable, column_default)
    LEFT JOIN information_schema.columns actual
      ON actual.table_schema = 'public'
     AND actual.table_name = 'settlement_refunds'
     AND actual.column_name = expected.column_name
   WHERE actual.column_name IS NULL
      OR actual.data_type IS DISTINCT FROM expected.data_type
      OR actual.is_nullable IS DISTINCT FROM expected.is_nullable
      OR regexp_replace(coalesce(actual.column_default, ''), '[[:space:]()]', '', 'g')
         IS DISTINCT FROM expected.column_default;
  IF v_mismatches IS NOT NULL THEN
    RAISE EXCEPTION 'held refund recovery columns are missing or mismatched: %', array_to_string(v_mismatches, ', ');
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(c.oid, true), c.contype, c.convalidated
    INTO v_definition, v_type, v_validated
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_refunds'::regclass
     AND c.conname = 'settlement_refunds_provider_attempt_check';
  IF v_definition IS NULL THEN
    ALTER TABLE public.settlement_refunds
      ADD CONSTRAINT settlement_refunds_provider_attempt_check CHECK (provider_attempt >= 0) NOT VALID;
    ALTER TABLE public.settlement_refunds VALIDATE CONSTRAINT settlement_refunds_provider_attempt_check;
  ELSIF v_type <> 'c' OR NOT coalesce(v_validated, false)
     OR regexp_replace(lower(v_definition), '[[:space:]()]', '', 'g')
        <> 'checkprovider_attempt>=0' THEN
    RAISE EXCEPTION 'settlement_refunds_provider_attempt_check has an unexpected definition: %', v_definition;
  END IF;

END
$held_payout_refund_recovery_columns$;

DO $custom_order_acceptance_columns$
DECLARE
  v_mismatches text[];
BEGIN
  SELECT array_agg(format('%I.%I', expected.table_name, expected.column_name)
                   ORDER BY expected.table_name, expected.column_name)
    INTO v_mismatches
    FROM (VALUES
      ('orders', 'custom_order_accepted_at', 'timestamp with time zone', 'YES', NULL::text),
      ('orders', 'custom_order_terms_snapshot', 'jsonb', 'YES', NULL::text)
    ) AS expected(table_name, column_name, data_type, is_nullable, column_default)
    LEFT JOIN information_schema.columns actual
      ON actual.table_schema = 'public'
     AND actual.table_name = expected.table_name
     AND actual.column_name = expected.column_name
   WHERE actual.column_name IS NULL
      OR actual.data_type IS DISTINCT FROM expected.data_type
      OR actual.is_nullable IS DISTINCT FROM expected.is_nullable
      OR actual.column_default IS DISTINCT FROM expected.column_default;

  IF v_mismatches IS NOT NULL THEN
    RAISE EXCEPTION 'custom-order acceptance column definitions do not match: %', array_to_string(v_mismatches, ', ');
  END IF;
END
$custom_order_acceptance_columns$;

DO $custom_order_acceptance_pair_check$
DECLARE
  v_definition text;
  v_constraint_type "char";
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid, true), c.contype
    INTO v_definition, v_constraint_type
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.orders'::regclass
     AND c.conname = 'orders_custom_order_acceptance_pair_check';

  IF v_definition IS NULL THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_custom_order_acceptance_pair_check
      CHECK ((custom_order_accepted_at IS NULL) = (custom_order_terms_snapshot IS NULL)) NOT VALID;
    ALTER TABLE public.orders VALIDATE CONSTRAINT orders_custom_order_acceptance_pair_check;
  ELSIF v_constraint_type <> 'c'
     OR regexp_replace(lower(v_definition), '[[:space:]()]', '', 'g') <>
        'checkcustom_order_accepted_atisnull=custom_order_terms_snapshotisnull' THEN
    RAISE EXCEPTION 'orders_custom_order_acceptance_pair_check exists with an unexpected definition: %', v_definition;
  END IF;
END
$custom_order_acceptance_pair_check$;

DO $custom_order_acceptance_trigger_function$
DECLARE
  v_function_oid oid;
  v_function_definition text;
  v_expected_source text;
  v_actual_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_definition constant text := $ddl$
CREATE FUNCTION public.reject_custom_order_terms_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_snapshot jsonb;
  v_amount_cents bigint;
BEGIN
  IF OLD.custom_order_accepted_at IS NOT NULL
     OR OLD.custom_order_terms_snapshot IS NOT NULL THEN
    IF NEW.custom_order_accepted_at IS DISTINCT FROM OLD.custom_order_accepted_at
       OR NEW.custom_order_terms_snapshot IS DISTINCT FROM OLD.custom_order_terms_snapshot
       OR NEW.buyer_id IS DISTINCT FROM OLD.buyer_id
       OR NEW.seller_id IS DISTINCT FROM OLD.seller_id
        OR NEW.title IS DISTINCT FROM OLD.title
        OR NEW.notes IS DISTINCT FROM OLD.notes
        OR NEW.amount IS DISTINCT FROM OLD.amount
        OR NEW.currency IS DISTINCT FROM OLD.currency
        OR NEW.type IS DISTINCT FROM OLD.type
        OR NEW.payment_gateway IS DISTINCT FROM OLD.payment_gateway
        OR NEW.payment_amount_cents IS DISTINCT FROM OLD.payment_amount_cents
        OR NEW.fulfilment_type IS DISTINCT FROM OLD.fulfilment_type
        OR NEW.review_extended IS DISTINCT FROM OLD.review_extended THEN
      RAISE EXCEPTION 'custom_order_accepted_terms_are_immutable' USING errcode = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.custom_order_accepted_at IS NULL AND NEW.custom_order_terms_snapshot IS NULL THEN
    RETURN NEW;
  END IF;

  v_snapshot := NEW.custom_order_terms_snapshot;
  v_amount_cents := round(NEW.amount * 100)::bigint;
  IF NEW.type IS DISTINCT FROM 'custom'
     OR NEW.currency IS DISTINCT FROM 'EUR'
     OR NEW.seller_id IS NULL
     OR NEW.buyer_id IS NULL
     OR NEW.seller_id = NEW.buyer_id
     OR NEW.payment_gateway IS DISTINCT FROM 'stripe'
     OR NEW.payment_amount_cents IS DISTINCT FROM v_amount_cents
     OR NEW.fulfilment_type IS DISTINCT FROM 'service'
     OR NEW.review_extended IS DISTINCT FROM false
     OR v_snapshot IS NULL
     OR v_snapshot->>'version' IS DISTINCT FROM '1'
     OR v_snapshot->>'order_id' IS DISTINCT FROM NEW.id::text
     OR v_snapshot->>'buyer_id' IS DISTINCT FROM NEW.buyer_id::text
     OR v_snapshot->>'seller_id' IS DISTINCT FROM NEW.seller_id::text
     OR v_snapshot->>'title' IS DISTINCT FROM NEW.title
     OR v_snapshot->>'description' IS DISTINCT FROM coalesce(NEW.notes, '')
     OR v_snapshot->>'amount_cents' IS DISTINCT FROM v_amount_cents::text
     OR v_snapshot->>'currency' IS DISTINCT FROM 'EUR'
     OR v_snapshot->>'fee_rate_bps' IS DISTINCT FROM '800'
     OR v_snapshot->>'fulfilment_type' IS DISTINCT FROM 'service'
     OR nullif(v_snapshot->>'accepted_at', '')::timestamptz IS DISTINCT FROM NEW.custom_order_accepted_at THEN
    RAISE EXCEPTION 'custom_order_acceptance_snapshot_does_not_match_proposal' USING errcode = '22023';
  END IF;
  RETURN NEW;
END;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'AS $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.reject_custom_order_terms_snapshot_mutation()');

  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
    v_function_oid := to_regprocedure('public.reject_custom_order_terms_snapshot_mutation()');
  ELSE
    SELECT pg_catalog.pg_get_functiondef(p.oid), p.prosecdef, p.proconfig,
           pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_function_definition, v_security_definer, v_settings, v_return_type, v_language
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    v_actual_source := split_part(split_part(v_function_definition, 'AS $function_body$', 2), '$function_body$;', 1);
    IF btrim(v_actual_source) <> btrim(v_expected_source)
       OR v_security_definer
       OR v_return_type <> 'trigger'
       OR v_language <> 'plpgsql'
       OR NOT coalesce(v_settings @> ARRAY['search_path=public, pg_temp'], false) THEN
      RAISE EXCEPTION 'reject_custom_order_terms_snapshot_mutation() exists with unexpected definition or settings';
    END IF;
  END IF;

  EXECUTE 'REVOKE ALL ON FUNCTION public.reject_custom_order_terms_snapshot_mutation() FROM PUBLIC, anon, authenticated';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.reject_custom_order_terms_snapshot_mutation() TO service_role';
END
$custom_order_acceptance_trigger_function$;

DO $custom_order_acceptance_immutable_trigger$
DECLARE
  v_trigger_definition text;
BEGIN
  SELECT pg_catalog.pg_get_triggerdef(t.oid, true)
    INTO v_trigger_definition
    FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'public.orders'::regclass
     AND t.tgname = 'orders_custom_order_terms_immutable'
     AND NOT t.tgisinternal;

  IF v_trigger_definition IS NULL THEN
    CREATE TRIGGER orders_custom_order_terms_immutable
      BEFORE UPDATE OF custom_order_accepted_at, custom_order_terms_snapshot, buyer_id, seller_id, title, notes, amount, currency, type, payment_gateway, payment_amount_cents, fulfilment_type, review_extended ON public.orders
      FOR EACH ROW EXECUTE FUNCTION public.reject_custom_order_terms_snapshot_mutation();
  ELSIF lower(v_trigger_definition) NOT LIKE '%before update of %'
      OR lower(v_trigger_definition) NOT LIKE '%custom_order_accepted_at%'
      OR lower(v_trigger_definition) NOT LIKE '%custom_order_terms_snapshot%'
      OR lower(v_trigger_definition) NOT LIKE '%buyer_id%'
      OR lower(v_trigger_definition) NOT LIKE '%seller_id%'
      OR lower(v_trigger_definition) NOT LIKE '%title%'
      OR lower(v_trigger_definition) NOT LIKE '%notes%'
      OR lower(v_trigger_definition) NOT LIKE '%amount%'
      OR lower(v_trigger_definition) NOT LIKE '%currency%'
      OR lower(v_trigger_definition) NOT LIKE '%type%'
      OR lower(v_trigger_definition) NOT LIKE '%payment_gateway%'
      OR lower(v_trigger_definition) NOT LIKE '%payment_amount_cents%'
      OR lower(v_trigger_definition) NOT LIKE '%fulfilment_type%'
      OR lower(v_trigger_definition) NOT LIKE '%review_extended%'
      OR lower(v_trigger_definition) NOT LIKE '%reject_custom_order_terms_snapshot_mutation%' THEN
    RAISE EXCEPTION 'orders_custom_order_terms_immutable exists with an unexpected definition: %', v_trigger_definition;
  END IF;
END
$custom_order_acceptance_immutable_trigger$;

COMMENT ON COLUMN public.orders.custom_order_accepted_at IS
  'Server-recorded buyer acceptance time for the immutable custom-order terms snapshot.';
COMMENT ON COLUMN public.orders.custom_order_terms_snapshot IS
  'Immutable server-generated terms accepted by the buyer before held-payout custom-order checkout.';

-- Give item references an order-scoped key so both disputes and settlement
-- ledger rows can prove that their line belongs to the same parent order.
DO $held_payout_extensions_order_item_key$
DECLARE
  v_constraint_count integer;
  v_order_id_attnum smallint;
  v_id_attnum smallint;
BEGIN
  SELECT attnum INTO v_order_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.order_items'::regclass AND attname = 'order_id' AND NOT attisdropped;
  SELECT attnum INTO v_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.order_items'::regclass AND attname = 'id' AND NOT attisdropped;
  IF v_order_id_attnum IS NULL OR v_id_attnum IS NULL THEN
    RAISE EXCEPTION 'order_items order-scoped key columns are missing';
  END IF;

  SELECT count(*) INTO v_constraint_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.order_items'::regclass
     AND c.conname = 'order_items_order_id_id_key'
     AND c.contype = 'u'
     AND c.conkey = ARRAY[v_order_id_attnum, v_id_attnum]::smallint[]
     AND NOT c.condeferrable
     AND c.convalidated;
  IF v_constraint_count = 0 THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
                WHERE c.conrelid = 'public.order_items'::regclass
                  AND c.conname = 'order_items_order_id_id_key') THEN
      RAISE EXCEPTION 'order_items_order_id_id_key exists with an unexpected definition';
    END IF;
    ALTER TABLE public.order_items
      ADD CONSTRAINT order_items_order_id_id_key UNIQUE (order_id, id);
  ELSIF v_constraint_count <> 1 THEN
    RAISE EXCEPTION 'order_items_order_id_id_key exists with unexpected definitions';
  END IF;
END
$held_payout_extensions_order_item_key$;

ALTER TABLE public.settlement_ledger
  ADD COLUMN IF NOT EXISTS release_batch_key text;

-- Per-line payout completion and seller-reward claims are distinct from the
-- existing one-row-per-order finalizer used by single-seller orders.
CREATE TABLE IF NOT EXISTS public.settlement_basket_line_finalizations (
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  seller_id uuid NOT NULL,
  payout_id text NOT NULL,
  stripe_account_id text NOT NULL,
  release_batch_key text NOT NULL,
  finalized_at timestamptz NOT NULL DEFAULT now(),
  reward_issued_at timestamptz,
  CONSTRAINT settlement_basket_line_finalizations_pkey PRIMARY KEY (order_id, order_line_id),
  CONSTRAINT settlement_basket_line_finalizations_line_fkey
    FOREIGN KEY (order_id, order_line_id)
    REFERENCES public.order_items(order_id, id) ON DELETE RESTRICT,
  CONSTRAINT settlement_basket_line_finalizations_batch_check
    CHECK (release_batch_key = btrim(release_batch_key) AND length(release_batch_key) BETWEEN 1 AND 64),
  CONSTRAINT settlement_basket_line_finalizations_provider_ids_check
    CHECK (length(btrim(payout_id)) > 0 AND length(btrim(stripe_account_id)) > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS settlement_basket_one_reward_per_seller
  ON public.settlement_basket_line_finalizations(order_id, seller_id)
  WHERE reward_issued_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.settlement_basket_order_finalizations (
  order_id uuid PRIMARY KEY REFERENCES public.orders(id) ON DELETE RESTRICT,
  finalized_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.settlement_basket_line_finalizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.settlement_basket_order_finalizations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.settlement_basket_line_finalizations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.settlement_basket_order_finalizations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.settlement_basket_line_finalizations TO service_role;
GRANT ALL ON TABLE public.settlement_basket_order_finalizations TO service_role;

DO $held_payout_extensions_basket_finalization_schema$
DECLARE
  v_bad_columns text[];
  v_line_pk_count integer;
  v_line_fk_count integer;
  v_parent_pk_count integer;
  v_parent_fk_count integer;
  v_reward_index_definition text;
  v_reward_index_unique boolean;
  v_reward_index_valid boolean;
  v_reward_index_ready boolean;
BEGIN
  SELECT array_agg(expected.table_name || '.' || expected.column_name ORDER BY expected.table_name, expected.column_name)
    INTO v_bad_columns
    FROM (VALUES
      ('settlement_basket_line_finalizations', 'order_id', 'uuid', 'NO'),
      ('settlement_basket_line_finalizations', 'order_line_id', 'uuid', 'NO'),
      ('settlement_basket_line_finalizations', 'seller_id', 'uuid', 'NO'),
      ('settlement_basket_line_finalizations', 'payout_id', 'text', 'NO'),
      ('settlement_basket_line_finalizations', 'stripe_account_id', 'text', 'NO'),
      ('settlement_basket_line_finalizations', 'release_batch_key', 'text', 'NO'),
      ('settlement_basket_line_finalizations', 'finalized_at', 'timestamp with time zone', 'NO'),
      ('settlement_basket_line_finalizations', 'reward_issued_at', 'timestamp with time zone', 'YES'),
      ('settlement_basket_order_finalizations', 'order_id', 'uuid', 'NO'),
      ('settlement_basket_order_finalizations', 'finalized_at', 'timestamp with time zone', 'NO')
    ) AS expected(table_name, column_name, data_type, is_nullable)
    LEFT JOIN information_schema.columns actual
      ON actual.table_schema = 'public'
     AND actual.table_name = expected.table_name
     AND actual.column_name = expected.column_name
   WHERE actual.column_name IS NULL
      OR actual.data_type IS DISTINCT FROM expected.data_type
      OR actual.is_nullable IS DISTINCT FROM expected.is_nullable;
  IF v_bad_columns IS NOT NULL THEN
    RAISE EXCEPTION 'basket payout finalization columns are missing or mismatched: %', array_to_string(v_bad_columns, ', ');
  END IF;

  SELECT count(*) INTO v_line_pk_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_basket_line_finalizations'::regclass
     AND c.conname = 'settlement_basket_line_finalizations_pkey'
     AND c.contype = 'p'
     AND c.conkey = ARRAY[
       (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = c.conrelid AND attname = 'order_id' AND NOT attisdropped),
       (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = c.conrelid AND attname = 'order_line_id' AND NOT attisdropped)
     ]::smallint[];
  SELECT count(*) INTO v_line_fk_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_basket_line_finalizations'::regclass
     AND c.conname = 'settlement_basket_line_finalizations_line_fkey'
     AND c.contype = 'f'
     AND c.confrelid = 'public.order_items'::regclass
     AND c.confdeltype = 'r'
     AND c.convalidated
     AND NOT c.condeferrable;
  SELECT count(*) INTO v_parent_pk_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_basket_order_finalizations'::regclass
     AND c.conname = 'settlement_basket_order_finalizations_pkey'
     AND c.contype = 'p'
     AND c.conkey = ARRAY[(SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = c.conrelid AND attname = 'order_id' AND NOT attisdropped)]::smallint[];
  SELECT count(*) INTO v_parent_fk_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_basket_order_finalizations'::regclass
     AND c.conname = 'settlement_basket_order_finalizations_order_id_fkey'
     AND c.contype = 'f'
     AND c.confrelid = 'public.orders'::regclass
     AND c.confdeltype = 'r'
     AND c.convalidated
     AND NOT c.condeferrable;
  IF v_line_pk_count <> 1 OR v_line_fk_count <> 1 OR v_parent_pk_count <> 1 OR v_parent_fk_count <> 1 THEN
    RAISE EXCEPTION 'basket payout finalization primary/foreign keys are missing or mismatched';
  END IF;

  SELECT pg_catalog.pg_get_indexdef(i.indexrelid), i.indisunique, i.indisvalid, i.indisready
    INTO v_reward_index_definition, v_reward_index_unique, v_reward_index_valid, v_reward_index_ready
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class index_class ON index_class.oid = i.indexrelid
   WHERE i.indrelid = 'public.settlement_basket_line_finalizations'::regclass
     AND index_class.relname = 'settlement_basket_one_reward_per_seller';
  IF v_reward_index_definition IS NULL OR NOT coalesce(v_reward_index_unique, false)
      OR NOT coalesce(v_reward_index_valid, false) OR NOT coalesce(v_reward_index_ready, false)
      OR regexp_replace(lower(v_reward_index_definition), '[[:space:]()]', '', 'g')
           NOT LIKE '%onpublic.settlement_basket_line_finalizationsusingbtreeorder_id,seller_idwherereward_issued_atisnotnull%' THEN
    RAISE EXCEPTION 'settlement_basket_one_reward_per_seller index is missing or mismatched: %', v_reward_index_definition;
  END IF;
END
$held_payout_extensions_basket_finalization_schema$;

DO $held_payout_extensions_release_batch_column$
DECLARE
  v_data_type text;
  v_nullable text;
  v_default text;
  v_constraint_definition text;
  v_constraint_normalized text;
  v_constraint_type "char";
  v_constraint_validated boolean;
BEGIN
  SELECT data_type, is_nullable, column_default
    INTO v_data_type, v_nullable, v_default
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'settlement_ledger'
     AND column_name = 'release_batch_key';
  IF v_data_type IS DISTINCT FROM 'text' OR v_nullable IS DISTINCT FROM 'YES' OR v_default IS NOT NULL THEN
    RAISE EXCEPTION 'settlement_ledger.release_batch_key has an unexpected definition';
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(c.oid, true), c.contype, c.convalidated
    INTO v_constraint_definition, v_constraint_type, v_constraint_validated
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_ledger'::regclass
     AND c.conname = 'settlement_ledger_release_batch_key_check';
  IF v_constraint_definition IS NULL THEN
    ALTER TABLE public.settlement_ledger
      ADD CONSTRAINT settlement_ledger_release_batch_key_check
      CHECK (
        release_batch_key IS NULL
        OR (release_batch_key = btrim(release_batch_key) AND length(release_batch_key) BETWEEN 1 AND 64)
      ) NOT VALID;
    ALTER TABLE public.settlement_ledger VALIDATE CONSTRAINT settlement_ledger_release_batch_key_check;
  ELSE
    v_constraint_normalized := regexp_replace(lower(v_constraint_definition), '[[:space:]()]', '', 'g');
    IF v_constraint_type <> 'c'
       OR v_constraint_normalized NOT IN (
             'checkrelease_batch_keyisnullorrelease_batch_key=btrimrelease_batch_keyandlengthrelease_batch_keybetween1and64',
             'checkrelease_batch_keyisnullorrelease_batch_key=btrimrelease_batch_keyandlengthrelease_batch_key>=1andlengthrelease_batch_key<=64'
           )
       OR NOT coalesce(v_constraint_validated, false) THEN
      RAISE EXCEPTION 'settlement_ledger_release_batch_key_check exists with an unexpected definition: %', v_constraint_definition;
    END IF;
  END IF;
END
$held_payout_extensions_release_batch_column$;

DO $held_payout_extensions_ledger_line_order_fk$
DECLARE
  v_order_id_attnum smallint;
  v_line_id_attnum smallint;
  v_item_order_id_attnum smallint;
  v_item_id_attnum smallint;
  v_fk_count integer;
BEGIN
  SELECT attnum INTO v_order_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.settlement_ledger'::regclass AND attname = 'order_id' AND NOT attisdropped;
  SELECT attnum INTO v_line_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.settlement_ledger'::regclass AND attname = 'order_line_id' AND NOT attisdropped;
  SELECT attnum INTO v_item_order_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.order_items'::regclass AND attname = 'order_id' AND NOT attisdropped;
  SELECT attnum INTO v_item_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.order_items'::regclass AND attname = 'id' AND NOT attisdropped;

  IF v_order_id_attnum IS NULL OR v_line_id_attnum IS NULL
     OR v_item_order_id_attnum IS NULL OR v_item_id_attnum IS NULL THEN
    RAISE EXCEPTION 'settlement ledger or order_items line-reference columns are missing';
  END IF;

  SELECT count(*) INTO v_fk_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_ledger'::regclass
     AND c.conname = 'settlement_ledger_order_line_order_fkey'
     AND c.contype = 'f'
     AND c.confrelid = 'public.order_items'::regclass
     AND c.conkey = ARRAY[v_order_id_attnum, v_line_id_attnum]::smallint[]
     AND c.confkey = ARRAY[v_item_order_id_attnum, v_item_id_attnum]::smallint[]
     AND c.confdeltype = 'r'
     AND c.confupdtype = 'a'
     AND c.confmatchtype = 's'
     AND NOT c.condeferrable
     AND c.convalidated;
  IF v_fk_count = 0 THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
                WHERE c.conrelid = 'public.settlement_ledger'::regclass
                  AND c.conname = 'settlement_ledger_order_line_order_fkey') THEN
      RAISE EXCEPTION 'settlement_ledger_order_line_order_fkey exists with an unexpected definition';
    END IF;
    ALTER TABLE public.settlement_ledger
      ADD CONSTRAINT settlement_ledger_order_line_order_fkey
      FOREIGN KEY (order_id, order_line_id)
      REFERENCES public.order_items(order_id, id) ON DELETE RESTRICT NOT VALID;
    ALTER TABLE public.settlement_ledger VALIDATE CONSTRAINT settlement_ledger_order_line_order_fkey;
  ELSIF v_fk_count <> 1 THEN
    RAISE EXCEPTION 'settlement_ledger_order_line_order_fkey exists with unexpected definitions';
  END IF;
END
$held_payout_extensions_ledger_line_order_fk$;

-- App-level basket disputes attach to a single order item. Stripe charge
-- disputes remain order/charge-wide and continue to use the existing path.
ALTER TABLE public.disputes
  ADD COLUMN IF NOT EXISTS order_item_id uuid;

DO $held_payout_extensions_dispute_order_item_fk$
DECLARE
  v_order_id_attnum smallint;
  v_item_id_attnum smallint;
  v_target_order_id_attnum smallint;
  v_target_item_id_attnum smallint;
  v_fk_count integer;
BEGIN
  SELECT attnum INTO v_order_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.disputes'::regclass AND attname = 'order_id' AND NOT attisdropped;
  SELECT attnum INTO v_item_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.disputes'::regclass AND attname = 'order_item_id' AND NOT attisdropped;
  SELECT attnum INTO v_target_order_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.order_items'::regclass AND attname = 'order_id' AND NOT attisdropped;
  SELECT attnum INTO v_target_item_id_attnum FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.order_items'::regclass AND attname = 'id' AND NOT attisdropped;

  IF v_order_id_attnum IS NULL OR v_item_id_attnum IS NULL
     OR v_target_order_id_attnum IS NULL OR v_target_item_id_attnum IS NULL THEN
    RAISE EXCEPTION 'disputes or order_items line-reference columns are missing';
  END IF;

  SELECT count(*) INTO v_fk_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.disputes'::regclass
     AND c.conname = 'disputes_order_id_order_item_id_fkey'
     AND c.contype = 'f'
     AND c.confrelid = 'public.order_items'::regclass
     AND c.conkey = ARRAY[v_order_id_attnum, v_item_id_attnum]::smallint[]
     AND c.confkey = ARRAY[v_target_order_id_attnum, v_target_item_id_attnum]::smallint[]
     AND c.confdeltype = 'r'
     AND c.confupdtype = 'a'
     AND c.confmatchtype = 's'
     AND NOT c.condeferrable
     AND c.convalidated;
  IF v_fk_count = 0 THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
                WHERE c.conrelid = 'public.disputes'::regclass
                  AND c.conname = 'disputes_order_id_order_item_id_fkey') THEN
      RAISE EXCEPTION 'disputes_order_id_order_item_id_fkey exists with an unexpected definition';
    END IF;
    ALTER TABLE public.disputes
      ADD CONSTRAINT disputes_order_id_order_item_id_fkey
      FOREIGN KEY (order_id, order_item_id)
      REFERENCES public.order_items(order_id, id) ON DELETE RESTRICT NOT VALID;
    ALTER TABLE public.disputes VALIDATE CONSTRAINT disputes_order_id_order_item_id_fkey;
  ELSIF v_fk_count <> 1 THEN
    RAISE EXCEPTION 'disputes_order_id_order_item_id_fkey exists with unexpected definitions';
  END IF;
END
$held_payout_extensions_dispute_order_item_fk$;

DO $held_payout_extensions_dispute_column$
DECLARE
  v_column_type text;
  v_nullable text;
  v_fk_count integer;
BEGIN
  SELECT data_type, is_nullable
    INTO v_column_type, v_nullable
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND table_name = 'disputes'
     AND column_name = 'order_item_id';
  IF v_column_type IS DISTINCT FROM 'uuid' OR v_nullable IS DISTINCT FROM 'YES' THEN
    RAISE EXCEPTION 'disputes.order_item_id has an unexpected type or nullability';
  END IF;

  SELECT count(*)
    INTO v_fk_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.disputes'::regclass
     AND c.conname = 'disputes_order_id_order_item_id_fkey'
     AND c.contype = 'f'
     AND c.confrelid = 'public.order_items'::regclass
     AND c.confdeltype = 'r'
     AND c.convalidated;
  IF v_fk_count <> 1 THEN
    RAISE EXCEPTION 'disputes order and item foreign key is missing or unexpected';
  END IF;
END
$held_payout_extensions_dispute_column$;

CREATE UNIQUE INDEX IF NOT EXISTS disputes_one_open_per_basket_item
  ON public.disputes(order_item_id)
  WHERE order_item_id IS NOT NULL AND closed_at IS NULL;

DO $held_payout_extensions_dispute_index$
DECLARE
  v_definition text;
  v_unique boolean;
  v_valid boolean;
  v_ready boolean;
BEGIN
  SELECT pg_catalog.pg_get_indexdef(i.indexrelid), i.indisunique, i.indisvalid, i.indisready
    INTO v_definition, v_unique, v_valid, v_ready
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class index_class ON index_class.oid = i.indexrelid
   WHERE i.indrelid = 'public.disputes'::regclass
      AND index_class.relname = 'disputes_one_open_per_basket_item';
   IF v_definition IS NULL OR NOT coalesce(v_unique, false)
      OR NOT coalesce(v_valid, false) OR NOT coalesce(v_ready, false)
      OR regexp_replace(lower(v_definition), '[[:space:]()]', '', 'g') NOT LIKE '%onpublic.disputesusingbtreeorder_item_idwhereorder_item_idisnotnullandclosed_atisnull%' THEN
     RAISE EXCEPTION 'disputes_one_open_per_basket_item index has an unexpected definition: %', v_definition;
   END IF;
END
$held_payout_extensions_dispute_index$;

DO $held_payout_extensions_dispute_rpc$
DECLARE
  v_function_oid oid;
  v_actual_source text;
  v_expected_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.raise_held_basket_item_dispute(
  p_order_item_id uuid,
  p_buyer_id uuid,
  p_reason text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
  v_order public.orders%rowtype;
  v_item public.order_items%rowtype;
  v_ledger_id uuid;
  v_dispute_id uuid;
  v_now timestamptz := now();
BEGIN
  IF p_order_item_id IS NULL OR p_buyer_id IS NULL
     OR nullif(trim(p_reason), '') IS NULL OR length(p_reason) > 2000 THEN
    RAISE EXCEPTION 'basket_item_dispute_input_invalid' USING errcode = '22023';
  END IF;

  SELECT order_id INTO v_order_id
    FROM public.order_items
   WHERE id = p_order_item_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_item_not_found' USING errcode = 'P0001';
  END IF;

  -- Every competing basket release/dispute locks parent -> item -> ledger.
  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_order_not_found' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_item
    FROM public.order_items
   WHERE id = p_order_item_id AND order_id = v_order.id
   FOR UPDATE;
  IF NOT FOUND OR v_order.type <> 'product_basket' OR v_item.buyer_id <> p_buyer_id
     OR v_order.buyer_id <> p_buyer_id THEN
    RAISE EXCEPTION 'basket_item_dispute_forbidden' USING errcode = '42501';
  END IF;
  IF v_order.status NOT IN ('paid_held', 'release_pending')
      OR v_item.delivery_status <> 'delivered' THEN
    RAISE EXCEPTION 'basket_item_not_disputable' USING errcode = '22023';
  END IF;
  IF v_item.review_deadline_at IS NULL OR v_item.review_deadline_at <= v_now THEN
    RAISE EXCEPTION 'basket_item_review_period_elapsed' USING errcode = 'P0001';
  END IF;
  IF coalesce(v_order.refund_status, 'none') <> 'none'
     OR v_order.status = 'chargeback_open'
      OR EXISTS (
        SELECT 1 FROM public.settlement_unallocated_refunds evidence
       JOIN public.settlement_unallocated_refund_resolutions resolution
         ON resolution.refund_id = evidence.refund_id
        AND resolution.order_id = evidence.order_id
       WHERE evidence.order_id = v_order.id AND resolution.state <> 'completed'
     ) THEN
    RAISE EXCEPTION 'basket_order_reconciliation_blocks_item_dispute' USING errcode = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.disputes d
     WHERE d.order_id = v_order.id
       AND (d.order_item_id IS NULL OR d.order_item_id = v_item.id)
       AND d.closed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'basket_item_or_order_dispute_already_open' USING errcode = '23505';
  END IF;

  SELECT id INTO v_ledger_id
    FROM public.settlement_ledger
   WHERE order_id = v_order.id AND order_line_id = v_item.id
     AND state = 'held' AND payout_id IS NULL
   ORDER BY id
   LIMIT 1
   FOR UPDATE;
  IF v_ledger_id IS NULL THEN
    RAISE EXCEPTION 'basket_item_payout_started_or_not_funded' USING errcode = 'P0001';
  END IF;

  INSERT INTO public.disputes (
    order_id, order_item_id, raised_by, against_user, reason, details, evidence_urls, status
  ) VALUES (
    v_order.id, v_item.id, p_buyer_id, v_item.seller_id,
    left(trim(p_reason), 240), 'Basket item ' || v_item.id::text || ': ' || trim(p_reason),
    ARRAY[]::text[], 'open'
  ) RETURNING id INTO v_dispute_id;

  UPDATE public.order_items
     SET delivery_status = 'disputed', updated_at = v_now
   WHERE id = v_item.id AND delivery_status = 'delivered';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_item_state_changed_while_disputing' USING errcode = '40001';
  END IF;

  INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  VALUES (
    p_buyer_id::text, 'buyer_raised_basket_item_dispute', v_order.id,
    v_order.status, v_order.status,
    jsonb_build_object('dispute_id', v_dispute_id, 'order_item_id', v_item.id, 'ledger_id', v_ledger_id)
  );
  RETURN v_dispute_id;
END;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'AS $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.raise_held_basket_item_dispute(uuid, uuid, text)');
  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
    EXECUTE 'REVOKE ALL ON FUNCTION public.raise_held_basket_item_dispute(uuid, uuid, text) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.raise_held_basket_item_dispute(uuid, uuid, text) TO service_role';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.prorettype::regtype::text,
           l.lanname, p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_security_definer, v_settings, v_return_type,
           v_language, v_volatility, v_defaults
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_security_definer IS DISTINCT FROM true
       OR coalesce(array_length(v_settings, 1), 0) <> 1
       OR regexp_replace(lower(v_settings[1]), '[[:space:]]', '', 'g') <> 'search_path=public,pg_temp'
       OR v_return_type <> 'uuid' OR v_language <> 'plpgsql' OR v_volatility <> 'v' OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing raise_held_basket_item_dispute(...) differs from migration definition or grants';
    END IF;
  END IF;
END
$held_payout_extensions_dispute_rpc$;

DO $held_payout_extensions_release_rpc$
DECLARE
  v_function_oid oid;
  v_actual_source text;
  v_expected_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.claim_held_order_line_release(
  p_order_id uuid,
  p_order_item_id uuid,
  p_expected_status text,
  p_actor text,
  p_reason text,
  p_release_batch_key text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order public.orders%rowtype;
  v_item public.order_items%rowtype;
  v_ledger public.settlement_ledger%rowtype;
  v_open_line_rows integer;
  v_has_seller_decision boolean := false;
  v_now timestamptz := now();
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_order_not_found' USING errcode = 'P0001';
  END IF;
  IF v_order.type <> 'product_basket' OR p_order_item_id IS NULL THEN
    RAISE EXCEPTION 'line_release_requires_product_basket_item' USING errcode = '22023';
  END IF;
  IF v_order.status IS DISTINCT FROM p_expected_status THEN
    RETURN false;
  END IF;
  IF p_actor IS NULL OR p_actor NOT IN ('buyer', 'admin', 'system')
     OR nullif(trim(p_reason), '') IS NULL OR length(p_reason) > 1000
     OR p_release_batch_key IS NULL OR p_release_batch_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'basket_line_release_input_invalid' USING errcode = '22023';
  END IF;
  IF v_order.status = 'chargeback_open' THEN
    RAISE EXCEPTION 'open_chargeback_blocks_basket_line_release' USING errcode = 'P0001';
  END IF;
  IF v_order.status NOT IN ('delivered', 'paid_held', 'release_pending', 'payout_failed', 'disputed') THEN
    RAISE EXCEPTION 'basket_order_status_cannot_enter_line_release: %', v_order.status USING errcode = '22023';
  END IF;

  SELECT * INTO v_item
    FROM public.order_items
   WHERE id = p_order_item_id AND order_id = p_order_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_order_item_not_found' USING errcode = 'P0001';
  END IF;
  v_has_seller_decision := EXISTS (
    SELECT 1 FROM public.disputes d
     WHERE d.order_id = p_order_id
       AND (d.order_item_id IS NULL OR d.order_item_id = p_order_item_id)
       AND d.closed_at IS NULL
       AND d.status = 'reviewing'
       AND d.resolved_at IS NOT NULL
       AND d.resolved_in_favour_of = 'seller'
  );
  IF v_item.delivery_status IS NULL
      OR (v_item.delivery_status NOT IN ('delivered', 'completed')
      AND NOT (p_actor = 'admin' AND v_item.delivery_status = 'disputed' AND v_has_seller_decision)) THEN
    RAISE EXCEPTION 'basket_item_not_delivered' USING errcode = '22023';
  END IF;
  SELECT count(*) INTO v_open_line_rows
    FROM public.settlement_ledger
   WHERE order_id = p_order_id AND order_line_id = p_order_item_id
     AND state IN ('held', 'release_pending') AND payout_id IS NULL;
  IF v_open_line_rows <> 1 THEN
    RAISE EXCEPTION 'basket_item_requires_exactly_one_unpaid_settlement_row' USING errcode = 'P0001';
  END IF;

  SELECT * INTO v_ledger
    FROM public.settlement_ledger
   WHERE order_id = p_order_id AND order_line_id = p_order_item_id
      AND state IN ('held', 'release_pending') AND payout_id IS NULL
    ORDER BY id
    LIMIT 1
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_item_has_no_held_settlement_line' USING errcode = 'P0001';
  END IF;
  IF p_actor = 'system'
     AND (v_item.review_deadline_at IS NULL OR v_item.review_deadline_at > v_now)
     AND NOT (v_ledger.state = 'release_pending' AND v_ledger.release_batch_key = p_release_batch_key) THEN
    RAISE EXCEPTION 'basket_item_review_deadline_not_elapsed' USING errcode = 'P0001';
  END IF;
  IF p_actor = 'admin'
     AND (v_item.review_deadline_at IS NULL OR v_item.review_deadline_at > v_now)
     AND NOT v_has_seller_decision
     AND NOT (v_ledger.state = 'release_pending' AND v_ledger.release_batch_key = p_release_batch_key) THEN
    RAISE EXCEPTION 'basket_item_admin_release_requires_elapsed_deadline_or_seller_decision' USING errcode = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.disputes d
     WHERE d.order_id = p_order_id AND d.closed_at IS NULL
       AND (d.order_item_id IS NULL OR d.order_item_id = p_order_item_id)
       AND NOT (p_actor = 'admin' AND d.status = 'reviewing'
         AND d.resolved_at IS NOT NULL AND d.resolved_in_favour_of = 'seller')
   ) THEN
    RAISE EXCEPTION 'unresolved_basket_item_dispute_blocks_release_or_split_needs_refund_allocation' USING errcode = 'P0001';
  END IF;
  IF coalesce(v_order.refund_status, 'none') IN ('pending', 'reconciliation_required', 'refunded')
     OR v_order.status = 'refunded'
     OR EXISTS (
       SELECT 1 FROM public.settlement_refunds
        WHERE order_id = p_order_id AND state IN ('pending', 'reversal_succeeded')
     )
     OR EXISTS (
       SELECT 1 FROM public.settlement_unallocated_refunds evidence
       JOIN public.settlement_unallocated_refund_resolutions resolution
         ON resolution.refund_id = evidence.refund_id
        AND resolution.order_id = evidence.order_id
        WHERE evidence.order_id = p_order_id AND resolution.state <> 'completed'
      ) OR public.has_pending_held_external_refund(p_order_id) THEN
    RAISE EXCEPTION 'order_refund_reconciliation_blocks_basket_line_release' USING errcode = 'P0001';
  END IF;

  IF v_ledger.state = 'release_pending' THEN
    IF v_ledger.release_batch_key IS DISTINCT FROM p_release_batch_key THEN
      RAISE EXCEPTION 'basket_line_release_batch_key_changed' USING errcode = '40001';
    END IF;
    RETURN true;
  END IF;
  IF v_ledger.release_batch_key IS NOT NULL
     AND v_ledger.release_batch_key IS DISTINCT FROM p_release_batch_key THEN
    RAISE EXCEPTION 'basket_line_release_batch_key_changed' USING errcode = '40001';
  END IF;

  UPDATE public.settlement_ledger
     SET state = 'release_pending', release_batch_key = p_release_batch_key,
         actor = p_actor, reason = p_reason, updated_at = v_now
    WHERE id = v_ledger.id AND state = 'held' AND payout_id IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_line_settlement_changed_before_release' USING errcode = '40001';
  END IF;

  IF v_order.status IN ('delivered', 'paid_held', 'disputed', 'payout_failed') THEN
    UPDATE public.orders SET status = 'release_pending', updated_at = v_now WHERE id = p_order_id;
  END IF;
  INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  VALUES (
    p_actor, 'basket_item_payout_release_started', p_order_id,
     v_order.status, CASE WHEN v_order.status IN ('delivered', 'paid_held', 'disputed', 'payout_failed') THEN 'release_pending' ELSE v_order.status END,
    jsonb_build_object('order_item_id', p_order_item_id, 'ledger_id', v_ledger.id, 'reason', p_reason)
  );
  RETURN true;
END;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'AS $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.claim_held_order_line_release(uuid, uuid, text, text, text, text)');
  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
    EXECUTE 'REVOKE ALL ON FUNCTION public.claim_held_order_line_release(uuid, uuid, text, text, text, text) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.claim_held_order_line_release(uuid, uuid, text, text, text, text) TO service_role';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.prorettype::regtype::text,
           l.lanname, p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_security_definer, v_settings, v_return_type,
           v_language, v_volatility, v_defaults
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_security_definer IS DISTINCT FROM true
       OR coalesce(array_length(v_settings, 1), 0) <> 1
       OR regexp_replace(lower(v_settings[1]), '[[:space:]]', '', 'g') <> 'search_path=public,pg_temp'
       OR v_return_type <> 'boolean' OR v_language <> 'plpgsql' OR v_volatility <> 'v' OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing claim_held_order_line_release(...) differs from migration definition or grants';
    END IF;
  END IF;
END
$held_payout_extensions_release_rpc$;

DO $held_payout_extensions_finalize_line_rpc$
DECLARE
  v_function_oid oid;
  v_actual_source text;
  v_expected_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.finalize_held_basket_line_payout(
  p_order_id uuid,
  p_order_item_id uuid,
  p_payout_id text,
  p_stripe_account_id text,
  p_release_batch_key text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order public.orders%rowtype;
  v_item public.order_items%rowtype;
  v_ledger public.settlement_ledger%rowtype;
  v_finalization public.settlement_basket_line_finalizations%rowtype;
  v_row_count integer;
  v_reward_claimed boolean := false;
  v_has_seller_decision boolean := false;
  v_parent_finalized uuid;
  v_parent_updated uuid;
  v_now timestamptz := now();
BEGIN
  IF p_order_id IS NULL OR p_order_item_id IS NULL
     OR nullif(btrim(p_payout_id), '') IS NULL
     OR nullif(btrim(p_stripe_account_id), '') IS NULL
     OR p_release_batch_key IS NULL OR p_release_batch_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'basket_line_payout_finalization_input_invalid' USING errcode = '22023';
  END IF;

  -- Match dispute/release lock order: parent -> item -> settlement row.
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.type <> 'product_basket' THEN
    RAISE EXCEPTION 'basket_order_not_found_for_payout_finalization' USING errcode = 'P0001';
  END IF;
  IF v_order.status = 'chargeback_open' OR v_order.status = 'refunded'
     OR coalesce(v_order.refund_status, 'none') IN ('pending', 'reconciliation_required', 'refunded')
     OR public.has_pending_held_external_refund(p_order_id) THEN
    RAISE EXCEPTION 'basket_order_reconciliation_blocks_line_finalization' USING errcode = 'P0001';
  END IF;

  SELECT * INTO v_item FROM public.order_items
   WHERE id = p_order_item_id AND order_id = p_order_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_order_item_not_found_for_payout_finalization' USING errcode = 'P0001';
  END IF;
  v_has_seller_decision := EXISTS (
    SELECT 1 FROM public.disputes d
     WHERE d.order_id = p_order_id
       AND (d.order_item_id IS NULL OR d.order_item_id = p_order_item_id)
       AND d.closed_at IS NULL AND d.status = 'reviewing'
       AND d.resolved_at IS NOT NULL AND d.resolved_in_favour_of = 'seller'
  );

  SELECT count(*) INTO v_row_count FROM public.settlement_ledger
   WHERE order_id = p_order_id AND order_line_id = p_order_item_id;
  IF v_row_count <> 1 THEN
    RAISE EXCEPTION 'basket_line_requires_exactly_one_settlement_row' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_ledger FROM public.settlement_ledger
   WHERE order_id = p_order_id AND order_line_id = p_order_item_id
   FOR UPDATE;
  IF v_ledger.seller_id IS DISTINCT FROM v_item.seller_id THEN
    RAISE EXCEPTION 'basket_line_settlement_seller_mismatch' USING errcode = '22023';
  END IF;

  SELECT * INTO v_finalization FROM public.settlement_basket_line_finalizations
   WHERE order_id = p_order_id AND order_line_id = p_order_item_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_finalization.seller_id IS DISTINCT FROM v_item.seller_id
       OR v_finalization.payout_id IS DISTINCT FROM p_payout_id
       OR v_finalization.stripe_account_id IS DISTINCT FROM p_stripe_account_id
       OR v_finalization.release_batch_key IS DISTINCT FROM p_release_batch_key
       OR v_ledger.state IS DISTINCT FROM 'released'
       OR v_ledger.payout_id IS DISTINCT FROM p_payout_id
       OR v_ledger.stripe_account_id IS DISTINCT FROM p_stripe_account_id
       OR v_ledger.release_batch_key IS DISTINCT FROM p_release_batch_key THEN
      RAISE EXCEPTION 'basket_line_finalization_evidence_mismatch' USING errcode = '22023';
    END IF;
    RETURN true;
  END IF;

  IF v_order.status IS DISTINCT FROM 'release_pending' THEN
    RAISE EXCEPTION 'basket_order_is_not_in_release_pending_state' USING errcode = 'P0001';
  END IF;
  IF v_item.delivery_status IS NULL
      OR (v_item.delivery_status NOT IN ('delivered', 'completed')
      AND NOT (v_item.delivery_status = 'disputed' AND v_has_seller_decision)) THEN
    RAISE EXCEPTION 'basket_line_not_delivered_at_payout_finalization' USING errcode = '22023';
  END IF;
  IF v_ledger.state <> 'release_pending'
     OR v_ledger.payout_id IS DISTINCT FROM p_payout_id
     OR v_ledger.stripe_account_id IS DISTINCT FROM p_stripe_account_id
     OR v_ledger.release_batch_key IS DISTINCT FROM p_release_batch_key THEN
    RAISE EXCEPTION 'basket_line_payout_does_not_match_claimed_batch' USING errcode = '22023';
  END IF;

  IF public.assert_held_order_release_allowed(p_order_id) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'basket_order_refund_gate_did_not_confirm_release' USING errcode = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.disputes d
     WHERE d.order_id = p_order_id
       AND (d.order_item_id IS NULL OR d.order_item_id = p_order_item_id)
       AND d.closed_at IS NULL
       AND NOT (d.status = 'reviewing' AND d.resolved_at IS NOT NULL AND d.resolved_in_favour_of = 'seller')
  ) THEN
    RAISE EXCEPTION 'unresolved_basket_item_dispute_blocks_payout_finalization' USING errcode = 'P0001';
  END IF;

  UPDATE public.settlement_ledger
     SET state = 'released', updated_at = v_now
   WHERE id = v_ledger.id AND state = 'release_pending'
     AND payout_id = p_payout_id AND stripe_account_id = p_stripe_account_id
     AND release_batch_key = p_release_batch_key;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_line_settlement_changed_before_finalization' USING errcode = '40001';
  END IF;

  UPDATE public.order_items
     SET delivery_status = 'completed', completed_at = coalesce(completed_at, v_now), updated_at = v_now
   WHERE id = p_order_item_id AND order_id = p_order_id
     AND (delivery_status IN ('delivered', 'completed') OR (delivery_status = 'disputed' AND v_has_seller_decision));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_item_state_changed_before_finalization' USING errcode = '40001';
  END IF;

  INSERT INTO public.settlement_basket_line_finalizations (
    order_id, order_line_id, seller_id, payout_id, stripe_account_id, release_batch_key, finalized_at
  ) VALUES (
    p_order_id, p_order_item_id, v_item.seller_id, p_payout_id, p_stripe_account_id, p_release_batch_key, v_now
  ) ON CONFLICT (order_id, order_line_id) DO NOTHING;
  SELECT * INTO v_finalization FROM public.settlement_basket_line_finalizations
   WHERE order_id = p_order_id AND order_line_id = p_order_item_id
   FOR UPDATE;
  IF NOT FOUND
     OR v_finalization.seller_id IS DISTINCT FROM v_item.seller_id
     OR v_finalization.payout_id IS DISTINCT FROM p_payout_id
     OR v_finalization.stripe_account_id IS DISTINCT FROM p_stripe_account_id
     OR v_finalization.release_batch_key IS DISTINCT FROM p_release_batch_key THEN
    RAISE EXCEPTION 'basket_line_finalization_claim_conflict' USING errcode = '23505';
  END IF;

  UPDATE public.settlement_basket_line_finalizations
     SET reward_issued_at = v_now
   WHERE order_id = p_order_id AND order_line_id = p_order_item_id
     AND reward_issued_at IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.settlement_basket_line_finalizations prior
        WHERE prior.order_id = p_order_id AND prior.seller_id = v_item.seller_id
          AND prior.reward_issued_at IS NOT NULL
     )
  RETURNING true INTO v_reward_claimed;
  IF coalesce(v_reward_claimed, false) THEN
    PERFORM public.issue_trust(
      v_item.seller_id,
      100,
      'complete_order',
      p_order_id,
      format('Marketplace basket seller payout completed: %s', coalesce(v_item.title, p_order_id::text))
    );
  END IF;

  UPDATE public.disputes
     SET status = 'resolved', closed_at = v_now, updated_at = v_now
   WHERE order_id = p_order_id AND order_item_id = p_order_item_id
     AND status = 'reviewing' AND resolved_in_favour_of = 'seller' AND closed_at IS NULL;

  INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  VALUES (
    'system', 'basket_item_bank_payout_paid', p_order_id, 'release_pending', 'released',
    jsonb_build_object('order_item_id', p_order_item_id, 'ledger_id', v_ledger.id,
      'payout_id', p_payout_id, 'stripe_account_id', p_stripe_account_id,
      'release_batch_key', p_release_batch_key, 'seller_reward_issued', coalesce(v_reward_claimed, false))
  );

  IF EXISTS (SELECT 1 FROM public.order_items WHERE order_id = p_order_id)
     AND NOT EXISTS (
       SELECT 1
         FROM public.order_items item
         LEFT JOIN public.settlement_ledger ledger
           ON ledger.order_id = item.order_id AND ledger.order_line_id = item.id
        WHERE item.order_id = p_order_id
        GROUP BY item.id
       HAVING count(ledger.id) <> 1
           OR bool_or(ledger.state NOT IN ('released', 'refunded', 'reversed'))
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.settlement_ledger ledger
        WHERE ledger.order_id = p_order_id
          AND (ledger.order_line_id IS NULL OR NOT EXISTS (
            SELECT 1 FROM public.order_items item
             WHERE item.order_id = p_order_id AND item.id = ledger.order_line_id
          ))
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.disputes d
        WHERE d.order_id = p_order_id AND d.closed_at IS NULL
          AND (
            d.status IS DISTINCT FROM 'reviewing'
            OR d.resolved_at IS NULL
            OR d.resolved_in_favour_of IS DISTINCT FROM 'seller'
            OR (d.order_item_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM public.settlement_ledger ledger
               WHERE ledger.order_id = p_order_id
                 AND ledger.order_line_id = d.order_item_id
                 AND ledger.state = 'released'
            ))
          )
     ) THEN
    INSERT INTO public.settlement_basket_order_finalizations (order_id, finalized_at)
    VALUES (p_order_id, v_now)
    ON CONFLICT (order_id) DO NOTHING
    RETURNING order_id INTO v_parent_finalized;
    IF v_parent_finalized IS NOT NULL THEN
      UPDATE public.orders
         SET status = 'released', released_at = coalesce(released_at, v_now),
             escrow_released_at = coalesce(escrow_released_at, v_now), updated_at = v_now
       WHERE id = p_order_id AND status = 'release_pending'
       RETURNING id INTO v_parent_updated;
      IF v_parent_updated IS NULL THEN
        RAISE EXCEPTION 'basket_parent_changed_before_finalization' USING errcode = '40001';
      END IF;
      UPDATE public.disputes
         SET status = 'resolved', closed_at = v_now, updated_at = v_now
       WHERE order_id = p_order_id
         AND status = 'reviewing' AND resolved_in_favour_of = 'seller' AND closed_at IS NULL;
      INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
      VALUES (
        'system', 'basket_order_all_lines_finalized', p_order_id, v_order.status, 'released',
        jsonb_build_object(
          'settlement_line_count', (SELECT count(*) FROM public.settlement_ledger WHERE order_id = p_order_id),
          'payout_finalized_line_count', (SELECT count(*) FROM public.settlement_basket_line_finalizations WHERE order_id = p_order_id)
        )
      );
    END IF;
  END IF;
  RETURN true;
END;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'AS $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.finalize_held_basket_line_payout(uuid, uuid, text, text, text)');
  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
    EXECUTE 'REVOKE ALL ON FUNCTION public.finalize_held_basket_line_payout(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.finalize_held_basket_line_payout(uuid, uuid, text, text, text) TO service_role';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.prorettype::regtype::text,
           l.lanname, p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_security_definer, v_settings, v_return_type,
           v_language, v_volatility, v_defaults
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_security_definer IS DISTINCT FROM true
       OR coalesce(array_length(v_settings, 1), 0) <> 1
       OR regexp_replace(lower(v_settings[1]), '[[:space:]]', '', 'g') <> 'search_path=public,pg_temp'
       OR v_return_type <> 'boolean' OR v_language <> 'plpgsql' OR v_volatility <> 'v' OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing finalize_held_basket_line_payout(...) differs from migration definition or grants';
    END IF;
  END IF;
END
$held_payout_extensions_finalize_line_rpc$;

-- Basket refunds are deliberately full-line only during the live pilot. The
-- claim locks parent -> item -> ledger and creates the request atomically, so
-- an item cannot race a payout claim or a second app refund.
DO $held_payout_extensions_claim_basket_refund_rpc$
DECLARE
  v_function_oid oid;
  v_actual_source text;
  v_expected_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.claim_held_basket_line_refund(
  p_ledger_id uuid,
  p_amount_cents integer,
  p_actor text,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
  v_order_line_id uuid;
  v_order public.orders%rowtype;
  v_item public.order_items%rowtype;
  v_ledger public.settlement_ledger%rowtype;
  v_buyer_total bigint;
  v_seller_reversal bigint;
  v_refund_id uuid;
BEGIN
  IF p_ledger_id IS NULL OR p_amount_cents IS NULL OR p_amount_cents <= 0
     OR p_actor IS NULL OR nullif(btrim(p_actor), '') IS NULL
     OR p_reason IS NULL OR nullif(btrim(p_reason), '') IS NULL OR length(p_reason) > 1000 THEN
    RAISE EXCEPTION 'basket_line_refund_input_invalid' USING errcode = '22023';
  END IF;

  SELECT order_id, order_line_id INTO v_order_id, v_order_line_id
    FROM public.settlement_ledger WHERE id = p_ledger_id;
  IF NOT FOUND OR v_order_line_id IS NULL THEN
    RAISE EXCEPTION 'basket_line_refund_ledger_not_found' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.type IS DISTINCT FROM 'product_basket' THEN
    RAISE EXCEPTION 'basket_order_not_found_for_line_refund' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_item FROM public.order_items
   WHERE id = v_order_line_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_item_not_found_for_line_refund' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_ledger FROM public.settlement_ledger
   WHERE id = p_ledger_id AND order_id = v_order_id AND order_line_id = v_item.id FOR UPDATE;
  IF NOT FOUND OR v_ledger.seller_id IS DISTINCT FROM v_item.seller_id
     OR v_ledger.gross_amount_cents::bigint IS DISTINCT FROM v_item.subtotal_cents::bigint
     OR v_ledger.buyer_fee_cents::bigint IS DISTINCT FROM coalesce(v_item.buyer_fee_cents, 0)::bigint THEN
    RAISE EXCEPTION 'basket_line_refund_ledger_mismatch' USING errcode = '22023';
  END IF;

  IF v_order.status NOT IN ('paid_held', 'release_pending')
     OR coalesce(v_order.refund_status, 'none') <> 'none'
     OR v_ledger.state IS DISTINCT FROM 'held' OR v_ledger.payout_id IS NOT NULL THEN
    RAISE EXCEPTION 'basket_line_refund_not_eligible_or_reconciliation_in_progress' USING errcode = 'P0001';
  END IF;
  IF v_ledger.gross_amount_cents <= 0 OR v_ledger.buyer_fee_cents < 0
     OR v_ledger.buyer_refunded_cents <> 0 OR v_ledger.gross_refunded_cents <> 0
     OR v_ledger.seller_reversed_cents < 0
     OR v_ledger.seller_reversed_cents > v_ledger.original_amount_cents THEN
    RAISE EXCEPTION 'basket_line_refund_prior_or_invalid_allocation' USING errcode = '22023';
  END IF;
  v_buyer_total := v_ledger.gross_amount_cents::bigint + v_ledger.buyer_fee_cents::bigint;
  IF v_buyer_total <= 0 OR v_buyer_total > 2147483647 OR p_amount_cents::bigint <> v_buyer_total THEN
    RAISE EXCEPTION 'basket_refund_must_equal_full_line_total_including_buyer_fee' USING errcode = '22023';
  END IF;
  v_seller_reversal := v_ledger.original_amount_cents::bigint - v_ledger.seller_reversed_cents::bigint;
  IF v_seller_reversal < 0 OR v_seller_reversal > 2147483647
     OR (v_seller_reversal > 0 AND v_ledger.transfer_id IS NULL) THEN
    RAISE EXCEPTION 'basket_line_seller_recovery_is_unavailable' USING errcode = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.disputes d
     WHERE d.order_id = v_order_id
       AND (d.order_item_id IS NULL OR d.order_item_id = v_item.id)
       AND d.closed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'open_app_dispute_keeps_basket_line_held' USING errcode = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.settlement_refunds
      WHERE order_id = v_order_id AND state IN ('pending', 'reversal_succeeded')
  ) OR public.has_pending_held_external_refund(v_order_id) OR EXISTS (
     SELECT 1
       FROM public.settlement_unallocated_refunds evidence
      JOIN public.settlement_unallocated_refund_resolutions resolution
        ON resolution.refund_id = evidence.refund_id AND resolution.order_id = evidence.order_id
     WHERE evidence.order_id = v_order_id AND resolution.state <> 'completed'
  ) THEN
    RAISE EXCEPTION 'basket_order_refund_reconciliation_in_progress' USING errcode = 'P0001';
  END IF;

  INSERT INTO public.settlement_refunds (
    ledger_id, order_id, amount_cents, seller_reversal_amount_cents,
    order_status_before, refund_status_before, state, created_by, reason
  ) VALUES (
    v_ledger.id, v_order_id, p_amount_cents, v_seller_reversal::integer,
    v_order.status, coalesce(v_order.refund_status, 'none'), 'pending', p_actor, btrim(p_reason)
  ) RETURNING id INTO v_refund_id;

  UPDATE public.orders
     SET status = 'refund_pending', refund_status = 'pending', updated_at = now()
   WHERE id = v_order_id;
  INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  VALUES (
    p_actor, 'basket_line_full_refund_claimed', v_order_id,
    jsonb_build_object('status', v_order.status, 'refund_status', v_order.refund_status)::text,
    jsonb_build_object('status', 'refund_pending', 'refund_status', 'pending')::text,
    jsonb_build_object(
      'refund_request_id', v_refund_id, 'ledger_id', v_ledger.id,
      'order_item_id', v_item.id, 'amount_cents', p_amount_cents,
      'seller_reversal_cents', v_seller_reversal, 'reason', btrim(p_reason)
    )
  );
  RETURN jsonb_build_object(
    'refund_request_id', v_refund_id,
    'seller_reversal_amount_cents', v_seller_reversal,
    'order_status_before', v_order.status,
    'refund_status_before', coalesce(v_order.refund_status, 'none'),
    'provider_attempt', 0
  );
END;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'AS $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.claim_held_basket_line_refund(uuid, integer, text, text)');
  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, pg_catalog.pg_get_function_result(p.oid), l.lanname,
           p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_security_definer, v_settings, v_return_type, v_language,
           v_volatility, v_defaults
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_security_definer IS DISTINCT FROM true
       OR coalesce(v_settings, ARRAY[]::text[]) <> ARRAY['search_path=public, pg_temp']::text[]
       OR v_return_type <> 'jsonb' OR v_language <> 'plpgsql' OR v_volatility <> 'v' OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing claim_held_basket_line_refund(...) differs from migration definition or grants';
    END IF;
  END IF;
  EXECUTE 'REVOKE ALL ON FUNCTION public.claim_held_basket_line_refund(uuid, integer, text, text) FROM PUBLIC, anon, authenticated';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.claim_held_basket_line_refund(uuid, integer, text, text) TO service_role';
END
$held_payout_extensions_claim_basket_refund_rpc$;

-- Recheck the local request after transfer recovery and immediately before the
-- provider refund call. Split/admin-partial cases and open app disputes remain
-- blocked; an observed external refund leaves the parent quarantined.
DO $held_payout_extensions_assert_basket_refund_rpc$
DECLARE
  v_function_oid oid;
  v_actual_source text;
  v_expected_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.assert_held_basket_line_refund_allowed(
  p_refund_request_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
  v_order_line_id uuid;
  v_ledger_id uuid;
  v_order public.orders%rowtype;
  v_refund public.settlement_refunds%rowtype;
  v_item public.order_items%rowtype;
  v_ledger public.settlement_ledger%rowtype;
BEGIN
  IF p_refund_request_id IS NULL THEN
    RAISE EXCEPTION 'basket_line_refund_request_required' USING errcode = '22023';
  END IF;
  SELECT order_id, ledger_id INTO v_order_id, v_ledger_id
    FROM public.settlement_refunds WHERE id = p_refund_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_line_refund_request_not_found' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.type IS DISTINCT FROM 'product_basket'
     OR v_order.status IS DISTINCT FROM 'refund_pending'
     OR coalesce(v_order.refund_status, 'none') IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'basket_order_changed_before_provider_refund' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_refund FROM public.settlement_refunds
   WHERE id = p_refund_request_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_refund.ledger_id IS DISTINCT FROM v_ledger_id
     OR v_refund.state IS DISTINCT FROM 'reversal_succeeded' THEN
    RAISE EXCEPTION 'basket_line_refund_recovery_not_confirmed' USING errcode = 'P0001';
  END IF;
  SELECT order_line_id INTO v_order_line_id FROM public.settlement_ledger
   WHERE id = v_ledger_id AND order_id = v_order_id;
  IF NOT FOUND OR v_order_line_id IS NULL THEN
    RAISE EXCEPTION 'basket_line_refund_line_missing' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_item FROM public.order_items
   WHERE id = v_order_line_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_item_not_found_before_provider_refund' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_ledger FROM public.settlement_ledger
   WHERE id = v_ledger_id AND order_id = v_order_id AND order_line_id = v_item.id FOR UPDATE;
  IF NOT FOUND OR v_ledger.seller_id IS DISTINCT FROM v_item.seller_id
     OR v_ledger.gross_amount_cents::bigint IS DISTINCT FROM v_item.subtotal_cents::bigint
     OR v_ledger.buyer_fee_cents::bigint IS DISTINCT FROM coalesce(v_item.buyer_fee_cents, 0)::bigint
     OR v_ledger.state IS DISTINCT FROM 'held' OR v_ledger.payout_id IS NOT NULL
     OR v_ledger.buyer_refunded_cents <> 0 OR v_ledger.gross_refunded_cents <> 0
     OR v_refund.amount_cents::bigint <> v_ledger.gross_amount_cents::bigint + v_ledger.buyer_fee_cents::bigint
     OR v_refund.seller_reversal_amount_cents::bigint < 0
     OR v_refund.seller_reversal_amount_cents::bigint <> v_ledger.original_amount_cents::bigint - v_ledger.seller_reversed_cents::bigint THEN
    RAISE EXCEPTION 'basket_line_refund_no_longer_matches_full_line' USING errcode = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.disputes d
     WHERE d.order_id = v_order_id
       AND (d.order_item_id IS NULL OR d.order_item_id = v_item.id)
       AND d.closed_at IS NULL
   ) OR EXISTS (
    SELECT 1 FROM public.settlement_unallocated_refunds evidence
      JOIN public.settlement_unallocated_refund_resolutions resolution
        ON resolution.refund_id = evidence.refund_id AND resolution.order_id = evidence.order_id
      WHERE evidence.order_id = v_order_id AND resolution.state <> 'completed'
   ) OR public.has_pending_held_external_refund(v_order_id) OR EXISTS (
    SELECT 1 FROM public.settlement_refunds other_refund
     WHERE other_refund.order_id = v_order_id AND other_refund.id <> p_refund_request_id
       AND other_refund.state IN ('pending', 'reversal_succeeded')
  ) THEN
    RAISE EXCEPTION 'basket_refund_reconciliation_or_dispute_blocks_provider_refund' USING errcode = 'P0001';
  END IF;
  RETURN true;
END;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'AS $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.assert_held_basket_line_refund_allowed(uuid)');
  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, pg_catalog.pg_get_function_result(p.oid), l.lanname,
           p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_security_definer, v_settings, v_return_type, v_language,
           v_volatility, v_defaults
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_security_definer IS DISTINCT FROM true
       OR coalesce(v_settings, ARRAY[]::text[]) <> ARRAY['search_path=public, pg_temp']::text[]
       OR v_return_type <> 'boolean' OR v_language <> 'plpgsql' OR v_volatility <> 'v' OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing assert_held_basket_line_refund_allowed(...) differs from migration definition or grants';
    END IF;
  END IF;
  EXECUTE 'REVOKE ALL ON FUNCTION public.assert_held_basket_line_refund_allowed(uuid) FROM PUBLIC, anon, authenticated';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.assert_held_basket_line_refund_allowed(uuid) TO service_role';
END
$held_payout_extensions_assert_basket_refund_rpc$;

-- Recheck a single-item refund after seller recovery and immediately before
-- the provider refund call. Exclude the current request, but block concurrent
-- refunds, unresolved external-refund evidence, and open app disputes.
DO $held_payout_extensions_assert_single_refund_rpc$
DECLARE
  v_function_oid oid;
  v_actual_source text;
  v_expected_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.assert_held_single_item_refund_allowed(
  p_refund_request_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
  v_ledger_id uuid;
  v_order public.orders%rowtype;
  v_refund public.settlement_refunds%rowtype;
  v_ledger public.settlement_ledger%rowtype;
  v_buyer_total bigint;
  v_seller_reversal bigint;
BEGIN
  IF p_refund_request_id IS NULL THEN
    RAISE EXCEPTION 'single_item_refund_request_required' USING errcode = '22023';
  END IF;
  SELECT order_id, ledger_id INTO v_order_id, v_ledger_id
    FROM public.settlement_refunds WHERE id = p_refund_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'single_item_refund_request_not_found' USING errcode = 'P0001';
  END IF;

  -- Keep the same lock order as order settlement and refund claims.
  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.type = 'product_basket'
     OR v_order.status IS DISTINCT FROM 'refund_pending'
     OR coalesce(v_order.refund_status, 'none') IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'single_item_order_changed_before_provider_refund' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_refund FROM public.settlement_refunds
   WHERE id = p_refund_request_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_refund.ledger_id IS DISTINCT FROM v_ledger_id
     OR v_refund.state IS DISTINCT FROM 'reversal_succeeded' THEN
    RAISE EXCEPTION 'single_item_refund_recovery_not_confirmed' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_ledger FROM public.settlement_ledger
   WHERE id = v_ledger_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_ledger.state IS DISTINCT FROM 'held' OR v_ledger.payout_id IS NOT NULL
     OR v_ledger.gross_amount_cents <= 0 OR v_ledger.buyer_fee_cents < 0
     OR v_ledger.buyer_refunded_cents <> 0 OR v_ledger.gross_refunded_cents <> 0
     OR v_ledger.seller_reversed_cents < 0
     OR v_ledger.seller_reversed_cents > v_ledger.original_amount_cents THEN
    RAISE EXCEPTION 'single_item_refund_line_no_longer_eligible' USING errcode = '22023';
  END IF;

  v_buyer_total := v_ledger.gross_amount_cents::bigint + v_ledger.buyer_fee_cents::bigint;
  v_seller_reversal := v_ledger.original_amount_cents::bigint - v_ledger.seller_reversed_cents::bigint;
  IF v_buyer_total <= 0 OR v_buyer_total > 2147483647
     OR v_refund.amount_cents::bigint IS DISTINCT FROM v_buyer_total
     OR v_seller_reversal < 0 OR v_seller_reversal > 2147483647
     OR v_refund.seller_reversal_amount_cents::bigint IS DISTINCT FROM v_seller_reversal
     OR (v_seller_reversal > 0 AND (v_ledger.transfer_id IS NULL OR v_refund.stripe_transfer_reversal_id IS NULL))
     OR (v_seller_reversal = 0 AND v_refund.stripe_transfer_reversal_id IS NOT NULL) THEN
    RAISE EXCEPTION 'single_item_refund_allocation_no_longer_matches_full_amount' USING errcode = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.disputes d
     WHERE d.order_id = v_order_id AND d.closed_at IS NULL
  ) OR EXISTS (
    SELECT 1 FROM public.settlement_unallocated_refunds evidence
      JOIN public.settlement_unallocated_refund_resolutions resolution
        ON resolution.refund_id = evidence.refund_id AND resolution.order_id = evidence.order_id
      WHERE evidence.order_id = v_order_id AND resolution.state <> 'completed'
    ) OR public.has_pending_held_external_refund(v_order_id) OR EXISTS (
      SELECT 1 FROM public.settlement_refunds other_refund
       WHERE other_refund.order_id = v_order_id AND other_refund.id <> p_refund_request_id
         AND other_refund.state IN ('pending', 'reversal_succeeded')
    ) THEN
    RAISE EXCEPTION 'single_item_refund_reconciliation_or_dispute_blocks_provider_refund' USING errcode = 'P0001';
  END IF;
  RETURN true;
END;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'AS $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.assert_held_single_item_refund_allowed(uuid)');
  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, pg_catalog.pg_get_function_result(p.oid), l.lanname,
           p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_security_definer, v_settings, v_return_type, v_language,
           v_volatility, v_defaults
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_security_definer IS DISTINCT FROM true
       OR coalesce(v_settings, ARRAY[]::text[]) <> ARRAY['search_path=public, pg_temp']::text[]
       OR v_return_type <> 'boolean' OR v_language <> 'plpgsql' OR v_volatility <> 'v' OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing assert_held_single_item_refund_allowed(...) differs from migration definition or grants';
    END IF;
  END IF;
  EXECUTE 'REVOKE ALL ON FUNCTION public.assert_held_single_item_refund_allowed(uuid) FROM PUBLIC, anon, authenticated';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.assert_held_single_item_refund_allowed(uuid) TO service_role';
END
$held_payout_extensions_assert_single_refund_rpc$;

-- Confirm one provider refund against one complete basket line. Parent state is
-- restored while sibling lines remain actionable and becomes terminal only
-- when every order item has exactly one terminal settlement row.
DO $held_payout_extensions_finalize_basket_refund_rpc$
DECLARE
  v_function_oid oid;
  v_actual_source text;
  v_expected_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_volatility "char";
  v_defaults integer;
  v_definition constant text := $ddl$
CREATE FUNCTION public.finalize_held_basket_line_refund(
  p_refund_request_id uuid,
  p_stripe_refund_id text,
  p_transfer_reversal_id text,
  p_who text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
  v_ledger_id uuid;
  v_order_line_id uuid;
  v_order public.orders%rowtype;
  v_refund public.settlement_refunds%rowtype;
  v_item public.order_items%rowtype;
  v_ledger public.settlement_ledger%rowtype;
  v_buyer_total bigint;
  v_expected_reversal bigint;
  v_unresolved boolean := false;
  v_all_terminal boolean := false;
  v_all_refunded boolean := false;
  v_bad_line_count integer := 0;
  v_item_count integer := 0;
  v_reconciliation_required boolean := false;
  v_target_status text;
  v_target_refund_status text;
  v_now timestamptz := now();
BEGIN
  IF p_refund_request_id IS NULL OR nullif(btrim(p_stripe_refund_id), '') IS NULL
     OR p_who IS NULL OR nullif(btrim(p_who), '') IS NULL THEN
    RAISE EXCEPTION 'basket_line_refund_finalization_input_invalid' USING errcode = '22023';
  END IF;
  SELECT order_id, ledger_id INTO v_order_id, v_ledger_id
    FROM public.settlement_refunds WHERE id = p_refund_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_line_refund_request_not_found' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.type IS DISTINCT FROM 'product_basket' THEN
    RAISE EXCEPTION 'basket_order_not_found_for_refund_finalization' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_refund FROM public.settlement_refunds
   WHERE id = p_refund_request_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_refund.ledger_id IS DISTINCT FROM v_ledger_id THEN
    RAISE EXCEPTION 'basket_line_refund_request_order_mismatch' USING errcode = '22023';
  END IF;
  IF v_refund.state = 'succeeded' THEN
    RETURN CASE WHEN coalesce(v_order.refund_status, 'none') = 'reconciliation_required'
      THEN 'reconciliation_required' ELSE 'succeeded' END;
  END IF;
  IF v_refund.state NOT IN ('pending', 'reversal_succeeded')
     OR (v_refund.stripe_refund_id IS NOT NULL AND v_refund.stripe_refund_id <> p_stripe_refund_id)
     OR (v_refund.stripe_transfer_reversal_id IS NOT NULL
         AND v_refund.stripe_transfer_reversal_id IS DISTINCT FROM nullif(btrim(p_transfer_reversal_id), '')) THEN
    RAISE EXCEPTION 'basket_line_refund_not_finalizable_or_provider_id_mismatch' USING errcode = '22023';
  END IF;
  SELECT order_line_id INTO v_order_line_id FROM public.settlement_ledger
   WHERE id = v_ledger_id AND order_id = v_order_id;
  IF NOT FOUND OR v_order_line_id IS NULL THEN
    RAISE EXCEPTION 'basket_line_refund_settlement_line_missing' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_item FROM public.order_items
   WHERE id = v_order_line_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_item_missing_at_refund_finalization' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_ledger FROM public.settlement_ledger
   WHERE id = v_ledger_id AND order_id = v_order_id AND order_line_id = v_item.id FOR UPDATE;
  IF NOT FOUND OR v_ledger.seller_id IS DISTINCT FROM v_item.seller_id
     OR v_ledger.gross_amount_cents::bigint IS DISTINCT FROM v_item.subtotal_cents::bigint
     OR v_ledger.buyer_fee_cents::bigint IS DISTINCT FROM coalesce(v_item.buyer_fee_cents, 0)::bigint THEN
    RAISE EXCEPTION 'basket_line_refund_ledger_mismatch_at_finalization' USING errcode = '22023';
  END IF;

  v_buyer_total := v_ledger.gross_amount_cents::bigint + v_ledger.buyer_fee_cents::bigint;
  v_expected_reversal := v_ledger.original_amount_cents::bigint - v_ledger.seller_reversed_cents::bigint;
  IF v_ledger.state IS DISTINCT FROM 'held' OR v_ledger.payout_id IS NOT NULL
     OR v_ledger.buyer_refunded_cents <> 0 OR v_ledger.gross_refunded_cents <> 0
     OR v_refund.amount_cents::bigint <> v_buyer_total
     OR v_expected_reversal < 0 OR v_refund.seller_reversal_amount_cents::bigint <> v_expected_reversal
     OR (v_expected_reversal > 0 AND nullif(btrim(p_transfer_reversal_id), '') IS NULL) THEN
    RAISE EXCEPTION 'basket_line_refund_allocation_no_longer_matches_full_line' USING errcode = '22023';
  END IF;

  UPDATE public.settlement_ledger
     SET amount_cents = greatest(0, v_ledger.original_amount_cents - v_ledger.seller_reversed_cents - v_refund.seller_reversal_amount_cents),
         seller_reversed_cents = v_ledger.seller_reversed_cents + v_refund.seller_reversal_amount_cents,
         gross_refunded_cents = v_ledger.gross_refunded_cents + v_refund.amount_cents,
         buyer_refunded_cents = v_ledger.buyer_refunded_cents + v_refund.amount_cents,
         state = 'refunded', refund_id = p_stripe_refund_id,
         transfer_reversal_id = coalesce(nullif(btrim(p_transfer_reversal_id), ''), v_ledger.transfer_reversal_id),
         updated_at = v_now
   WHERE id = v_ledger.id AND state = 'held' AND payout_id IS NULL
     AND buyer_refunded_cents = 0 AND gross_refunded_cents = 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'basket_line_changed_before_refund_finalization' USING errcode = '40001';
  END IF;
  UPDATE public.settlement_refunds
     SET stripe_refund_id = p_stripe_refund_id,
         stripe_transfer_reversal_id = coalesce(nullif(btrim(p_transfer_reversal_id), ''), stripe_transfer_reversal_id),
         state = 'succeeded', updated_at = v_now
   WHERE id = v_refund.id;

  SELECT count(*) INTO v_item_count FROM public.order_items WHERE order_id = v_order_id;
  SELECT count(*) INTO v_bad_line_count
    FROM (
      SELECT item.id
        FROM public.order_items item
        LEFT JOIN public.settlement_ledger ledger
          ON ledger.order_id = item.order_id AND ledger.order_line_id = item.id
       WHERE item.order_id = v_order_id
       GROUP BY item.id
      HAVING count(ledger.id) <> 1 OR bool_or(ledger.state NOT IN ('released', 'refunded', 'reversed'))
    ) invalid_lines;
  v_all_terminal := v_item_count > 0 AND v_bad_line_count = 0
    AND NOT EXISTS (
      SELECT 1 FROM public.settlement_ledger ledger
       WHERE ledger.order_id = v_order_id
         AND (ledger.order_line_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM public.order_items item
            WHERE item.order_id = v_order_id AND item.id = ledger.order_line_id
         ))
    );
  v_all_refunded := v_all_terminal AND NOT EXISTS (
    SELECT 1 FROM public.settlement_ledger
     WHERE order_id = v_order_id AND state NOT IN ('refunded', 'reversed')
  );
  v_unresolved := EXISTS (
      SELECT 1 FROM public.settlement_unallocated_refunds evidence
        JOIN public.settlement_unallocated_refund_resolutions resolution
          ON resolution.refund_id = evidence.refund_id AND resolution.order_id = evidence.order_id
       WHERE evidence.order_id = v_order_id AND resolution.state <> 'completed'
     ) OR public.has_pending_held_external_refund(v_order_id) OR EXISTS (
       SELECT 1 FROM public.settlement_refunds other_refund
       WHERE other_refund.order_id = v_order_id AND other_refund.id <> v_refund.id
         AND other_refund.state IN ('pending', 'reversal_succeeded')
    ) OR EXISTS (
      SELECT 1 FROM public.disputes d
       WHERE d.order_id = v_order_id AND d.closed_at IS NULL
    );
  IF v_order.status NOT IN ('refund_pending', v_refund.order_status_before) THEN
    v_reconciliation_required := true;
  END IF;
  IF v_unresolved THEN v_reconciliation_required := true; END IF;

  IF v_all_refunded AND NOT v_reconciliation_required
     AND coalesce(v_order.trust_discount_tokens, 0) > 0
     AND coalesce(v_order.trust_discount_status, 'none') <> 'refunded' THEN
    IF public.refund_service_discount_after_payment(
      v_order.id, format('Full Stripe basket refund %s', p_stripe_refund_id)
    ) IS NOT TRUE THEN
      RAISE EXCEPTION 'basket_trust_discount_refund_not_confirmed' USING errcode = 'P0001';
    END IF;
  END IF;

  IF v_reconciliation_required THEN
    v_target_status := CASE WHEN v_order.status = 'refund_pending'
      THEN coalesce(v_refund.order_status_before, 'paid_held') ELSE v_order.status END;
    v_target_refund_status := 'reconciliation_required';
    UPDATE public.orders SET status = v_target_status, refund_status = v_target_refund_status, updated_at = v_now
     WHERE id = v_order_id;
  ELSIF v_all_terminal THEN
    v_target_status := CASE WHEN v_all_refunded THEN 'refunded' ELSE 'released' END;
    v_target_refund_status := CASE WHEN v_all_refunded THEN 'refunded' ELSE 'none' END;
    INSERT INTO public.settlement_basket_order_finalizations (order_id, finalized_at)
    VALUES (v_order_id, v_now) ON CONFLICT (order_id) DO NOTHING;
    UPDATE public.orders SET status = v_target_status,
        refund_status = v_target_refund_status,
        released_at = CASE WHEN v_target_status = 'released' THEN coalesce(released_at, v_now) ELSE released_at END,
        escrow_released_at = CASE WHEN v_target_status = 'released' THEN coalesce(escrow_released_at, v_now) ELSE escrow_released_at END,
        updated_at = v_now
     WHERE id = v_order_id;
  ELSE
    v_target_status := coalesce(v_refund.order_status_before, 'paid_held');
    v_target_refund_status := coalesce(v_refund.refund_status_before, 'none');
    UPDATE public.orders SET status = v_target_status, refund_status = v_target_refund_status, updated_at = v_now
     WHERE id = v_order_id;
  END IF;

  INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  VALUES (
    coalesce(nullif(btrim(p_who), ''), 'system'),
    CASE WHEN v_reconciliation_required THEN 'basket_line_refund_succeeded_reconciliation_required'
      ELSE 'basket_line_full_refund_succeeded' END,
    v_order_id,
    jsonb_build_object('status', v_order.status, 'refund_status', v_order.refund_status)::text,
    jsonb_build_object('status', v_target_status, 'refund_status', v_target_refund_status)::text,
    jsonb_build_object(
      'refund_request_id', v_refund.id, 'stripe_refund_id', p_stripe_refund_id,
      'transfer_reversal_id', nullif(btrim(p_transfer_reversal_id), ''),
      'ledger_id', v_ledger.id, 'order_item_id', v_item.id,
      'amount_cents', v_refund.amount_cents,
      'seller_reversal_cents', v_refund.seller_reversal_amount_cents,
      'all_lines_terminal', v_all_terminal, 'all_lines_refunded', v_all_refunded
    )
  );
  RETURN CASE WHEN v_reconciliation_required THEN 'reconciliation_required' ELSE 'succeeded' END;
END;
$function_body$;
$ddl$;
BEGIN
  v_expected_source := split_part(split_part(v_definition, 'AS $function_body$', 2), '$function_body$;', 1);
  v_function_oid := to_regprocedure('public.finalize_held_basket_line_refund(uuid, text, text, text)');
  IF v_function_oid IS NULL THEN
    EXECUTE v_definition;
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, pg_catalog.pg_get_function_result(p.oid), l.lanname,
           p.provolatile, p.pronargdefaults
      INTO v_actual_source, v_security_definer, v_settings, v_return_type, v_language,
           v_volatility, v_defaults
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF regexp_replace(btrim(v_actual_source), E'(?m)^[[:blank:]]+', '', 'g')
         IS DISTINCT FROM regexp_replace(btrim(v_expected_source), E'(?m)^[[:blank:]]+', '', 'g')
       OR v_security_definer IS DISTINCT FROM true
       OR coalesce(v_settings, ARRAY[]::text[]) <> ARRAY['search_path=public, pg_temp']::text[]
       OR v_return_type <> 'text' OR v_language <> 'plpgsql' OR v_volatility <> 'v' OR v_defaults <> 0
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'existing finalize_held_basket_line_refund(...) differs from migration definition or grants';
    END IF;
  END IF;
  EXECUTE 'REVOKE ALL ON FUNCTION public.finalize_held_basket_line_refund(uuid, text, text, text) FROM PUBLIC, anon, authenticated';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.finalize_held_basket_line_refund(uuid, text, text, text) TO service_role';
END
$held_payout_extensions_finalize_basket_refund_rpc$;

-- Keep non-terminal Dashboard/provider refunds out of the append-only successful
-- refund evidence table, while making them a durable server-side settlement
-- lock until Stripe confirms success, failure, or cancellation.
CREATE TABLE IF NOT EXISTS public.settlement_external_refund_status (
  refund_id text PRIMARY KEY,
  charge_id text NOT NULL,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_status text NOT NULL CHECK (provider_status IN ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  provider_created_at timestamptz NOT NULL,
  last_event_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS settlement_external_refund_status_active_order_idx
  ON public.settlement_external_refund_status(order_id, provider_status)
  WHERE provider_status IN ('pending', 'requires_action');
ALTER TABLE public.settlement_external_refund_status ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.settlement_external_refund_status FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.settlement_external_refund_status TO service_role;

CREATE FUNCTION public.has_pending_held_external_refund(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
  SELECT EXISTS (
    SELECT 1 FROM public.settlement_external_refund_status
     WHERE order_id = p_order_id AND provider_status IN ('pending', 'requires_action')
  );
$function_body$;
REVOKE ALL ON FUNCTION public.has_pending_held_external_refund(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.has_pending_held_external_refund(uuid) TO service_role;

CREATE FUNCTION public.guard_held_external_refund_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
  v_pending boolean;
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    v_order_id := NEW.id;
    IF NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.refund_status IS NOT DISTINCT FROM OLD.refund_status THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'settlement_ledger' THEN
    v_order_id := NEW.order_id;
    IF NEW.state IS NOT DISTINCT FROM OLD.state
       AND NEW.payout_id IS NOT DISTINCT FROM OLD.payout_id THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'settlement_refunds' THEN
    v_order_id := NEW.order_id;
  ELSIF TG_TABLE_NAME = 'settlement_unallocated_refund_resolutions' THEN
    v_order_id := NEW.order_id;
    IF NEW.state IS DISTINCT FROM 'processing' THEN
      RETURN NEW;
    END IF;
  ELSE
    RAISE EXCEPTION 'held_external_refund_guard_table_not_supported' USING errcode = '22023';
  END IF;

  -- Serialize this gate with pending-refund observation, which takes the same
  -- parent-order lock before writing its active status row.
  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
  SELECT public.has_pending_held_external_refund(v_order_id) INTO v_pending;
  IF NOT coalesce(v_pending, false) THEN RETURN NEW; END IF;

  IF TG_TABLE_NAME = 'orders' THEN
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'chargeback_open' THEN
      RETURN NEW;
    END IF;
    IF NEW.refund_status IS DISTINCT FROM OLD.refund_status
       AND NEW.refund_status = 'reconciliation_required' THEN
      RETURN NEW;
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NEW.status NOT IN ('release_pending', 'released', 'refund_pending', 'refunded')
       AND NEW.refund_status IS NOT DISTINCT FROM OLD.refund_status THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'settlement_ledger' THEN
    IF NEW.state IS DISTINCT FROM OLD.state AND NEW.state = 'chargeback' THEN
      RETURN NEW;
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state
       AND NEW.state NOT IN ('release_pending', 'released', 'refunded', 'reversed')
       AND NEW.payout_id IS NOT DISTINCT FROM OLD.payout_id THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'pending_external_held_refund_blocks_settlement_mutation'
    USING ERRCODE = 'P0001';
END;
$function_body$;
REVOKE ALL ON FUNCTION public.guard_held_external_refund_lock() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_held_external_refund_lock() TO service_role;

DROP TRIGGER IF EXISTS orders_guard_held_external_refund_lock ON public.orders;
CREATE TRIGGER orders_guard_held_external_refund_lock
  BEFORE UPDATE OF status, refund_status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.guard_held_external_refund_lock();
DROP TRIGGER IF EXISTS settlement_ledger_guard_held_external_refund_lock ON public.settlement_ledger;
CREATE TRIGGER settlement_ledger_guard_held_external_refund_lock
  BEFORE UPDATE OF state, payout_id ON public.settlement_ledger
  FOR EACH ROW EXECUTE FUNCTION public.guard_held_external_refund_lock();
DROP TRIGGER IF EXISTS settlement_refunds_guard_held_external_refund_lock ON public.settlement_refunds;
CREATE TRIGGER settlement_refunds_guard_held_external_refund_lock
  BEFORE INSERT OR UPDATE ON public.settlement_refunds
  FOR EACH ROW EXECUTE FUNCTION public.guard_held_external_refund_lock();
DROP TRIGGER IF EXISTS external_refund_resolution_guard_pending_refund ON public.settlement_unallocated_refund_resolutions;
CREATE TRIGGER external_refund_resolution_guard_pending_refund
  BEFORE UPDATE OF state ON public.settlement_unallocated_refund_resolutions
  FOR EACH ROW EXECUTE FUNCTION public.guard_held_external_refund_lock();

CREATE FUNCTION public.observe_pending_held_external_refund(
  p_refund_id text,
  p_charge_id text,
  p_order_id uuid,
  p_amount_cents integer,
  p_currency text,
  p_provider_created_at timestamptz,
  p_provider_status text,
  p_event_id text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order public.orders%rowtype;
  v_existing public.settlement_external_refund_status%rowtype;
BEGIN
  IF nullif(btrim(p_refund_id), '') IS NULL OR nullif(btrim(p_charge_id), '') IS NULL
     OR p_order_id IS NULL OR p_amount_cents IS NULL OR p_amount_cents <= 0
     OR p_provider_created_at IS NULL OR p_provider_status NOT IN ('pending', 'requires_action')
     OR p_currency IS NULL OR p_currency !~* '^[A-Z]{3}$'
     OR jsonb_typeof(coalesce(p_metadata, '{}'::jsonb)) <> 'object' THEN
    RAISE EXCEPTION 'pending_external_held_refund_input_invalid' USING errcode = '22023';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.settlement_ledger
     WHERE order_id = p_order_id AND charge_id = trim(p_charge_id)
  ) THEN
    RAISE EXCEPTION 'pending_external_refund_charge_not_attached_to_held_order' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_existing FROM public.settlement_external_refund_status
   WHERE refund_id = trim(p_refund_id) FOR UPDATE;
  IF FOUND THEN
    IF v_existing.charge_id <> trim(p_charge_id) OR v_existing.order_id <> p_order_id
       OR v_existing.amount_cents <> p_amount_cents OR v_existing.currency <> upper(p_currency) THEN
      RAISE EXCEPTION 'pending_external_refund_provider_identity_conflict' USING errcode = '23505';
    END IF;
    IF v_existing.provider_status NOT IN ('pending', 'requires_action') THEN RETURN true; END IF;
    UPDATE public.settlement_external_refund_status
       SET provider_status = p_provider_status, last_event_id = nullif(btrim(p_event_id), ''),
           metadata = coalesce(p_metadata, '{}'::jsonb), updated_at = now()
     WHERE refund_id = trim(p_refund_id);
  ELSE
    INSERT INTO public.settlement_external_refund_status (
      refund_id, charge_id, order_id, amount_cents, currency, provider_status,
      provider_created_at, last_event_id, metadata
    ) VALUES (
      trim(p_refund_id), trim(p_charge_id), p_order_id, p_amount_cents, upper(p_currency),
      p_provider_status, p_provider_created_at, nullif(btrim(p_event_id), ''), coalesce(p_metadata, '{}'::jsonb)
    );
  END IF;
  RETURN true;
END;
$function_body$;
REVOKE ALL ON FUNCTION public.observe_pending_held_external_refund(text, text, uuid, integer, text, timestamptz, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.observe_pending_held_external_refund(text, text, uuid, integer, text, timestamptz, text, text, jsonb) TO service_role;

CREATE FUNCTION public.close_pending_held_external_refund(
  p_refund_id text,
  p_provider_status text,
  p_event_id text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
BEGIN
  IF nullif(btrim(p_refund_id), '') IS NULL OR p_provider_status NOT IN ('failed', 'canceled')
     OR jsonb_typeof(coalesce(p_metadata, '{}'::jsonb)) <> 'object' THEN
    RAISE EXCEPTION 'external_refund_terminal_status_input_invalid' USING errcode = '22023';
  END IF;
  SELECT order_id INTO v_order_id FROM public.settlement_external_refund_status
   WHERE refund_id = trim(p_refund_id);
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
  UPDATE public.settlement_external_refund_status
     SET provider_status = p_provider_status, last_event_id = nullif(btrim(p_event_id), ''),
         metadata = coalesce(p_metadata, '{}'::jsonb), updated_at = now()
   WHERE refund_id = trim(p_refund_id) AND provider_status IN ('pending', 'requires_action');
  RETURN true;
END;
$function_body$;
REVOKE ALL ON FUNCTION public.close_pending_held_external_refund(text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_pending_held_external_refund(text, text, text, jsonb) TO service_role;

CREATE FUNCTION public.complete_pending_held_external_refund(
  p_refund_id text,
  p_charge_id text,
  p_order_id uuid,
  p_amount_cents integer,
  p_currency text,
  p_provider_created_at timestamptz,
  p_raw_event_id text,
  p_metadata jsonb DEFAULT '{}'::jsonb,
  p_observation_source text DEFAULT 'stripe_webhook'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order public.orders%rowtype;
  v_existing public.settlement_external_refund_status%rowtype;
  v_result jsonb;
BEGIN
  IF nullif(btrim(p_refund_id), '') IS NULL OR nullif(btrim(p_charge_id), '') IS NULL
     OR p_order_id IS NULL OR p_amount_cents IS NULL OR p_amount_cents <= 0
     OR p_provider_created_at IS NULL OR p_currency IS NULL OR p_currency !~* '^[A-Z]{3}$'
     OR p_observation_source NOT IN ('stripe_webhook', 'release_preflight')
     OR (p_observation_source = 'stripe_webhook' AND nullif(btrim(p_raw_event_id), '') IS NULL)
     OR (p_observation_source = 'release_preflight' AND p_raw_event_id IS NOT NULL)
     OR jsonb_typeof(coalesce(p_metadata, '{}'::jsonb)) <> 'object' THEN
    RAISE EXCEPTION 'succeeded_external_held_refund_input_invalid' USING errcode = '22023';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.settlement_ledger
     WHERE order_id = p_order_id AND charge_id = trim(p_charge_id)
  ) THEN
    RAISE EXCEPTION 'succeeded_external_refund_charge_not_attached_to_held_order' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_existing FROM public.settlement_external_refund_status
   WHERE refund_id = trim(p_refund_id) FOR UPDATE;
  IF FOUND THEN
    IF v_existing.charge_id <> trim(p_charge_id) OR v_existing.order_id <> p_order_id
       OR v_existing.amount_cents <> p_amount_cents OR v_existing.currency <> upper(p_currency)
       OR v_existing.provider_status IN ('failed', 'canceled') THEN
      RAISE EXCEPTION 'succeeded_external_refund_provider_identity_conflict' USING errcode = '23505';
    END IF;
    UPDATE public.settlement_external_refund_status
       SET provider_status = 'succeeded', last_event_id = nullif(btrim(p_raw_event_id), ''),
           metadata = coalesce(p_metadata, '{}'::jsonb), updated_at = now()
     WHERE refund_id = trim(p_refund_id);
  ELSE
    INSERT INTO public.settlement_external_refund_status (
      refund_id, charge_id, order_id, amount_cents, currency, provider_status,
      provider_created_at, last_event_id, metadata
    ) VALUES (
      trim(p_refund_id), trim(p_charge_id), p_order_id, p_amount_cents, upper(p_currency),
      'succeeded', p_provider_created_at, nullif(btrim(p_raw_event_id), ''), coalesce(p_metadata, '{}'::jsonb)
    );
  END IF;

  -- The active status is closed in this transaction before the existing
  -- append-only evidence RPC changes the order into reconciliation quarantine.
  v_result := public.record_unallocated_held_refund(
    trim(p_refund_id), trim(p_charge_id), p_order_id, p_amount_cents, upper(p_currency),
    p_provider_created_at, nullif(btrim(p_raw_event_id), ''),
    jsonb_build_object('provider', coalesce(p_metadata, '{}'::jsonb), 'observation_source', p_observation_source),
    p_observation_source
  );
  RETURN v_result;
END;
$function_body$;
REVOKE ALL ON FUNCTION public.complete_pending_held_external_refund(text, text, uuid, integer, text, timestamptz, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_pending_held_external_refund(text, text, uuid, integer, text, timestamptz, text, jsonb, text) TO service_role;

CREATE FUNCTION public.claim_held_single_item_refund(
  p_ledger_id uuid,
  p_amount_cents integer,
  p_actor text,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
  v_order public.orders%rowtype;
  v_ledger public.settlement_ledger%rowtype;
  v_buyer_total bigint;
  v_seller_reversal bigint;
  v_refund_id uuid;
BEGIN
  IF p_ledger_id IS NULL OR p_amount_cents IS NULL OR p_amount_cents <= 0
     OR nullif(btrim(p_actor), '') IS NULL OR nullif(btrim(p_reason), '') IS NULL OR length(p_reason) > 1000 THEN
    RAISE EXCEPTION 'single_item_refund_claim_input_invalid' USING errcode = '22023';
  END IF;
  SELECT order_id INTO v_order_id FROM public.settlement_ledger WHERE id = p_ledger_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'single_item_refund_ledger_not_found' USING errcode = 'P0001'; END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.type = 'product_basket'
     OR v_order.status NOT IN ('paid_held', 'delivered', 'disputed', 'payout_failed')
     OR coalesce(v_order.refund_status, 'none') <> 'none' THEN
    RAISE EXCEPTION 'single_item_refund_order_not_eligible' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_ledger FROM public.settlement_ledger
   WHERE id = p_ledger_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND OR v_ledger.state IS DISTINCT FROM 'held' OR v_ledger.payout_id IS NOT NULL
     OR v_ledger.order_line_id IS NOT NULL OR v_ledger.gross_amount_cents <= 0
     OR v_ledger.buyer_fee_cents < 0 OR v_ledger.buyer_refunded_cents <> 0
     OR v_ledger.gross_refunded_cents <> 0 OR v_ledger.seller_reversed_cents < 0
     OR v_ledger.seller_reversed_cents > v_ledger.original_amount_cents THEN
    RAISE EXCEPTION 'single_item_refund_ledger_not_eligible' USING errcode = '22023';
  END IF;
  v_buyer_total := v_ledger.gross_amount_cents::bigint + v_ledger.buyer_fee_cents::bigint;
  v_seller_reversal := v_ledger.original_amount_cents::bigint - v_ledger.seller_reversed_cents::bigint;
  IF v_buyer_total <= 0 OR v_buyer_total > 2147483647
     OR p_amount_cents::bigint <> v_buyer_total
     OR v_seller_reversal < 0 OR v_seller_reversal > 2147483647
     OR (v_seller_reversal > 0 AND v_ledger.transfer_id IS NULL) THEN
    RAISE EXCEPTION 'single_item_refund_must_equal_full_untouched_line' USING errcode = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.disputes d WHERE d.order_id = v_order_id AND d.closed_at IS NULL
      AND (d.status <> 'reviewing' OR d.resolved_at IS NULL OR d.resolved_in_favour_of <> 'buyer')
  ) OR public.has_pending_held_external_refund(v_order_id) OR EXISTS (
    SELECT 1 FROM public.settlement_unallocated_refunds evidence
    JOIN public.settlement_unallocated_refund_resolutions resolution
      ON resolution.refund_id = evidence.refund_id AND resolution.order_id = evidence.order_id
    WHERE evidence.order_id = v_order_id AND resolution.state <> 'completed'
  ) OR EXISTS (
    SELECT 1 FROM public.settlement_refunds
     WHERE order_id = v_order_id AND state IN ('pending', 'reversal_succeeded')
  ) THEN
    RAISE EXCEPTION 'single_item_refund_dispute_or_reconciliation_blocks_claim' USING errcode = 'P0001';
  END IF;
  INSERT INTO public.settlement_refunds (
    ledger_id, order_id, amount_cents, seller_reversal_amount_cents,
    order_status_before, refund_status_before, state, created_by, reason, provider_attempt
  ) VALUES (
    v_ledger.id, v_order_id, p_amount_cents, v_seller_reversal::integer,
    v_order.status, coalesce(v_order.refund_status, 'none'), 'pending', btrim(p_actor), btrim(p_reason), 0
  ) RETURNING id INTO v_refund_id;
  UPDATE public.orders SET status = 'refund_pending', refund_status = 'pending', updated_at = now()
   WHERE id = v_order_id;
  INSERT INTO public.settlement_audit_log(who, what, order_id, before_state, after_state, metadata)
  VALUES (
    btrim(p_actor), 'single_item_full_refund_claimed', v_order_id,
    jsonb_build_object('status', v_order.status, 'refund_status', v_order.refund_status)::text,
    jsonb_build_object('status', 'refund_pending', 'refund_status', 'pending')::text,
    jsonb_build_object('refund_request_id', v_refund_id, 'ledger_id', v_ledger.id,
      'amount_cents', p_amount_cents, 'seller_reversal_cents', v_seller_reversal, 'reason', btrim(p_reason))
  );
  RETURN jsonb_build_object(
    'refund_request_id', v_refund_id, 'seller_reversal_amount_cents', v_seller_reversal,
    'order_status_before', v_order.status, 'refund_status_before', coalesce(v_order.refund_status, 'none'),
    'provider_attempt', 0
  );
END;
$function_body$;
REVOKE ALL ON FUNCTION public.claim_held_single_item_refund(uuid, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_held_single_item_refund(uuid, integer, text, text) TO service_role;

CREATE FUNCTION public.advance_held_refund_provider_attempt(
  p_refund_request_id uuid,
  p_expected_attempt integer,
  p_expected_stripe_refund_id text,
  p_reason text
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order_id uuid;
  v_request public.settlement_refunds%rowtype;
BEGIN
  IF p_refund_request_id IS NULL OR p_expected_attempt IS NULL OR p_expected_attempt < 0
     OR nullif(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'refund_provider_attempt_advance_input_invalid' USING errcode = '22023';
  END IF;
  SELECT order_id INTO v_order_id FROM public.settlement_refunds WHERE id = p_refund_request_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'refund_provider_attempt_request_not_found' USING errcode = 'P0001'; END IF;
  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
  SELECT * INTO v_request FROM public.settlement_refunds
   WHERE id = p_refund_request_id AND order_id = v_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'refund_provider_attempt_request_not_found' USING errcode = 'P0001'; END IF;
  IF v_request.provider_attempt <> p_expected_attempt
     OR v_request.stripe_refund_id IS DISTINCT FROM nullif(btrim(p_expected_stripe_refund_id), '') THEN
    RETURN v_request.provider_attempt;
  END IF;
  IF v_request.state NOT IN ('pending', 'reversal_succeeded')
     OR v_request.provider_attempt >= 2147483647 THEN
    RAISE EXCEPTION 'refund_provider_attempt_not_retryable' USING errcode = 'P0001';
  END IF;
  UPDATE public.settlement_refunds
     SET provider_attempt = provider_attempt + 1,
         stripe_refund_id = NULL,
         reason = left(reason || ' | provider retry: ' || btrim(p_reason), 1000),
         updated_at = now()
   WHERE id = p_refund_request_id;
  RETURN p_expected_attempt + 1;
END;
$function_body$;
REVOKE ALL ON FUNCTION public.advance_held_refund_provider_attempt(uuid, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.advance_held_refund_provider_attempt(uuid, integer, text, text) TO service_role;

NOTIFY pgrst, 'reload schema';

DO $custom_order_held_payout_dry_run$
DECLARE
  v_failures text[] := ARRAY[]::text[];
  v_column_mismatches text[];
  v_item_column_type text;
  v_item_column_nullable text;
  v_evidence_urls_type text;
  v_fk_count integer;
  v_disputes_order_id_attnum smallint;
  v_disputes_item_id_attnum smallint;
  v_target_order_id_attnum smallint;
  v_target_item_id_attnum smallint;
  v_item_key_count integer;
  v_ledger_order_id_attnum smallint;
  v_ledger_order_line_id_attnum smallint;
  v_batch_column_type text;
  v_batch_column_nullable text;
  v_batch_column_default text;
  v_batch_check_definition text;
  v_batch_check_normalized text;
  v_batch_check_type "char";
  v_batch_check_validated boolean;
  v_item_index_definition text;
  v_item_index_unique boolean;
  v_item_index_valid boolean;
  v_item_index_ready boolean;
  v_constraint_definition text;
  v_constraint_validated boolean;
  v_trigger_definition text;
  v_function_oid oid;
  v_function_definition text;
  v_function_config text[];
  v_function_source text;
  v_function_security_definer boolean;
  v_function_return_type text;
  v_function_language text;
  v_external_refund_rls boolean;
  v_external_refund_column_mismatches text[];
  v_external_refund_trigger_count integer;
  v_external_refund_function_oid oid;
  v_external_refund_function_source text;
  v_external_refund_function_config text[];
  v_external_refund_function_security_definer boolean;
  v_external_refund_function_return_type text;
  v_external_refund_function_language text;
  v_external_refund_guard_oid oid;
  v_external_refund_guard_source text;
  v_external_refund_guard_config text[];
  v_external_refund_guard_security_definer boolean;
  v_external_refund_guard_return_type text;
  v_external_refund_guard_language text;
  v_basket_line_rls boolean;
  v_basket_order_rls boolean;
  v_reward_index_definition text;
  v_reward_index_unique boolean;
  v_reward_index_valid boolean;
  v_reward_index_ready boolean;
BEGIN
  SELECT array_agg(expected.column_name ORDER BY expected.column_name)
    INTO v_column_mismatches
    FROM (VALUES
      ('custom_order_accepted_at', 'timestamp with time zone', 'YES'),
      ('custom_order_terms_snapshot', 'jsonb', 'YES')
    ) AS expected(column_name, data_type, is_nullable)
    LEFT JOIN information_schema.columns actual
      ON actual.table_schema = 'public'
     AND actual.table_name = 'orders'
     AND actual.column_name = expected.column_name
   WHERE actual.column_name IS NULL
      OR actual.data_type IS DISTINCT FROM expected.data_type
      OR actual.is_nullable IS DISTINCT FROM expected.is_nullable
      OR actual.column_default IS NOT NULL;
  IF v_column_mismatches IS NOT NULL THEN
    v_failures := array_append(v_failures, 'acceptance columns missing or mismatched: ' || array_to_string(v_column_mismatches, ', '));
  END IF;

  SELECT data_type, is_nullable
    INTO v_item_column_type, v_item_column_nullable
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'disputes' AND column_name = 'order_item_id';
  IF v_item_column_type IS DISTINCT FROM 'uuid' OR v_item_column_nullable IS DISTINCT FROM 'YES' THEN
    v_failures := array_append(v_failures, 'disputes.order_item_id missing or mismatched');
  END IF;

  SELECT udt_name
    INTO v_evidence_urls_type
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'disputes' AND column_name = 'evidence_urls';
  IF v_evidence_urls_type IS DISTINCT FROM '_text' THEN
    v_failures := array_append(v_failures, 'disputes.evidence_urls is not the expected text[] type');
  END IF;

  SELECT attnum INTO v_disputes_order_id_attnum
    FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.disputes'::regclass AND attname = 'order_id' AND NOT attisdropped;
  SELECT attnum INTO v_disputes_item_id_attnum
    FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.disputes'::regclass AND attname = 'order_item_id' AND NOT attisdropped;
  SELECT attnum INTO v_target_order_id_attnum
    FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.order_items'::regclass AND attname = 'order_id' AND NOT attisdropped;
  SELECT attnum INTO v_target_item_id_attnum
    FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.order_items'::regclass AND attname = 'id' AND NOT attisdropped;

  SELECT count(*)
    INTO v_fk_count
    FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'public.disputes'::regclass
       AND c.conname = 'disputes_order_id_order_item_id_fkey'
       AND c.contype = 'f'
       AND c.confrelid = 'public.order_items'::regclass
       AND c.confdeltype = 'r'
       AND c.confupdtype = 'a'
       AND c.confmatchtype = 's'
       AND c.convalidated
       AND NOT c.condeferrable
       AND c.conkey = ARRAY[v_disputes_order_id_attnum, v_disputes_item_id_attnum]::smallint[]
     AND c.confkey = ARRAY[v_target_order_id_attnum, v_target_item_id_attnum]::smallint[];
  IF v_fk_count <> 1 THEN
    v_failures := array_append(v_failures, 'disputes order/item composite foreign key missing or mismatched');
  END IF;

  SELECT count(*)
    INTO v_item_key_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.order_items'::regclass
     AND c.conname = 'order_items_order_id_id_key'
     AND c.contype = 'u'
     AND c.convalidated
     AND NOT c.condeferrable
     AND c.conkey = ARRAY[v_target_order_id_attnum, v_target_item_id_attnum]::smallint[];
  IF v_item_key_count <> 1 THEN
    v_failures := array_append(v_failures, 'order_items order/id unique key missing or mismatched');
  END IF;

  SELECT data_type, is_nullable, column_default
    INTO v_batch_column_type, v_batch_column_nullable, v_batch_column_default
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'settlement_ledger'
     AND column_name = 'release_batch_key';
  IF v_batch_column_type IS DISTINCT FROM 'text'
     OR v_batch_column_nullable IS DISTINCT FROM 'YES'
     OR v_batch_column_default IS NOT NULL THEN
    v_failures := array_append(v_failures, 'settlement_ledger.release_batch_key missing or mismatched');
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(c.oid, true), c.contype, c.convalidated
    INTO v_batch_check_definition, v_batch_check_type, v_batch_check_validated
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_ledger'::regclass
     AND c.conname = 'settlement_ledger_release_batch_key_check';
  v_batch_check_normalized := regexp_replace(lower(coalesce(v_batch_check_definition, '')), '[[:space:]()]', '', 'g');
  IF v_batch_check_type IS DISTINCT FROM 'c'
      OR v_batch_check_normalized NOT IN (
        'checkrelease_batch_keyisnullorrelease_batch_key=btrimrelease_batch_keyandlengthrelease_batch_keybetween1and64',
        'checkrelease_batch_keyisnullorrelease_batch_key=btrimrelease_batch_keyandlengthrelease_batch_key>=1andlengthrelease_batch_key<=64'
      )
     OR NOT coalesce(v_batch_check_validated, false) THEN
    v_failures := array_append(v_failures, 'settlement_ledger.release_batch_key check missing, unvalidated, or mismatched');
  END IF;

  SELECT relrowsecurity INTO v_basket_line_rls
    FROM pg_catalog.pg_class WHERE oid = to_regclass('public.settlement_basket_line_finalizations');
  SELECT relrowsecurity INTO v_basket_order_rls
    FROM pg_catalog.pg_class WHERE oid = to_regclass('public.settlement_basket_order_finalizations');
  IF v_basket_line_rls IS DISTINCT FROM true OR v_basket_order_rls IS DISTINCT FROM true THEN
    v_failures := array_append(v_failures, 'basket payout finalization tables are missing or do not have RLS enabled');
  END IF;
  IF has_table_privilege('anon', 'public.settlement_basket_line_finalizations', 'SELECT')
     OR has_table_privilege('anon', 'public.settlement_basket_line_finalizations', 'INSERT')
     OR has_table_privilege('anon', 'public.settlement_basket_line_finalizations', 'UPDATE')
     OR has_table_privilege('anon', 'public.settlement_basket_line_finalizations', 'DELETE')
     OR has_table_privilege('authenticated', 'public.settlement_basket_line_finalizations', 'SELECT')
     OR has_table_privilege('authenticated', 'public.settlement_basket_line_finalizations', 'INSERT')
     OR has_table_privilege('authenticated', 'public.settlement_basket_line_finalizations', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.settlement_basket_line_finalizations', 'DELETE')
     OR has_table_privilege('anon', 'public.settlement_basket_order_finalizations', 'SELECT')
     OR has_table_privilege('anon', 'public.settlement_basket_order_finalizations', 'INSERT')
     OR has_table_privilege('anon', 'public.settlement_basket_order_finalizations', 'UPDATE')
     OR has_table_privilege('anon', 'public.settlement_basket_order_finalizations', 'DELETE')
     OR has_table_privilege('authenticated', 'public.settlement_basket_order_finalizations', 'SELECT')
     OR has_table_privilege('authenticated', 'public.settlement_basket_order_finalizations', 'INSERT')
     OR has_table_privilege('authenticated', 'public.settlement_basket_order_finalizations', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.settlement_basket_order_finalizations', 'DELETE')
     OR NOT has_table_privilege('service_role', 'public.settlement_basket_line_finalizations', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.settlement_basket_line_finalizations', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.settlement_basket_line_finalizations', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.settlement_basket_order_finalizations', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.settlement_basket_order_finalizations', 'SELECT') THEN
    v_failures := array_append(v_failures, 'basket payout finalization table privileges are unexpected');
  END IF;

  SELECT pg_catalog.pg_get_indexdef(i.indexrelid), i.indisunique, i.indisvalid, i.indisready
    INTO v_reward_index_definition, v_reward_index_unique, v_reward_index_valid, v_reward_index_ready
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class index_class ON index_class.oid = i.indexrelid
   WHERE i.indrelid = 'public.settlement_basket_line_finalizations'::regclass
     AND index_class.relname = 'settlement_basket_one_reward_per_seller';
  IF v_reward_index_definition IS NULL OR NOT coalesce(v_reward_index_unique, false)
     OR NOT coalesce(v_reward_index_valid, false) OR NOT coalesce(v_reward_index_ready, false)
     OR regexp_replace(lower(v_reward_index_definition), '[[:space:]()]', '', 'g')
          NOT LIKE '%onpublic.settlement_basket_line_finalizationsusingbtreeorder_id,seller_idwherereward_issued_atisnotnull%' THEN
    v_failures := array_append(v_failures, 'one-reward-per-seller unique index is missing or mismatched');
  END IF;

  SELECT attnum INTO v_ledger_order_id_attnum
    FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.settlement_ledger'::regclass AND attname = 'order_id' AND NOT attisdropped;
  SELECT attnum INTO v_ledger_order_line_id_attnum
    FROM pg_catalog.pg_attribute
   WHERE attrelid = 'public.settlement_ledger'::regclass AND attname = 'order_line_id' AND NOT attisdropped;
  SELECT count(*) INTO v_fk_count
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.settlement_ledger'::regclass
     AND c.conname = 'settlement_ledger_order_line_order_fkey'
     AND c.contype = 'f'
     AND c.confrelid = 'public.order_items'::regclass
     AND c.confdeltype = 'r' AND c.confupdtype = 'a' AND c.confmatchtype = 's'
     AND NOT c.condeferrable AND c.convalidated
     AND c.conkey = ARRAY[v_ledger_order_id_attnum, v_ledger_order_line_id_attnum]::smallint[]
     AND c.confkey = ARRAY[v_target_order_id_attnum, v_target_item_id_attnum]::smallint[];
  IF v_fk_count <> 1 THEN
    v_failures := array_append(v_failures, 'settlement_ledger order-line composite foreign key missing or mismatched');
  END IF;

  SELECT pg_catalog.pg_get_indexdef(i.indexrelid), i.indisunique, i.indisvalid, i.indisready
    INTO v_item_index_definition, v_item_index_unique, v_item_index_valid, v_item_index_ready
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class index_class ON index_class.oid = i.indexrelid
   WHERE i.indrelid = 'public.disputes'::regclass
     AND index_class.relname = 'disputes_one_open_per_basket_item';
  IF v_item_index_definition IS NULL OR NOT coalesce(v_item_index_unique, false)
     OR NOT coalesce(v_item_index_valid, false) OR NOT coalesce(v_item_index_ready, false)
     OR regexp_replace(lower(v_item_index_definition), '[[:space:]()]', '', 'g') NOT LIKE '%onpublic.disputesusingbtreeorder_item_idwhereorder_item_idisnotnullandclosed_atisnull%' THEN
    v_failures := array_append(v_failures, 'open basket-item dispute unique index missing or mismatched');
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(c.oid, true), c.convalidated
    INTO v_constraint_definition, v_constraint_validated
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.orders'::regclass
     AND c.conname = 'orders_custom_order_acceptance_pair_check'
     AND c.contype = 'c';
  IF regexp_replace(lower(coalesce(v_constraint_definition, '')), '[[:space:]()]', '', 'g') <>
       'checkcustom_order_accepted_atisnull=custom_order_terms_snapshotisnull'
     OR NOT coalesce(v_constraint_validated, false) THEN
    v_failures := array_append(v_failures, 'acceptance pair check is missing, unvalidated, or unexpected');
  END IF;

  SELECT pg_catalog.pg_get_triggerdef(t.oid, true)
    INTO v_trigger_definition
    FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'public.orders'::regclass
     AND t.tgname = 'orders_custom_order_terms_immutable'
     AND NOT t.tgisinternal
     AND t.tgenabled <> 'D';
  IF lower(coalesce(v_trigger_definition, '')) NOT LIKE '%before update of %'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%custom_order_accepted_at%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%custom_order_terms_snapshot%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%buyer_id%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%seller_id%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%title%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%notes%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%amount%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%currency%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%type%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%payment_gateway%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%payment_amount_cents%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%fulfilment_type%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%review_extended%'
      OR lower(coalesce(v_trigger_definition, '')) NOT LIKE '%reject_custom_order_terms_snapshot_mutation%' THEN
    v_failures := array_append(v_failures, 'custom-order terms immutability trigger is missing, disabled, or unexpected');
  END IF;

  v_function_oid := to_regprocedure('public.reject_custom_order_terms_snapshot_mutation()');
  IF v_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'custom-order acceptance trigger function is missing');
  ELSE
    SELECT pg_catalog.pg_get_functiondef(p.oid), p.proconfig
      INTO v_function_definition, v_function_config
      FROM pg_catalog.pg_proc p WHERE p.oid = v_function_oid;
    IF position('custom_order_acceptance_snapshot_does_not_match_proposal' IN v_function_definition) = 0
       OR position('custom_order_accepted_terms_are_immutable' IN v_function_definition) = 0
       OR NOT coalesce(v_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'custom-order acceptance trigger function definition or grants are unexpected');
    END IF;
  END IF;

  v_function_oid := to_regprocedure('public.raise_held_basket_item_dispute(uuid, uuid, text)');
  IF v_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'basket-item dispute RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, p.prorettype::regtype::text, l.lanname
      INTO v_function_source, v_function_config, v_function_security_definer, v_function_return_type, v_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF position('basket_item_not_disputable' IN v_function_source) = 0
       OR position('buyer_id' IN v_function_source) = 0
       OR v_function_return_type <> 'uuid' OR v_function_language <> 'plpgsql'
       OR NOT coalesce(v_function_security_definer, false)
       OR NOT coalesce(v_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'basket-item dispute RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_function_oid := to_regprocedure('public.claim_held_order_line_release(uuid, uuid, text, text, text, text)');
  IF v_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'basket-item release-claim RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, p.prorettype::regtype::text, l.lanname
      INTO v_function_source, v_function_config, v_function_security_definer, v_function_return_type, v_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF position('unresolved_basket_item_dispute_blocks_release' IN v_function_source) = 0
       OR position('p_order_item_id' IN v_function_source) = 0
       OR v_function_return_type <> 'boolean' OR v_function_language <> 'plpgsql'
       OR NOT coalesce(v_function_security_definer, false)
       OR NOT coalesce(v_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'basket-item release-claim RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_function_oid := to_regprocedure('public.finalize_held_basket_line_payout(uuid, uuid, text, text, text)');
  IF v_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'basket line payout finalization RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, p.prorettype::regtype::text, l.lanname
      INTO v_function_source, v_function_config, v_function_security_definer, v_function_return_type, v_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF position('settlement_basket_line_finalizations' IN v_function_source) = 0
       OR position('settlement_basket_order_finalizations' IN v_function_source) = 0
       OR position('issue_trust' IN v_function_source) = 0
       OR position('complete_order' IN v_function_source) = 0
       OR position('basket_order_all_lines_finalized' IN v_function_source) = 0
       OR v_function_return_type <> 'boolean' OR v_function_language <> 'plpgsql'
       OR NOT coalesce(v_function_security_definer, false)
       OR NOT coalesce(v_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'basket line payout finalization RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_function_oid := to_regprocedure('public.claim_held_basket_line_refund(uuid, integer, text, text)');
  IF v_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'basket line refund claim RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_function_source, v_function_config, v_function_security_definer, v_function_return_type, v_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF position('basket_refund_must_equal_full_line_total_including_buyer_fee' IN v_function_source) = 0
       OR position('claim_held_basket_line_refund' IN v_function_source) > 0
       OR v_function_return_type <> 'jsonb' OR v_function_language <> 'plpgsql'
       OR NOT coalesce(v_function_security_definer, false)
       OR NOT coalesce(v_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'basket line refund claim RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_function_oid := to_regprocedure('public.assert_held_basket_line_refund_allowed(uuid)');
  IF v_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'basket line refund provider gate RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_function_source, v_function_config, v_function_security_definer, v_function_return_type, v_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF position('basket_refund_reconciliation_or_dispute_blocks_provider_refund' IN v_function_source) = 0
       OR v_function_return_type <> 'boolean' OR v_function_language <> 'plpgsql'
       OR NOT coalesce(v_function_security_definer, false)
       OR NOT coalesce(v_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'basket line refund provider gate RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_function_oid := to_regprocedure('public.assert_held_single_item_refund_allowed(uuid)');
  IF v_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'single-item refund provider gate RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_function_source, v_function_config, v_function_security_definer, v_function_return_type, v_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF position('single_item_refund_reconciliation_or_dispute_blocks_provider_refund' IN v_function_source) = 0
       OR position('other_refund.id <> p_refund_request_id' IN v_function_source) = 0
       OR v_function_return_type <> 'boolean' OR v_function_language <> 'plpgsql'
       OR NOT coalesce(v_function_security_definer, false)
       OR NOT coalesce(v_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'single-item refund provider gate RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_function_oid := to_regprocedure('public.finalize_held_basket_line_refund(uuid, text, text, text)');
  IF v_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'basket line refund finalization RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_function_source, v_function_config, v_function_security_definer, v_function_return_type, v_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_function_oid;
    IF position('basket_line_full_refund_succeeded' IN v_function_source) = 0
       OR position('settlement_basket_order_finalizations' IN v_function_source) = 0
       OR position('v_all_terminal' IN v_function_source) = 0
       OR v_function_return_type <> 'text' OR v_function_language <> 'plpgsql'
       OR NOT coalesce(v_function_security_definer, false)
       OR NOT coalesce(v_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'basket line refund finalization RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  SELECT relrowsecurity INTO v_external_refund_rls
    FROM pg_catalog.pg_class WHERE oid = to_regclass('public.settlement_external_refund_status');
  SELECT array_agg(expected.column_name ORDER BY expected.column_name)
    INTO v_external_refund_column_mismatches
    FROM (VALUES
      ('refund_id', 'text', 'NO'),
      ('charge_id', 'text', 'NO'),
      ('order_id', 'uuid', 'NO'),
      ('amount_cents', 'integer', 'NO'),
      ('currency', 'text', 'NO'),
      ('provider_status', 'text', 'NO'),
      ('provider_created_at', 'timestamp with time zone', 'NO'),
      ('last_event_id', 'text', 'YES'),
      ('metadata', 'jsonb', 'NO'),
      ('created_at', 'timestamp with time zone', 'NO'),
      ('updated_at', 'timestamp with time zone', 'NO')
    ) AS expected(column_name, data_type, is_nullable)
    LEFT JOIN information_schema.columns actual
      ON actual.table_schema = 'public'
     AND actual.table_name = 'settlement_external_refund_status'
     AND actual.column_name = expected.column_name
   WHERE actual.column_name IS NULL
      OR actual.data_type IS DISTINCT FROM expected.data_type
      OR actual.is_nullable IS DISTINCT FROM expected.is_nullable;
  IF v_external_refund_rls IS DISTINCT FROM true OR v_external_refund_column_mismatches IS NOT NULL THEN
    v_failures := array_append(v_failures, 'external-refund lock table is missing, has RLS disabled, or has mismatched columns');
  END IF;
  IF has_table_privilege('anon', 'public.settlement_external_refund_status', 'SELECT')
     OR has_table_privilege('anon', 'public.settlement_external_refund_status', 'INSERT')
     OR has_table_privilege('anon', 'public.settlement_external_refund_status', 'UPDATE')
     OR has_table_privilege('anon', 'public.settlement_external_refund_status', 'DELETE')
     OR has_table_privilege('authenticated', 'public.settlement_external_refund_status', 'SELECT')
     OR has_table_privilege('authenticated', 'public.settlement_external_refund_status', 'INSERT')
     OR has_table_privilege('authenticated', 'public.settlement_external_refund_status', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.settlement_external_refund_status', 'DELETE')
     OR NOT has_table_privilege('service_role', 'public.settlement_external_refund_status', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.settlement_external_refund_status', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.settlement_external_refund_status', 'UPDATE') THEN
    v_failures := array_append(v_failures, 'external-refund lock table privileges are unexpected');
  END IF;

  SELECT count(*) INTO v_external_refund_trigger_count
    FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid IN (
       'public.orders'::regclass,
       'public.settlement_ledger'::regclass,
       'public.settlement_refunds'::regclass,
       'public.settlement_unallocated_refund_resolutions'::regclass
     )
     AND t.tgname IN (
       'orders_guard_held_external_refund_lock',
       'settlement_ledger_guard_held_external_refund_lock',
       'settlement_refunds_guard_held_external_refund_lock',
       'external_refund_resolution_guard_pending_refund'
     )
     AND NOT t.tgisinternal
     AND t.tgenabled <> 'D';
  IF v_external_refund_trigger_count <> 4 THEN
    v_failures := array_append(v_failures, 'pending external-refund settlement guard triggers are missing or disabled');
  END IF;

  v_external_refund_guard_oid := to_regprocedure('public.guard_held_external_refund_lock()');
  IF v_external_refund_guard_oid IS NULL THEN
    v_failures := array_append(v_failures, 'pending external-refund mutation guard function is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_external_refund_guard_source, v_external_refund_guard_config,
           v_external_refund_guard_security_definer, v_external_refund_guard_return_type,
           v_external_refund_guard_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_external_refund_guard_oid;
    IF position('pending_external_held_refund_blocks_settlement_mutation' IN v_external_refund_guard_source) = 0
       OR position('has_pending_held_external_refund' IN v_external_refund_guard_source) = 0
       OR position('public.orders WHERE id = v_order_id FOR UPDATE' IN v_external_refund_guard_source) = 0
       OR v_external_refund_guard_return_type <> 'trigger'
       OR v_external_refund_guard_language <> 'plpgsql'
       OR NOT coalesce(v_external_refund_guard_security_definer, false)
       OR NOT coalesce(v_external_refund_guard_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_external_refund_guard_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_external_refund_guard_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_external_refund_guard_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'pending external-refund guard definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_external_refund_function_oid := to_regprocedure('public.has_pending_held_external_refund(uuid)');
  IF v_external_refund_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'pending external-refund helper is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_external_refund_function_source, v_external_refund_function_config,
           v_external_refund_function_security_definer, v_external_refund_function_return_type,
           v_external_refund_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_external_refund_function_oid;
    IF position('provider_status IN (' IN v_external_refund_function_source) = 0
       OR position('pending' IN v_external_refund_function_source) = 0
       OR position('requires_action' IN v_external_refund_function_source) = 0
       OR v_external_refund_function_return_type <> 'boolean'
       OR v_external_refund_function_language <> 'sql'
       OR NOT coalesce(v_external_refund_function_security_definer, false)
       OR NOT coalesce(v_external_refund_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_external_refund_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_external_refund_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_external_refund_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'pending external-refund helper definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_external_refund_function_oid := to_regprocedure('public.observe_pending_held_external_refund(text, text, uuid, integer, text, timestamptz, text, text, jsonb)');
  IF v_external_refund_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'pending external-refund observation RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_external_refund_function_source, v_external_refund_function_config,
           v_external_refund_function_security_definer, v_external_refund_function_return_type,
           v_external_refund_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_external_refund_function_oid;
    IF position('public.orders WHERE id = p_order_id FOR UPDATE' IN v_external_refund_function_source) = 0
       OR position('pending_external_refund_charge_not_attached_to_held_order' IN v_external_refund_function_source) = 0
       OR v_external_refund_function_return_type <> 'boolean'
       OR v_external_refund_function_language <> 'plpgsql'
       OR NOT coalesce(v_external_refund_function_security_definer, false)
       OR NOT coalesce(v_external_refund_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_external_refund_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_external_refund_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_external_refund_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'pending external-refund observation RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_external_refund_function_oid := to_regprocedure('public.close_pending_held_external_refund(text, text, text, jsonb)');
  IF v_external_refund_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'pending external-refund closure RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_external_refund_function_source, v_external_refund_function_config,
           v_external_refund_function_security_definer, v_external_refund_function_return_type,
           v_external_refund_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_external_refund_function_oid;
    IF position('provider_status NOT IN (' IN v_external_refund_function_source) = 0
       OR position('provider_status IN (' IN v_external_refund_function_source) = 0
       OR position('orders WHERE id = v_order_id FOR UPDATE' IN v_external_refund_function_source) = 0
       OR v_external_refund_function_return_type <> 'boolean'
       OR v_external_refund_function_language <> 'plpgsql'
       OR NOT coalesce(v_external_refund_function_security_definer, false)
       OR NOT coalesce(v_external_refund_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_external_refund_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_external_refund_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_external_refund_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'pending external-refund closure RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  v_external_refund_function_oid := to_regprocedure('public.complete_pending_held_external_refund(text, text, uuid, integer, text, timestamptz, text, jsonb, text)');
  IF v_external_refund_function_oid IS NULL THEN
    v_failures := array_append(v_failures, 'pending external-refund completion RPC is missing');
  ELSE
    SELECT p.prosrc, p.proconfig, p.prosecdef, pg_catalog.pg_get_function_result(p.oid), l.lanname
      INTO v_external_refund_function_source, v_external_refund_function_config,
           v_external_refund_function_security_definer, v_external_refund_function_return_type,
           v_external_refund_function_language
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = v_external_refund_function_oid;
    IF position('record_unallocated_held_refund' IN v_external_refund_function_source) = 0
       OR position('provider_status IN (' IN v_external_refund_function_source) = 0
       OR position('orders WHERE id = p_order_id FOR UPDATE' IN v_external_refund_function_source) = 0
       OR v_external_refund_function_return_type <> 'jsonb'
       OR v_external_refund_function_language <> 'plpgsql'
       OR NOT coalesce(v_external_refund_function_security_definer, false)
       OR NOT coalesce(v_external_refund_function_config @> ARRAY['search_path=public, pg_temp'], false)
       OR NOT has_function_privilege('service_role', v_external_refund_function_oid, 'EXECUTE')
       OR has_function_privilege('anon', v_external_refund_function_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_external_refund_function_oid, 'EXECUTE') THEN
      v_failures := array_append(v_failures, 'pending external-refund completion RPC definition, search_path, or grants are unexpected');
    END IF;
  END IF;

  IF cardinality(v_failures) > 0 THEN
    RAISE EXCEPTION 'DRY RUN FAILED: %', array_to_string(v_failures, '; ');
  ELSE
    RAISE EXCEPTION 'DRY RUN OK: validated custom-order acceptance, item-scoped settlement keys, release-batch identity, basket-line finalization and seller-reward idempotency, single-item and basket refund provider gates, pending external-refund settlement locks, typed basket-item dispute schema/index, and restricted service-role RPCs';
  END IF;
END
$custom_order_held_payout_dry_run$;
