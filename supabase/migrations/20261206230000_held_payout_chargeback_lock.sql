-- Forward-only correction for held-payout chargeback locking and release gates.
-- Additive only: no drops, deletes, or data rewrites. Every operation is safe
-- to retry after a rolled-back or partially deployed application attempt.

ALTER TABLE public.settlement_ledger
  ADD COLUMN IF NOT EXISTS chargeback_reversal_status text,
  ADD COLUMN IF NOT EXISTS chargeback_reversal_attempt_count integer,
  ADD COLUMN IF NOT EXISTS chargeback_reversal_last_error text;

DO $held_chargeback_columns_guard$
DECLARE
  v_mismatches text[];
BEGIN
  SELECT array_agg(format('%I.%I', expected.table_name, expected.column_name)
                   ORDER BY expected.table_name, expected.column_name)
    INTO v_mismatches
    FROM (VALUES
      ('settlement_ledger', 'chargeback_reversal_status', 'text', 'YES'),
      ('settlement_ledger', 'chargeback_reversal_attempt_count', 'integer', 'YES'),
      ('settlement_ledger', 'chargeback_reversal_last_error', 'text', 'YES')
    ) AS expected(table_name, column_name, data_type, is_nullable)
    LEFT JOIN information_schema.columns actual
      ON actual.table_schema = 'public'
     AND actual.table_name = expected.table_name
     AND actual.column_name = expected.column_name
    WHERE actual.column_name IS NULL
       OR actual.data_type IS DISTINCT FROM expected.data_type
       OR actual.is_nullable IS DISTINCT FROM expected.is_nullable;
  IF v_mismatches IS NOT NULL THEN
    RAISE EXCEPTION 'held chargeback columns have unexpected definitions: %', array_to_string(v_mismatches, ', ');
  END IF;
END
$held_chargeback_columns_guard$;

CREATE TABLE IF NOT EXISTS public.settlement_dispute_reversal_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id text NOT NULL,
  charge_id text NOT NULL,
  ledger_id uuid NOT NULL REFERENCES public.settlement_ledger(id) ON DELETE RESTRICT,
  transfer_id text NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no > 0),
  idempotency_key text NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('processing', 'uncertain', 'failed', 'succeeded')),
  reversal_id text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dispute_id, ledger_id, attempt_no)
);
ALTER TABLE public.settlement_dispute_reversal_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.settlement_dispute_reversal_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.settlement_dispute_reversal_attempts TO service_role;
CREATE INDEX IF NOT EXISTS settlement_dispute_reversal_attempts_retry_idx
  ON public.settlement_dispute_reversal_attempts(state, updated_at);

DO $held_chargeback_attempt_table_guard$
DECLARE
  v_missing text[];
BEGIN
  SELECT array_agg(expected.column_name ORDER BY expected.column_name)
    INTO v_missing
    FROM (VALUES
      ('id'), ('dispute_id'), ('charge_id'), ('ledger_id'), ('transfer_id'),
      ('attempt_no'), ('idempotency_key'), ('state'), ('reversal_id'), ('error'),
      ('created_at'), ('updated_at')
    ) AS expected(column_name)
    LEFT JOIN information_schema.columns actual
      ON actual.table_schema = 'public'
     AND actual.table_name = 'settlement_dispute_reversal_attempts'
     AND actual.column_name = expected.column_name
   WHERE actual.column_name IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'settlement_dispute_reversal_attempts is missing columns: %', array_to_string(v_missing, ', ');
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.settlement_dispute_reversal_attempts'::regclass) THEN
    RAISE EXCEPTION 'settlement_dispute_reversal_attempts must have RLS enabled';
  END IF;
END
$held_chargeback_attempt_table_guard$;

