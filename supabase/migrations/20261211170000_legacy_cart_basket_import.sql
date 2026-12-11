-- Idempotency records and a service-role-only transaction for converting the
-- old browser-local product cart into the canonical persistent product basket.
CREATE TABLE IF NOT EXISTS public.basket_legacy_cart_imports (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  import_id uuid NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  imported_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (user_id, import_id)
);

ALTER TABLE public.basket_legacy_cart_imports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.basket_legacy_cart_imports FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.basket_legacy_cart_imports TO service_role;

CREATE OR REPLACE FUNCTION public.import_legacy_product_basket(
  p_user_id uuid,
  p_import_id uuid,
  p_payload_hash text,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_inserted integer;
  v_existing_hash text;
BEGIN
  IF p_user_id IS NULL OR p_import_id IS NULL THEN
    RAISE EXCEPTION 'Missing authenticated user or import id' USING errcode = '22023';
  END IF;
  IF p_payload_hash IS NULL OR p_payload_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid import payload hash' USING errcode = '22023';
  END IF;
  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array'
     OR pg_catalog.jsonb_array_length(p_items) < 1 OR pg_catalog.jsonb_array_length(p_items) > 100 THEN
    RAISE EXCEPTION 'Invalid legacy cart item list' USING errcode = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(p_items) AS item(value)
     WHERE pg_catalog.jsonb_typeof(item.value) <> 'object'
        OR coalesce(item.value->>'listing_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        OR coalesce(item.value->>'quantity', '') !~ '^[0-9]{1,2}$'
        OR (item.value->>'quantity')::integer NOT BETWEEN 1 AND 99
  ) THEN
    RAISE EXCEPTION 'Invalid legacy cart item' USING errcode = '22023';
  END IF;

  INSERT INTO public.basket_legacy_cart_imports (user_id, import_id, payload_hash)
  VALUES (p_user_id, p_import_id, p_payload_hash)
  ON CONFLICT (user_id, import_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted = 0 THEN
    SELECT payload_hash INTO v_existing_hash
      FROM public.basket_legacy_cart_imports
     WHERE user_id = p_user_id AND import_id = p_import_id;
    IF v_existing_hash IS DISTINCT FROM p_payload_hash THEN
      RAISE EXCEPTION 'Legacy cart import id reused with different contents' USING errcode = '22023';
    END IF;
    RETURN pg_catalog.jsonb_build_object('imported', false, 'already_imported', true);
  END IF;

  INSERT INTO public.basket_items (user_id, product_type, listing_id, quantity)
  SELECT p_user_id, 'community', line.listing_id, line.quantity
    FROM (
      SELECT (item.value->>'listing_id')::uuid AS listing_id,
             LEAST(99, SUM((item.value->>'quantity')::integer))::integer AS quantity
        FROM pg_catalog.jsonb_array_elements(p_items) AS item(value)
       GROUP BY (item.value->>'listing_id')::uuid
    ) AS line
  ON CONFLICT (user_id, listing_id)
    WHERE product_type = 'community' AND listing_id IS NOT NULL
  DO UPDATE SET
    quantity = LEAST(99, public.basket_items.quantity + EXCLUDED.quantity),
    updated_at = pg_catalog.now();

  RETURN pg_catalog.jsonb_build_object('imported', true, 'already_imported', false);
END;
$function_body$;

REVOKE ALL ON FUNCTION public.import_legacy_product_basket(uuid, uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_legacy_product_basket(uuid, uuid, text, jsonb) TO service_role;

COMMENT ON FUNCTION public.import_legacy_product_basket(uuid, uuid, text, jsonb) IS
  'Idempotently merges verified legacy product listing IDs and quantities into a member basket; ignores all client price/title data.';
