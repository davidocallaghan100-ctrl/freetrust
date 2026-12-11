-- Preserve accepted custom-order v1 terms while allowing new fixed 5%/5%
-- fee snapshots to pass the immutable-terms guard.

DO $custom_order_fee_trigger_preflight$
DECLARE
  v_function_oid oid;
  v_function_source text;
  v_security_definer boolean;
  v_settings text[];
  v_return_type text;
  v_language text;
  v_trigger_definition text;
BEGIN
  v_function_oid := to_regprocedure('public.reject_custom_order_terms_snapshot_mutation()');
  IF v_function_oid IS NULL THEN
    RAISE EXCEPTION 'custom-order acceptance trigger function is missing';
  END IF;

  SELECT p.prosrc, p.prosecdef, p.proconfig,
         pg_catalog.pg_get_function_result(p.oid), l.lanname
    INTO v_function_source, v_security_definer, v_settings, v_return_type, v_language
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
   WHERE p.oid = v_function_oid;

  IF v_security_definer
     OR v_return_type <> 'trigger'
     OR v_language <> 'plpgsql'
     OR NOT coalesce(v_settings @> ARRAY['search_path=public, pg_temp'], false)
     OR v_function_source NOT LIKE '%custom_order_acceptance_snapshot_does_not_match_proposal%'
     OR v_function_source NOT LIKE '%fee_rate_bps%'
     OR v_function_source NOT LIKE '%800%' THEN
    RAISE EXCEPTION 'custom-order acceptance trigger function is not the expected v1-compatible implementation';
  END IF;

  SELECT pg_catalog.pg_get_triggerdef(t.oid, true)
    INTO v_trigger_definition
    FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'public.orders'::regclass
     AND t.tgname = 'orders_custom_order_terms_immutable'
     AND NOT t.tgisinternal
     AND t.tgfoid = v_function_oid;

  IF v_trigger_definition IS NULL
     OR lower(v_trigger_definition) NOT LIKE '%before update of %'
     OR lower(v_trigger_definition) NOT LIKE '%custom_order_accepted_at%'
     OR lower(v_trigger_definition) NOT LIKE '%custom_order_terms_snapshot%'
     OR lower(v_trigger_definition) NOT LIKE '%payment_amount_cents%'
     OR lower(v_trigger_definition) NOT LIKE '%reject_custom_order_terms_snapshot_mutation%' THEN
    RAISE EXCEPTION 'custom-order immutable-terms trigger is missing or differs from the expected trigger';
  END IF;
END
$custom_order_fee_trigger_preflight$;

