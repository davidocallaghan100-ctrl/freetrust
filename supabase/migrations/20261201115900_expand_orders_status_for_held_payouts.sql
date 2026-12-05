-- ALREADY APPLIED TO PRODUCTION — DO NOT RE-RUN
-- Add the held-payout lifecycle states without removing or changing any
-- value currently accepted by the live orders_status_check constraint.
-- Source definition was verified read-only in Production on 2026-12-02.
-- Run this before the held-payout schema migration and before deploying code
-- that can write any added value. This migration has not been applied.

-- Safe on a fresh schema, the verified original eight-value constraint, and
-- repeat runs after the expanded constraint has already been installed. An
-- unexpected definition fails closed rather than being dropped or narrowed.
DO $held_payouts_expand_orders_status$
DECLARE
  v_constraint_definition text;
  v_constraint_type "char";
  v_constraint_validated boolean;
  v_legacy_definition constant text :=
    'CHECK (status = ANY (ARRAY[''pending_escrow''::text, ''paid''::text, ''in_progress''::text, ''delivered''::text, ''completed''::text, ''disputed''::text, ''refunded''::text, ''cancelled''::text]))';
  v_expanded_definition constant text :=
    'CHECK (status = ANY (ARRAY[''pending_escrow''::text, ''paid''::text, ''in_progress''::text, ''delivered''::text, ''completed''::text, ''disputed''::text, ''refunded''::text, ''cancelled''::text, ''awaiting_payment''::text, ''paid_held''::text, ''release_pending''::text, ''released''::text, ''refund_pending''::text, ''chargeback_open''::text, ''payout_failed''::text, ''payment_failed''::text]))';
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid, true), c.contype, c.convalidated
    INTO v_constraint_definition, v_constraint_type, v_constraint_validated
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.orders'::regclass
     AND c.conname = 'orders_status_check';

  IF v_constraint_definition IS NOT NULL AND v_constraint_type <> 'c' THEN
    RAISE EXCEPTION 'orders_status_check exists but is not a CHECK constraint';
  END IF;

  IF v_constraint_definition IS NOT NULL
     AND regexp_replace(lower(v_constraint_definition), '[[:space:]()]', '', 'g') =
         regexp_replace(lower(v_expanded_definition), '[[:space:]()]', '', 'g') THEN
    IF NOT v_constraint_validated THEN
      ALTER TABLE public.orders VALIDATE CONSTRAINT orders_status_check;
    END IF;
    RETURN;
  END IF;

  IF v_constraint_definition IS NOT NULL
     AND regexp_replace(lower(v_constraint_definition), '[[:space:]()]', '', 'g') <>
         regexp_replace(lower(v_legacy_definition), '[[:space:]()]', '', 'g') THEN
    RAISE EXCEPTION 'orders_status_check has an unexpected definition: %', v_constraint_definition;
  END IF;

  IF v_constraint_definition IS NOT NULL AND NOT v_constraint_validated THEN
    RAISE EXCEPTION 'original orders_status_check is not validated; refusing to replace it';
  END IF;

  IF v_constraint_definition IS NOT NULL THEN
    ALTER TABLE public.orders DROP CONSTRAINT orders_status_check;
  END IF;

  ALTER TABLE public.orders
    ADD CONSTRAINT orders_status_check
    CHECK (
      status = ANY (ARRAY[
        'pending_escrow'::text,
        'paid'::text,
        'in_progress'::text,
        'delivered'::text,
        'completed'::text,
        'disputed'::text,
        'refunded'::text,
        'cancelled'::text,
        'awaiting_payment'::text,
        'paid_held'::text,
        'release_pending'::text,
        'released'::text,
        'refund_pending'::text,
        'chargeback_open'::text,
        'payout_failed'::text,
        'payment_failed'::text
      ])
    ) NOT VALID;

  ALTER TABLE public.orders VALIDATE CONSTRAINT orders_status_check;
END
$held_payouts_expand_orders_status$;