CREATE OR REPLACE FUNCTION public.held_chargeback_restore_authorized(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
  SELECT EXISTS (
    SELECT 1
      FROM public.settlement_ledger ledger
      JOIN public.settlement_dispute_events event
        ON event.charge_id = ledger.charge_id
     WHERE ledger.order_id = p_order_id
        AND ((event.event_type = 'charge.dispute.closed' AND event.status IN ('won', 'warning_closed'))
          OR (event.event_type = 'charge.dispute.updated' AND event.status = 'prevented'))
       AND NOT EXISTS (
         SELECT 1
           FROM public.settlement_dispute_events newer
          WHERE newer.dispute_id = event.dispute_id
            AND (
              newer.event_created_at > event.event_created_at
              OR (newer.event_created_at = event.event_created_at AND
                  CASE
                    WHEN newer.event_type = 'charge.dispute.closed' THEN 3
                     WHEN newer.event_type = 'charge.dispute.updated' AND newer.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
                    WHEN newer.event_type = 'charge.dispute.updated' THEN 1
                    ELSE 0
                  END > CASE
                    WHEN event.event_type = 'charge.dispute.closed' THEN 3
                     WHEN event.event_type = 'charge.dispute.updated' AND event.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
                    WHEN event.event_type = 'charge.dispute.updated' THEN 1
                    ELSE 0
                  END)
              OR (newer.event_created_at = event.event_created_at AND
                  CASE
                    WHEN newer.event_type = 'charge.dispute.closed' THEN 3
                     WHEN newer.event_type = 'charge.dispute.updated' AND newer.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
                    WHEN newer.event_type = 'charge.dispute.updated' THEN 1
                    ELSE 0
                  END = CASE
                    WHEN event.event_type = 'charge.dispute.closed' THEN 3
                     WHEN event.event_type = 'charge.dispute.updated' AND event.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
                    WHEN event.event_type = 'charge.dispute.updated' THEN 1
                    ELSE 0
                  END
                  AND (newer.created_at, newer.stripe_event_id COLLATE "C") > (event.created_at, event.stripe_event_id COLLATE "C"))
            )
       )
       AND EXISTS (
         SELECT 1 FROM public.settlement_dispute_resolutions resolution
          WHERE resolution.closing_event_id = event.stripe_event_id
            AND resolution.action = 'restore_seller'
            AND resolution.state IN ('processing', 'completed')
       )
  );
$function_body$;

CREATE OR REPLACE FUNCTION public.held_chargeback_blocks_release(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
  SELECT EXISTS (
    SELECT 1
      FROM public.settlement_ledger ledger
     WHERE ledger.order_id = p_order_id
       AND (
         ledger.state = 'chargeback'
         OR EXISTS (
           SELECT 1
             FROM public.settlement_dispute_events event
            WHERE event.charge_id = ledger.charge_id
              AND NOT EXISTS (
                SELECT 1
                  FROM public.settlement_dispute_events newer
                 WHERE newer.dispute_id = event.dispute_id
                   AND (
                     newer.event_created_at > event.event_created_at
                     OR (newer.event_created_at = event.event_created_at AND
                         CASE
                           WHEN newer.event_type = 'charge.dispute.closed' THEN 3
                            WHEN newer.event_type = 'charge.dispute.updated' AND newer.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
                           WHEN newer.event_type = 'charge.dispute.updated' THEN 1
                           ELSE 0
                         END > CASE
                           WHEN event.event_type = 'charge.dispute.closed' THEN 3
                            WHEN event.event_type = 'charge.dispute.updated' AND event.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
                           WHEN event.event_type = 'charge.dispute.updated' THEN 1
                           ELSE 0
                         END)
                     OR (newer.event_created_at = event.event_created_at AND
                         CASE
                           WHEN newer.event_type = 'charge.dispute.closed' THEN 3
                          WHEN newer.event_type = 'charge.dispute.updated' AND newer.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
                           WHEN newer.event_type = 'charge.dispute.updated' THEN 1
                           ELSE 0
                         END = CASE
                           WHEN event.event_type = 'charge.dispute.closed' THEN 3
                          WHEN event.event_type = 'charge.dispute.updated' AND event.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
                           WHEN event.event_type = 'charge.dispute.updated' THEN 1
                           ELSE 0
                         END
                          AND (newer.created_at, newer.stripe_event_id COLLATE "C") > (event.created_at, event.stripe_event_id COLLATE "C"))
                   )
              )
              AND NOT (
                 ((event.event_type = 'charge.dispute.closed' AND event.status IN ('won', 'warning_closed'))
                   OR (event.event_type = 'charge.dispute.updated' AND event.status = 'prevented'))
                AND EXISTS (
                  SELECT 1 FROM public.settlement_dispute_resolutions resolution
                   WHERE resolution.closing_event_id = event.stripe_event_id
                     AND resolution.action = 'restore_seller'
                     AND resolution.state = 'completed'
                )
              )
         )
       )
  );
$function_body$;

CREATE OR REPLACE FUNCTION public.assert_held_order_release_allowed(p_order_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_refund_status text;
  v_order_status text;
BEGIN
  SELECT status, coalesce(refund_status, 'none') INTO v_order_status, v_refund_status
    FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_not_found: %', p_order_id USING errcode = 'P0001';
  END IF;
  IF v_order_status = 'refunded'
     OR v_refund_status IN ('pending', 'reconciliation_required', 'refunded') THEN
    RAISE EXCEPTION 'order_refund_reconciliation_blocks_release' USING errcode = 'P0001';
  END IF;
  IF public.held_chargeback_blocks_release(p_order_id) THEN
    RAISE EXCEPTION 'stripe_chargeback_blocks_order_release' USING errcode = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM public.settlement_unallocated_refunds evidence
      JOIN public.settlement_unallocated_refund_resolutions resolution
        ON resolution.refund_id = evidence.refund_id
     WHERE evidence.order_id = p_order_id
       AND resolution.state <> 'completed'
  ) THEN
    RAISE EXCEPTION 'unallocated_external_refund_blocks_release' USING errcode = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.settlement_refunds
     WHERE order_id = p_order_id AND state IN ('pending', 'reversal_succeeded')
  ) THEN
    RAISE EXCEPTION 'pending_settlement_refund_blocks_release' USING errcode = 'P0001';
  END IF;
  RETURN true;
END;
$function_body$;

CREATE OR REPLACE FUNCTION public.claim_held_order_release(
  p_order_id uuid,
  p_expected_status text,
  p_actor text,
  p_reason text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_order public.orders%rowtype;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_not_found: %', p_order_id USING errcode = 'P0001';
  END IF;
  PERFORM public.assert_held_order_release_allowed(p_order_id);
  IF v_order.status <> p_expected_status THEN
    RETURN false;
  END IF;
  IF v_order.status = 'release_pending' THEN
    RETURN true;
  END IF;
  IF v_order.status NOT IN ('delivered', 'paid_held', 'disputed', 'payout_failed') THEN
    RAISE EXCEPTION 'order_status_cannot_enter_release: %', v_order.status USING errcode = '22023';
  END IF;
  UPDATE public.orders SET status = 'release_pending', updated_at = now() WHERE id = p_order_id;
  INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  VALUES (p_actor, 'seller_bank_payout_release_started', p_order_id,
          v_order.status, 'release_pending', jsonb_build_object('reason', p_reason));
  RETURN true;
END;
$function_body$;

CREATE OR REPLACE FUNCTION public.guard_held_chargeback_release_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    IF NEW.status IN ('release_pending', 'released', 'refund_pending', 'refunded')
       AND public.held_chargeback_blocks_release(NEW.id)
       AND NOT (NEW.status IN ('release_pending', 'released') AND public.held_chargeback_restore_authorized(NEW.id)) THEN
      RAISE EXCEPTION 'stripe_chargeback_blocks_order_mutation' USING errcode = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.state IN ('release_pending', 'released', 'refunded')
     AND public.held_chargeback_blocks_release(NEW.order_id)
     AND NOT (OLD.state = 'chargeback' AND public.held_chargeback_restore_authorized(NEW.order_id)) THEN
    RAISE EXCEPTION 'stripe_chargeback_blocks_settlement_mutation' USING errcode = 'P0001';
  END IF;
  RETURN NEW;
END;
$function_body$;

DO $held_chargeback_release_triggers$
DECLARE
  v_definition text;
BEGIN
  SELECT pg_catalog.pg_get_triggerdef(oid, true) INTO v_definition
    FROM pg_catalog.pg_trigger
   WHERE tgrelid = 'public.orders'::regclass
     AND tgname = 'held_chargeback_blocks_order_release';
  IF v_definition IS NULL THEN
    CREATE TRIGGER held_chargeback_blocks_order_release
      BEFORE UPDATE OF status ON public.orders
      FOR EACH ROW EXECUTE FUNCTION public.guard_held_chargeback_release_mutation();
  ELSIF v_definition NOT ILIKE '%BEFORE UPDATE OF status ON public.orders%'
     OR v_definition NOT ILIKE '%guard_held_chargeback_release_mutation%' THEN
    RAISE EXCEPTION 'held_chargeback_blocks_order_release exists with an unexpected definition: %', v_definition;
  END IF;

  v_definition := NULL;
  SELECT pg_catalog.pg_get_triggerdef(oid, true) INTO v_definition
    FROM pg_catalog.pg_trigger
   WHERE tgrelid = 'public.settlement_ledger'::regclass
     AND tgname = 'held_chargeback_blocks_ledger_release';
  IF v_definition IS NULL THEN
    CREATE TRIGGER held_chargeback_blocks_ledger_release
      BEFORE UPDATE OF state ON public.settlement_ledger
      FOR EACH ROW EXECUTE FUNCTION public.guard_held_chargeback_release_mutation();
  ELSIF v_definition NOT ILIKE '%BEFORE UPDATE OF state ON public.settlement_ledger%'
     OR v_definition NOT ILIKE '%guard_held_chargeback_release_mutation%' THEN
    RAISE EXCEPTION 'held_chargeback_blocks_ledger_release exists with an unexpected definition: %', v_definition;
  END IF;
END
$held_chargeback_release_triggers$;

CREATE OR REPLACE FUNCTION public.guard_held_chargeback_dispute_event_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
BEGIN
  -- Keep event ordering stable while a dispute outcome is being reconciled.
  -- The resolution RPC takes these same parent/ledger locks before claiming
  -- work, so a concurrent Stripe event either commits first and is observed
  -- as newer, or waits until the provider-side admin action has finished.
  PERFORM 1 FROM public.orders order_row
   WHERE order_row.id IN (
     SELECT ledger.order_id FROM public.settlement_ledger ledger WHERE ledger.charge_id = NEW.charge_id
   )
   ORDER BY order_row.id
   FOR UPDATE;
  PERFORM 1 FROM public.settlement_ledger ledger
   WHERE ledger.charge_id = NEW.charge_id
   ORDER BY ledger.id
   FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM public.settlement_dispute_resolutions resolution
     WHERE resolution.charge_id = NEW.charge_id
       AND resolution.state = 'processing'
  ) THEN
    RAISE EXCEPTION 'stripe_dispute_event_waits_for_active_admin_resolution' USING errcode = '55P03';
  END IF;
  RETURN NEW;
END;
$function_body$;

DO $held_chargeback_dispute_event_trigger$
DECLARE
  v_definition text;
BEGIN
  SELECT pg_catalog.pg_get_triggerdef(oid, true) INTO v_definition
    FROM pg_catalog.pg_trigger
   WHERE tgrelid = 'public.settlement_dispute_events'::regclass
     AND tgname = 'held_chargeback_serialize_dispute_events';
  IF v_definition IS NULL THEN
    CREATE TRIGGER held_chargeback_serialize_dispute_events
      BEFORE INSERT ON public.settlement_dispute_events
      FOR EACH ROW EXECUTE FUNCTION public.guard_held_chargeback_dispute_event_insert();
  ELSIF v_definition NOT ILIKE '%BEFORE INSERT ON public.settlement_dispute_events%'
     OR v_definition NOT ILIKE '%guard_held_chargeback_dispute_event_insert%' THEN
    RAISE EXCEPTION 'held_chargeback_serialize_dispute_events exists with an unexpected definition: %', v_definition;
  END IF;
END
$held_chargeback_dispute_event_trigger$;

CREATE OR REPLACE FUNCTION public.lock_held_charge_for_dispute(
  p_stripe_event_id text,
  p_dispute_id text,
  p_charge_id text,
  p_allow_transfer_reversal boolean
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_event public.settlement_dispute_events%rowtype;
  v_latest_event_id text;
  v_ledger public.settlement_ledger%rowtype;
  v_order public.orders%rowtype;
  v_old_state text;
  v_old_order_status text;
  v_can_reverse boolean;
BEGIN
  IF nullif(btrim(p_stripe_event_id), '') IS NULL
     OR nullif(btrim(p_dispute_id), '') IS NULL
     OR nullif(btrim(p_charge_id), '') IS NULL THEN
    RAISE EXCEPTION 'held_chargeback_lock_identity_required' USING errcode = '22023';
  END IF;
  SELECT * INTO v_event FROM public.settlement_dispute_events
   WHERE stripe_event_id = p_stripe_event_id
     AND dispute_id = p_dispute_id
     AND charge_id = p_charge_id
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'held_chargeback_event_evidence_not_found' USING errcode = 'P0001';
  END IF;
  SELECT event.stripe_event_id INTO v_latest_event_id
    FROM public.settlement_dispute_events event
   WHERE event.dispute_id = p_dispute_id
   ORDER BY event.event_created_at DESC,
     CASE
       WHEN event.event_type = 'charge.dispute.closed' THEN 3
        WHEN event.event_type = 'charge.dispute.updated' AND event.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
       WHEN event.event_type = 'charge.dispute.updated' THEN 1
       ELSE 0
     END DESC,
      event.created_at DESC, event.stripe_event_id COLLATE "C" DESC
   LIMIT 1;
  IF v_latest_event_id IS DISTINCT FROM p_stripe_event_id THEN
    RETURN false;
  END IF;

  PERFORM 1 FROM public.orders order_row
   WHERE order_row.id IN (SELECT ledger.order_id FROM public.settlement_ledger ledger WHERE ledger.charge_id = p_charge_id)
   ORDER BY order_row.id
   FOR UPDATE;

  FOR v_ledger IN
    SELECT * FROM public.settlement_ledger
     WHERE charge_id = p_charge_id
     ORDER BY id
     FOR UPDATE
  LOOP
    SELECT * INTO v_order FROM public.orders WHERE id = v_ledger.order_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'held_chargeback_order_missing: %', v_ledger.order_id USING errcode = 'P0001';
    END IF;
    INSERT INTO public.settlement_dispute_snapshots (dispute_id, charge_id, ledger_id, order_id, snapshot)
    VALUES (p_dispute_id, p_charge_id, v_ledger.id, v_ledger.order_id,
      jsonb_build_object('ledger', to_jsonb(v_ledger), 'order', to_jsonb(v_order)))
    ON CONFLICT (dispute_id, ledger_id) DO NOTHING;

    v_old_state := v_ledger.state;
    v_old_order_status := v_order.status;
    v_can_reverse := coalesce(p_allow_transfer_reversal, false)
      AND v_ledger.state IN ('held', 'release_pending', 'chargeback')
      AND v_ledger.payout_id IS NULL
      AND v_ledger.transfer_id IS NOT NULL
      AND v_ledger.amount_cents > 0;

    UPDATE public.settlement_ledger
       SET state = 'chargeback',
           chargeback_reversal_status = CASE
             WHEN EXISTS (
               SELECT 1 FROM public.settlement_dispute_reversal_attempts attempt
                WHERE attempt.dispute_id = p_dispute_id
                  AND attempt.ledger_id = v_ledger.id
                  AND attempt.transfer_id = v_ledger.transfer_id
                  AND attempt.state = 'succeeded'
             ) THEN 'succeeded'
             WHEN v_can_reverse THEN coalesce((
               SELECT CASE attempt.state
                        WHEN 'processing' THEN 'processing'
                        WHEN 'uncertain' THEN 'uncertain'
                        WHEN 'failed' THEN 'retryable'
                      END
                 FROM public.settlement_dispute_reversal_attempts attempt
                WHERE attempt.dispute_id = p_dispute_id
                  AND attempt.ledger_id = v_ledger.id
                  AND attempt.transfer_id = v_ledger.transfer_id
                ORDER BY attempt.attempt_no DESC
                LIMIT 1
             ), 'pending')
             ELSE 'not_required'
           END,
           chargeback_reversal_attempt_count = coalesce(v_ledger.chargeback_reversal_attempt_count, 0),
           reason = format('Stripe charge dispute %s', p_dispute_id),
           updated_at = now()
     WHERE id = v_ledger.id;
    IF v_order.status NOT IN ('refunded', 'cancelled') AND v_order.status IS DISTINCT FROM 'chargeback_open' THEN
      UPDATE public.orders SET status = 'chargeback_open', updated_at = now() WHERE id = v_ledger.order_id;
    END IF;
    IF v_old_state IS DISTINCT FROM 'chargeback' OR v_old_order_status IS DISTINCT FROM 'chargeback_open' THEN
      INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
      VALUES ('system', 'stripe_chargeback_locked', v_ledger.order_id, v_old_state, 'chargeback_open',
        jsonb_build_object('stripe_dispute_id', p_dispute_id, 'charge_id', p_charge_id,
          'stripe_event_id', p_stripe_event_id, 'ledger_id', v_ledger.id));
    END IF;
  END LOOP;
  RETURN true;
END;
$function_body$;

CREATE OR REPLACE FUNCTION public.claim_held_dispute_resolution(
  p_closing_event_id text,
  p_dispute_id text,
  p_charge_id text,
  p_action text,
  p_actor text,
  p_reason text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_event public.settlement_dispute_events%rowtype;
  v_resolution public.settlement_dispute_resolutions%rowtype;
  v_latest_event_id text;
  v_inserted integer := 0;
  v_restore_outcome boolean;
  v_chargeback_outcome boolean;
BEGIN
  IF p_action NOT IN ('restore_seller', 'confirm_chargeback') THEN
    RAISE EXCEPTION 'invalid_held_dispute_action' USING errcode = '22023';
  END IF;
  IF nullif(btrim(p_reason), '') IS NULL OR length(p_reason) > 1000
     OR nullif(btrim(p_actor), '') IS NULL THEN
    RAISE EXCEPTION 'held_dispute_action_reason_required' USING errcode = '22023';
  END IF;

  SELECT * INTO v_event
    FROM public.settlement_dispute_events
   WHERE stripe_event_id = p_closing_event_id
     AND dispute_id = p_dispute_id
     AND charge_id = p_charge_id
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'final_stripe_dispute_outcome_event_not_found' USING errcode = 'P0001';
  END IF;

  v_restore_outcome := (v_event.event_type = 'charge.dispute.closed' AND v_event.status IN ('won', 'warning_closed'))
    OR (v_event.event_type = 'charge.dispute.updated' AND v_event.status = 'prevented');
  v_chargeback_outcome := v_event.event_type = 'charge.dispute.closed' AND v_event.status = 'lost';
  IF (p_action = 'restore_seller' AND NOT v_restore_outcome)
     OR (p_action = 'confirm_chargeback' AND NOT v_chargeback_outcome) THEN
    RAISE EXCEPTION 'operator_action_does_not_match_provider_outcome' USING errcode = '22023';
  END IF;

  -- Serialize provider-side dispute reconciliation with transfer reversal
  -- attempts and incoming dispute events. A seller restoration must never
  -- race an in-flight reversal that could succeed after the transfer is
  -- restored and become unrecorded.
  PERFORM 1 FROM public.orders order_row
   WHERE order_row.id IN (
     SELECT ledger.order_id FROM public.settlement_ledger ledger WHERE ledger.charge_id = p_charge_id
   )
   ORDER BY order_row.id
   FOR UPDATE;
  PERFORM 1 FROM public.settlement_ledger ledger
   WHERE ledger.charge_id = p_charge_id
   ORDER BY ledger.id
   FOR UPDATE;

  SELECT event.stripe_event_id INTO v_latest_event_id
    FROM public.settlement_dispute_events event
   WHERE event.dispute_id = p_dispute_id
   ORDER BY event.event_created_at DESC,
     CASE
       WHEN event.event_type = 'charge.dispute.closed' THEN 3
       WHEN event.event_type = 'charge.dispute.updated' AND event.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
       WHEN event.event_type = 'charge.dispute.updated' THEN 1
       ELSE 0
     END DESC,
     event.created_at DESC, event.stripe_event_id COLLATE "C" DESC
   LIMIT 1;
  IF v_latest_event_id IS DISTINCT FROM p_closing_event_id THEN
    RAISE EXCEPTION 'stripe_dispute_outcome_event_is_not_latest' USING errcode = '40001';
  END IF;

  IF p_action = 'restore_seller' AND EXISTS (
    SELECT 1 FROM public.settlement_dispute_reversal_attempts attempt
     WHERE attempt.dispute_id = p_dispute_id
       AND attempt.state IN ('processing', 'uncertain')
  ) THEN
    RAISE EXCEPTION 'stripe_chargeback_reversal_unresolved_blocks_seller_restore' USING errcode = '55P03';
  END IF;

  INSERT INTO public.settlement_dispute_resolutions (
    closing_event_id, dispute_id, charge_id, closing_event_created_at, action, state, actor, reason
  ) VALUES (
    p_closing_event_id, p_dispute_id, p_charge_id, v_event.event_created_at, p_action, 'processing', p_actor, btrim(p_reason)
  ) ON CONFLICT (closing_event_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  SELECT * INTO v_resolution
    FROM public.settlement_dispute_resolutions
   WHERE closing_event_id = p_closing_event_id
   FOR UPDATE;
  IF v_resolution.action <> p_action THEN
    RAISE EXCEPTION 'stripe_dispute_already_has_a_different_admin_action' USING errcode = '23505';
  END IF;
  IF v_inserted = 1 THEN RETURN 'claimed'; END IF;
  IF v_resolution.state = 'completed' THEN RETURN 'completed'; END IF;
  IF v_resolution.state = 'processing' AND v_resolution.updated_at > now() - interval '5 minutes' THEN
    RETURN 'in_progress';
  END IF;

  UPDATE public.settlement_dispute_resolutions
     SET state = 'processing', attempt_count = v_resolution.attempt_count + 1,
         actor = p_actor, reason = btrim(p_reason), last_error = NULL, updated_at = now()
   WHERE closing_event_id = p_closing_event_id;
  RETURN 'claimed';
END;
$function_body$;

CREATE OR REPLACE FUNCTION public.claim_held_chargeback_reversal_attempt(
  p_ledger_id uuid,
  p_dispute_id text,
  p_stripe_event_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_ledger public.settlement_ledger%rowtype;
  v_attempt public.settlement_dispute_reversal_attempts%rowtype;
  v_latest_event_id text;
  v_attempt_no integer;
  v_idempotency_key text;
BEGIN
  SELECT * INTO v_ledger FROM public.settlement_ledger WHERE id = p_ledger_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'held_chargeback_ledger_not_found' USING errcode = 'P0001'; END IF;
  PERFORM 1 FROM public.orders WHERE id = v_ledger.order_id FOR UPDATE;
  SELECT * INTO v_ledger FROM public.settlement_ledger WHERE id = p_ledger_id FOR UPDATE;
  IF v_ledger.state IS DISTINCT FROM 'chargeback' OR v_ledger.transfer_id IS NULL
     OR v_ledger.chargeback_reversal_status = 'not_required' THEN
    RAISE EXCEPTION 'held_chargeback_transfer_reversal_not_required' USING errcode = 'P0001';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.settlement_dispute_events
     WHERE stripe_event_id = p_stripe_event_id AND dispute_id = p_dispute_id AND charge_id = v_ledger.charge_id
  ) THEN
    RAISE EXCEPTION 'held_chargeback_attempt_event_mismatch' USING errcode = 'P0001';
  END IF;
  SELECT event.stripe_event_id INTO v_latest_event_id
    FROM public.settlement_dispute_events event
   WHERE event.dispute_id = p_dispute_id
   ORDER BY event.event_created_at DESC,
     CASE
       WHEN event.event_type = 'charge.dispute.closed' THEN 3
       WHEN event.event_type = 'charge.dispute.updated' AND event.status IN ('won', 'lost', 'warning_closed', 'prevented') THEN 2
       WHEN event.event_type = 'charge.dispute.updated' THEN 1
       ELSE 0
     END DESC,
     event.created_at DESC, event.stripe_event_id COLLATE "C" DESC
   LIMIT 1;
  IF v_latest_event_id IS DISTINCT FROM p_stripe_event_id THEN
    RAISE EXCEPTION 'held_chargeback_attempt_event_is_not_latest' USING errcode = '40001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.settlement_dispute_resolutions resolution
     WHERE resolution.charge_id = v_ledger.charge_id
       AND resolution.action = 'restore_seller'
       AND (resolution.state = 'processing'
         OR (resolution.state = 'completed' AND resolution.closing_event_id = p_stripe_event_id))
  ) THEN
    RAISE EXCEPTION 'stripe_seller_restoration_blocks_chargeback_reversal' USING errcode = '55P03';
  END IF;
  SELECT * INTO v_attempt FROM public.settlement_dispute_reversal_attempts
   WHERE ledger_id = p_ledger_id AND dispute_id = p_dispute_id
     AND transfer_id = v_ledger.transfer_id
   ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE;
  IF FOUND AND v_attempt.state = 'succeeded' THEN
    IF nullif(btrim(v_attempt.reversal_id), '') IS NULL THEN
      RAISE EXCEPTION 'held_chargeback_succeeded_attempt_missing_reversal_id' USING errcode = 'P0001';
    END IF;
    UPDATE public.settlement_ledger
       SET chargeback_reversal_status = 'succeeded', updated_at = now()
     WHERE id = p_ledger_id;
    RETURN jsonb_build_object('status', 'succeeded', 'reversal_id', v_attempt.reversal_id);
  END IF;
  IF FOUND AND v_attempt.state IN ('processing', 'uncertain') THEN
    IF v_attempt.updated_at > now() - interval '5 minutes' THEN
      RETURN jsonb_build_object('status', 'in_progress', 'attempt_no', v_attempt.attempt_no);
    END IF;
    -- Retry only the same durable attempt and idempotency key. Never age an
    -- ambiguous provider result into a definitive failure or create a fresh
    -- key that could issue a second reversal.
    IF v_attempt.created_at < now() - interval '23 hours' THEN
      RETURN jsonb_build_object('status', 'manual_review', 'attempt_no', v_attempt.attempt_no);
    END IF;
    UPDATE public.settlement_dispute_reversal_attempts
       SET state = 'processing', updated_at = now()
     WHERE id = v_attempt.id;
    UPDATE public.settlement_ledger
       SET chargeback_reversal_status = 'processing', updated_at = now()
     WHERE id = p_ledger_id;
    RETURN jsonb_build_object('status', 'claimed', 'attempt_no', v_attempt.attempt_no,
      'idempotency_key', v_attempt.idempotency_key, 'transfer_id', v_attempt.transfer_id);
  END IF;

  SELECT coalesce(max(attempt_no), 0) + 1 INTO v_attempt_no
    FROM public.settlement_dispute_reversal_attempts
   WHERE ledger_id = p_ledger_id AND dispute_id = p_dispute_id;
  v_idempotency_key := format('held-chargeback-%s-%s-attempt-%s', p_ledger_id, p_dispute_id, v_attempt_no);
  INSERT INTO public.settlement_dispute_reversal_attempts (
    dispute_id, charge_id, ledger_id, transfer_id, attempt_no, idempotency_key, state
  ) VALUES (
    p_dispute_id, v_ledger.charge_id, p_ledger_id, v_ledger.transfer_id, v_attempt_no, v_idempotency_key, 'processing'
  );
  UPDATE public.settlement_ledger
     SET chargeback_reversal_status = 'processing',
         chargeback_reversal_attempt_count = v_attempt_no,
         chargeback_reversal_last_error = NULL,
         updated_at = now()
   WHERE id = p_ledger_id;
  RETURN jsonb_build_object('status', 'claimed', 'attempt_no', v_attempt_no, 'idempotency_key', v_idempotency_key,
    'transfer_id', v_ledger.transfer_id, 'charge_id', v_ledger.charge_id);
END;
$function_body$;

CREATE OR REPLACE FUNCTION public.record_held_chargeback_reversal_attempt(
  p_ledger_id uuid,
  p_dispute_id text,
  p_attempt_no integer,
  p_state text,
  p_reversal_id text,
  p_error text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_ledger public.settlement_ledger%rowtype;
  v_attempt public.settlement_dispute_reversal_attempts%rowtype;
BEGIN
  IF p_state NOT IN ('failed', 'uncertain', 'succeeded') OR p_attempt_no IS NULL OR p_attempt_no < 1
     OR (p_state = 'succeeded' AND nullif(btrim(p_reversal_id), '') IS NULL) THEN
    RAISE EXCEPTION 'held_chargeback_reversal_result_invalid' USING errcode = '22023';
  END IF;
  SELECT * INTO v_ledger FROM public.settlement_ledger WHERE id = p_ledger_id FOR UPDATE;
  IF NOT FOUND OR v_ledger.state IS DISTINCT FROM 'chargeback' THEN
    RAISE EXCEPTION 'held_chargeback_lock_missing_for_reversal_result' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_attempt FROM public.settlement_dispute_reversal_attempts
   WHERE ledger_id = p_ledger_id AND dispute_id = p_dispute_id AND attempt_no = p_attempt_no
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'held_chargeback_reversal_attempt_not_found' USING errcode = 'P0001'; END IF;
  IF v_attempt.state = 'succeeded' THEN
    RETURN v_attempt.reversal_id = p_reversal_id;
  END IF;
  IF v_attempt.state <> 'processing' THEN
    RAISE EXCEPTION 'held_chargeback_reversal_attempt_not_processing' USING errcode = 'P0001';
  END IF;
  IF p_state = 'succeeded' AND v_attempt.transfer_id IS DISTINCT FROM v_ledger.transfer_id THEN
    RAISE EXCEPTION 'held_chargeback_reversal_transfer_mismatch' USING errcode = '22023';
  END IF;
  UPDATE public.settlement_dispute_reversal_attempts
     SET state = p_state,
         reversal_id = CASE WHEN p_state = 'succeeded' THEN p_reversal_id ELSE NULL END,
         error = CASE WHEN p_state = 'failed' THEN left(coalesce(p_error, 'Unknown Stripe reversal failure'), 1000) ELSE NULL END,
         updated_at = now()
   WHERE id = v_attempt.id;
   UPDATE public.settlement_ledger
      SET chargeback_reversal_status = CASE
             WHEN p_state = 'succeeded' THEN 'succeeded'
             WHEN p_state = 'uncertain' THEN 'uncertain'
             ELSE 'retryable'
          END,
         chargeback_reversal_attempt_count = p_attempt_no,
         chargeback_reversal_last_error = CASE WHEN p_state = 'failed' THEN left(coalesce(p_error, 'Unknown Stripe reversal failure'), 1000) ELSE NULL END,
         updated_at = now()
   WHERE id = p_ledger_id;
  INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
  VALUES ('system', CASE WHEN p_state = 'succeeded' THEN 'stripe_chargeback_transfer_reversed' ELSE 'stripe_chargeback_reversal_failed' END,
    v_ledger.order_id, 'chargeback', 'chargeback', jsonb_build_object(
      'stripe_dispute_id', p_dispute_id, 'ledger_id', p_ledger_id, 'attempt_no', p_attempt_no,
      'reversal_id', p_reversal_id, 'error', CASE WHEN p_state = 'failed' THEN left(coalesce(p_error, 'Unknown Stripe reversal failure'), 1000) ELSE NULL END));
  RETURN true;
END;
$function_body$;

CREATE OR REPLACE FUNCTION public.record_held_connect_chargeback_reversal(
  p_ledger_id uuid,
  p_stripe_account_id text,
  p_transfer_id text,
  p_reversal_id text,
  p_dispute_id text,
  p_reversal_amount integer
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function_body$
DECLARE
  v_ledger public.settlement_ledger%rowtype;
  v_order public.orders%rowtype;
  v_attempt public.settlement_dispute_reversal_attempts%rowtype;
  v_attempt_no integer;
  v_old_state text;
  v_old_reversal_status text;
BEGIN
  SELECT * INTO v_ledger FROM public.settlement_ledger WHERE id = p_ledger_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'connect_chargeback_ledger_not_found' USING errcode = 'P0001'; END IF;
  PERFORM 1 FROM public.orders WHERE id = v_ledger.order_id FOR UPDATE;
  SELECT * INTO v_ledger FROM public.settlement_ledger WHERE id = p_ledger_id FOR UPDATE;
  IF v_ledger.transfer_id IS DISTINCT FROM p_transfer_id
     OR v_ledger.stripe_account_id IS DISTINCT FROM p_stripe_account_id
      OR nullif(btrim(p_reversal_id), '') IS NULL
      OR p_reversal_amount IS NULL OR p_reversal_amount <= 0
      OR p_reversal_amount IS DISTINCT FROM v_ledger.amount_cents
      OR v_ledger.charge_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.settlement_dispute_snapshots snapshot
        WHERE snapshot.dispute_id = p_dispute_id AND snapshot.charge_id = v_ledger.charge_id
          AND snapshot.ledger_id = v_ledger.id
     )
     OR NOT EXISTS (
       SELECT 1 FROM public.settlement_dispute_events event
        WHERE event.dispute_id = p_dispute_id AND event.charge_id = v_ledger.charge_id
     ) THEN
    RAISE EXCEPTION 'connect_chargeback_reversal_evidence_mismatch' USING errcode = 'P0001';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = v_ledger.order_id;
  v_old_state := v_ledger.state;
  v_old_reversal_status := v_ledger.chargeback_reversal_status;

  SELECT * INTO v_attempt FROM public.settlement_dispute_reversal_attempts
   WHERE ledger_id = v_ledger.id AND dispute_id = p_dispute_id AND transfer_id = p_transfer_id
   ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    v_attempt_no := v_attempt.attempt_no;
    IF v_attempt.state = 'succeeded' THEN
      IF v_attempt.reversal_id IS DISTINCT FROM p_reversal_id THEN
        RAISE EXCEPTION 'connect_chargeback_reversal_attempt_conflict' USING errcode = '23505';
      END IF;
    ELSIF v_attempt.state IN ('processing', 'uncertain', 'failed') THEN
      UPDATE public.settlement_dispute_reversal_attempts
         SET state = 'succeeded', reversal_id = p_reversal_id, error = NULL, updated_at = now()
       WHERE id = v_attempt.id;
    ELSE
      RAISE EXCEPTION 'connect_chargeback_reversal_attempt_state_invalid' USING errcode = 'P0001';
    END IF;
  ELSE
    SELECT coalesce(max(attempt_no), 0) + 1 INTO v_attempt_no
      FROM public.settlement_dispute_reversal_attempts
     WHERE ledger_id = v_ledger.id AND dispute_id = p_dispute_id;
    INSERT INTO public.settlement_dispute_reversal_attempts (
      dispute_id, charge_id, ledger_id, transfer_id, attempt_no, idempotency_key, state, reversal_id
    ) VALUES (
      p_dispute_id, v_ledger.charge_id, v_ledger.id, p_transfer_id, v_attempt_no,
      format('held-chargeback-observed-%s', p_reversal_id), 'succeeded', p_reversal_id
    );
  END IF;

  UPDATE public.settlement_ledger
      SET state = 'chargeback',
          chargeback_reversal_status = 'succeeded',
          chargeback_reversal_attempt_count = greatest(coalesce(chargeback_reversal_attempt_count, 0), v_attempt_no),
          reason = format('Stripe charge dispute %s', p_dispute_id), updated_at = now()
    WHERE id = v_ledger.id;
  IF v_order.status NOT IN ('refunded', 'cancelled') AND v_order.status IS DISTINCT FROM 'chargeback_open' THEN
    UPDATE public.orders SET status = 'chargeback_open', updated_at = now() WHERE id = v_order.id;
  END IF;
  IF v_old_state IS DISTINCT FROM 'chargeback' OR v_old_reversal_status IS DISTINCT FROM 'succeeded' THEN
    INSERT INTO public.settlement_audit_log (who, what, order_id, before_state, after_state, metadata)
    VALUES ('system', 'seller_transfer_reversed', v_ledger.order_id, v_ledger.state, 'chargeback_open', jsonb_build_object(
      'stripe_account_id', p_stripe_account_id, 'transfer_id', p_transfer_id,
      'reversal_id', p_reversal_id, 'stripe_dispute_id', p_dispute_id));
  END IF;
  RETURN true;
END;
$function_body$;

REVOKE ALL ON FUNCTION public.held_chargeback_restore_authorized(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.held_chargeback_blocks_release(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_held_order_release_allowed(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_held_order_release(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_held_chargeback_release_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_held_chargeback_dispute_event_insert() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lock_held_charge_for_dispute(text, text, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_held_chargeback_reversal_attempt(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_held_chargeback_reversal_attempt(uuid, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_held_connect_chargeback_reversal(uuid, text, text, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_held_dispute_resolution(text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.held_chargeback_restore_authorized(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.held_chargeback_blocks_release(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_held_order_release_allowed(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_held_order_release(uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.guard_held_chargeback_release_mutation() TO service_role;
GRANT EXECUTE ON FUNCTION public.guard_held_chargeback_dispute_event_insert() TO service_role;
GRANT EXECUTE ON FUNCTION public.lock_held_charge_for_dispute(text, text, text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_held_chargeback_reversal_attempt(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_held_chargeback_reversal_attempt(uuid, text, integer, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_held_connect_chargeback_reversal(uuid, text, text, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_held_dispute_resolution(text, text, text, text, text, text) TO service_role;

NOTIFY pgrst, 'reload schema';