CREATE OR REPLACE FUNCTION public.reject_custom_order_terms_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_snapshot jsonb;
  v_amount_cents bigint;
  v_buyer_fee_cents bigint;
  v_seller_fee_cents bigint;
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
       OR NEW.review_extended IS DISTINCT FROM OLD.review_extended
       OR NEW.item_subtotal_cents IS DISTINCT FROM OLD.item_subtotal_cents
       OR NEW.buyer_fee_cents IS DISTINCT FROM OLD.buyer_fee_cents
       OR NEW.seller_fee_cents IS DISTINCT FROM OLD.seller_fee_cents
       OR NEW.seller_payout_cents IS DISTINCT FROM OLD.seller_payout_cents
       OR NEW.buyer_fee_rate_bps IS DISTINCT FROM OLD.buyer_fee_rate_bps
       OR NEW.seller_fee_rate_bps IS DISTINCT FROM OLD.seller_fee_rate_bps
       OR NEW.fee_policy_version IS DISTINCT FROM OLD.fee_policy_version THEN
      RAISE EXCEPTION 'custom_order_accepted_terms_are_immutable' USING errcode = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.custom_order_accepted_at IS NULL AND NEW.custom_order_terms_snapshot IS NULL THEN
    RETURN NEW;
  END IF;

  v_snapshot := NEW.custom_order_terms_snapshot;
  v_amount_cents := round(NEW.amount::numeric * 100)::bigint;
  IF NEW.type IS DISTINCT FROM 'custom'
     OR NEW.currency IS DISTINCT FROM 'EUR'
     OR NEW.seller_id IS NULL
     OR NEW.buyer_id IS NULL
     OR NEW.seller_id = NEW.buyer_id
     OR NEW.payment_gateway IS DISTINCT FROM 'stripe'
     OR NEW.fulfilment_type IS DISTINCT FROM 'service'
     OR NEW.review_extended IS DISTINCT FROM false
     OR NEW.amount IS NULL
     OR NEW.amount::numeric * 100 <> v_amount_cents::numeric
     OR v_snapshot IS NULL
     OR v_snapshot->>'order_id' IS DISTINCT FROM NEW.id::text
     OR v_snapshot->>'buyer_id' IS DISTINCT FROM NEW.buyer_id::text
     OR v_snapshot->>'seller_id' IS DISTINCT FROM NEW.seller_id::text
     OR v_snapshot->>'title' IS DISTINCT FROM NEW.title
     OR v_snapshot->>'description' IS DISTINCT FROM coalesce(NEW.notes, '')
     OR v_snapshot->>'amount_cents' IS DISTINCT FROM v_amount_cents::text
     OR v_snapshot->>'currency' IS DISTINCT FROM 'EUR'
     OR v_snapshot->>'fulfilment_type' IS DISTINCT FROM 'service'
     OR nullif(v_snapshot->>'accepted_at', '')::timestamptz IS DISTINCT FROM NEW.custom_order_accepted_at THEN
    RAISE EXCEPTION 'custom_order_acceptance_snapshot_does_not_match_proposal' USING errcode = '22023';
  END IF;

  IF v_snapshot->>'version' = '1' THEN
    IF NEW.payment_amount_cents IS DISTINCT FROM v_amount_cents
       OR NEW.item_subtotal_cents IS NOT NULL
       OR NEW.buyer_fee_cents IS NOT NULL
       OR NEW.seller_fee_cents IS NOT NULL
       OR NEW.seller_payout_cents IS NOT NULL
       OR NEW.buyer_fee_rate_bps IS NOT NULL
       OR NEW.seller_fee_rate_bps IS NOT NULL
       OR NEW.fee_policy_version IS NOT NULL
       OR v_snapshot->>'fee_rate_bps' IS DISTINCT FROM '800' THEN
      RAISE EXCEPTION 'custom_order_acceptance_snapshot_does_not_match_proposal' USING errcode = '22023';
    END IF;
    RETURN NEW;
  END IF;

  IF v_snapshot->>'version' = '2' THEN
    v_buyer_fee_cents := round(v_amount_cents::numeric * 500 / 10000)::bigint;
    v_seller_fee_cents := round(v_amount_cents::numeric * 500 / 10000)::bigint;

    IF NEW.item_subtotal_cents IS DISTINCT FROM v_amount_cents
       OR NEW.buyer_fee_cents IS DISTINCT FROM v_buyer_fee_cents
       OR NEW.seller_fee_cents IS DISTINCT FROM v_seller_fee_cents
       OR NEW.seller_payout_cents IS DISTINCT FROM (v_amount_cents - v_seller_fee_cents)
       OR NEW.buyer_fee_rate_bps IS DISTINCT FROM 500
       OR NEW.seller_fee_rate_bps IS DISTINCT FROM 500
       OR NEW.fee_policy_version IS DISTINCT FROM 'marketplace-fixed-5x5-v1'
       OR NEW.payment_amount_cents IS DISTINCT FROM (v_amount_cents + v_buyer_fee_cents)
       OR v_snapshot->>'item_subtotal_cents' IS DISTINCT FROM v_amount_cents::text
       OR v_snapshot->>'buyer_fee_cents' IS DISTINCT FROM v_buyer_fee_cents::text
       OR v_snapshot->>'seller_fee_cents' IS DISTINCT FROM v_seller_fee_cents::text
       OR v_snapshot->>'seller_payout_cents' IS DISTINCT FROM (v_amount_cents - v_seller_fee_cents)::text
       OR v_snapshot->>'buyer_fee_rate_bps' IS DISTINCT FROM '500'
       OR v_snapshot->>'seller_fee_rate_bps' IS DISTINCT FROM '500'
       OR v_snapshot->>'buyer_total_cents' IS DISTINCT FROM (v_amount_cents + v_buyer_fee_cents)::text
       OR v_snapshot->>'fee_policy_version' IS DISTINCT FROM 'marketplace-fixed-5x5-v1' THEN
      RAISE EXCEPTION 'custom_order_acceptance_snapshot_does_not_match_proposal' USING errcode = '22023';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'custom_order_acceptance_snapshot_does_not_match_proposal' USING errcode = '22023';
END;
$function_body$;

REVOKE ALL ON FUNCTION public.reject_custom_order_terms_snapshot_mutation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reject_custom_order_terms_snapshot_mutation() TO service_role;

DROP TRIGGER orders_custom_order_terms_immutable ON public.orders;
CREATE TRIGGER orders_custom_order_terms_immutable
  BEFORE UPDATE OF custom_order_accepted_at, custom_order_terms_snapshot,
    buyer_id, seller_id, title, notes, amount, currency, type, payment_gateway,
    payment_amount_cents, fulfilment_type, review_extended,
    item_subtotal_cents, buyer_fee_cents, seller_fee_cents, seller_payout_cents,
    buyer_fee_rate_bps, seller_fee_rate_bps, fee_policy_version
  ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.reject_custom_order_terms_snapshot_mutation();

COMMENT ON FUNCTION public.reject_custom_order_terms_snapshot_mutation() IS
  'Validates immutable accepted v1 (8% seller-only) and v2 (5% buyer + 5% seller) custom-order terms.';
