import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const migrationPath = 'supabase/migrations/20261204190000_held_payout_extensions.sql'
const outputPath = resolve(projectRoot, 'docs/held-payout-extensions-dry-run.sql')

const sentinel = String.raw`DO $custom_order_held_payout_dry_run$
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
$custom_order_held_payout_dry_run$;`

const migration = await readFile(resolve(projectRoot, migrationPath), 'utf8')
const output = [
  '-- Rollback-only user-run dry run for the new held-payout extensions migration only.',
  '-- Run in one Supabase SQL Editor request/session; never execute as an applied migration.',
  'BEGIN;',
  "SET LOCAL lock_timeout = '3s';",
  "SET LOCAL statement_timeout = '60s';",
  `-- Source: ${migrationPath}\n${migration.trimEnd()}`,
  sentinel,
].join('\n\n').trimEnd() + '\n'

await writeFile(outputPath, output, 'utf8')
process.stdout.write(`Generated ${outputPath}\n`)
