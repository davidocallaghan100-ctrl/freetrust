-- Stage A: server-verified Trust awards, stable event idempotency, and a
-- database-owned signup eligibility cutoff. No historical ledger rows are
-- modified. Production rollout_at intentionally remains NULL until the new
-- application code is live and the release operator explicitly activates it.

-- Fail closed rather than silently choosing a winner if existing referenced
-- events already contain duplicate ledger rows.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.trust_ledger
     WHERE reference_id IS NOT NULL
     GROUP BY user_id, type, reference_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Duplicate referenced trust_ledger events exist; review them before adding trust_ledger_event_idempotency_uidx';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS trust_ledger_event_idempotency_uidx
  ON public.trust_ledger (user_id, type, reference_id)
  WHERE reference_id IS NOT NULL;

-- Keep the claim table/function contract source-controlled. Production already
-- has this table and RPC, but their original migrations are missing from the
-- repository's history. IF NOT EXISTS supports both that DB and fresh rebuilds.
CREATE TABLE IF NOT EXISTS public.trust_issue_claims (
  claim_key text PRIMARY KEY,
  user_id uuid NOT NULL,
  amount integer NOT NULL,
  trust_type text NOT NULL,
  reference_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.trust_issue_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.trust_issue_claims FROM PUBLIC, anon, authenticated, service_role;

-- This policy is deliberately unactivated by the migration. The release
-- operator records the exact rollout instant only after Production is serving
-- the Stage A app; older auth.users.created_at values can never qualify.
CREATE TABLE IF NOT EXISTS public.trust_signup_bonus_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton IS TRUE),
  rollout_at timestamptz
);

INSERT INTO public.trust_signup_bonus_policy (singleton, rollout_at)
VALUES (true, NULL)
ON CONFLICT (singleton) DO NOTHING;

ALTER TABLE public.trust_signup_bonus_policy ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.trust_signup_bonus_policy FROM PUBLIC, anon, authenticated, service_role;

-- Browser-facing wallet tables are read-only. trust_balances is deliberately
-- a public reputation metric (including on signed-out profile/directory views),
-- so retain anonymous and authenticated SELECT. trust_ledger remains
-- authenticated and row-filtered to its owner's entries. Replace pre-existing
-- policies with this explicit read allow-list and remove browser write grants.
-- Production currently grants broad table-/column-level privileges and has
-- self-insert/self-update policies. In particular, the balance drift guard
-- blocks UPDATE OF balance but not a forged first wallet-row INSERT. Legitimate
-- writes use service-role RPCs.
ALTER TABLE public.trust_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trust_ledger ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_policy record;
BEGIN
  FOR v_policy IN
    SELECT schemaname, tablename, policyname
      FROM pg_policies
     WHERE schemaname = 'public'
        AND tablename IN ('trust_balances', 'trust_ledger')
  LOOP
    EXECUTE format(
      'DROP POLICY %I ON %I.%I',
      v_policy.policyname,
      v_policy.schemaname,
      v_policy.tablename
    );
  END LOOP;
END;
$$;

CREATE POLICY "Trust balances are public"
  ON public.trust_balances
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY "Trust ledger users view own"
  ON public.trust_ledger
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL PRIVILEGES ON TABLE public.trust_balances FROM PUBLIC, anon, authenticated;
REVOKE ALL PRIVILEGES (user_id, balance, lifetime, updated_at)
  ON TABLE public.trust_balances FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.trust_balances TO anon, authenticated;

REVOKE ALL PRIVILEGES ON TABLE public.trust_ledger FROM PUBLIC, anon, authenticated;
REVOKE ALL PRIVILEGES (id, user_id, amount, type, reference_id, description, created_at)
  ON TABLE public.trust_ledger FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.trust_ledger TO authenticated;

CREATE OR REPLACE FUNCTION public.signup_bonus_is_eligible(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rollout_at timestamptz;
  v_created_at timestamptz;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'signup_bonus_is_eligible is server-only';
  END IF;
  IF p_user_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT rollout_at
    INTO v_rollout_at
    FROM public.trust_signup_bonus_policy
   WHERE singleton IS TRUE;

  IF v_rollout_at IS NULL THEN
    RETURN false;
  END IF;

  SELECT created_at
    INTO v_created_at
    FROM auth.users
   WHERE id = p_user_id;

  RETURN v_created_at IS NOT NULL AND v_created_at >= v_rollout_at;
END;
$$;

-- Internal atomic writer. A boolean differentiates a newly inserted ledger
-- row from a retry while preserving issue_trust's legacy void contract.
CREATE OR REPLACE FUNCTION public.issue_trust_event(
  p_user_id uuid,
  p_amount integer,
  p_type text,
  p_ref uuid,
  p_desc text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ledger_id uuid;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'issue_trust_event is server-only';
  END IF;
  IF p_user_id IS NULL OR p_amount IS NULL OR p_amount = 0
     OR nullif(btrim(p_type), '') IS NULL THEN
    RAISE EXCEPTION 'invalid Trust Coin award';
  END IF;

  IF lower(btrim(p_type)) IN ('signup_bonus', 'signup_bonus_topup') THEN
    IF lower(btrim(p_type)) = 'signup_bonus_topup' OR p_amount <> 200 OR p_ref IS NOT NULL THEN
      RAISE EXCEPTION 'signup bonus must be one canonical ₮200 grant without an event reference';
    END IF;
    IF NOT public.signup_bonus_is_eligible(p_user_id) THEN
      RAISE EXCEPTION 'signup bonus account is not eligible for this rollout';
    END IF;
  END IF;

  INSERT INTO public.trust_ledger (user_id, amount, type, reference_id, description)
  VALUES (p_user_id, p_amount, p_type, p_ref, p_desc)
  ON CONFLICT (user_id, type, reference_id) WHERE reference_id IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_ledger_id;

  IF v_ledger_id IS NULL THEN
    RETURN false;
  END IF;

  PERFORM set_config('app.allow_balance_update', 'yes', true);

  INSERT INTO public.trust_balances (user_id, balance, lifetime)
  VALUES (p_user_id, p_amount, greatest(p_amount, 0))
  ON CONFLICT (user_id) DO UPDATE SET
    balance = public.trust_balances.balance + p_amount,
    lifetime = public.trust_balances.lifetime + greatest(p_amount, 0),
    updated_at = now();

  RETURN true;
END;
$$;

-- Keep older server-side callers working while routing their writes through
-- the unique-index-protected event writer.
CREATE OR REPLACE FUNCTION public.issue_trust(
  p_user_id uuid,
  p_amount integer,
  p_type text,
  p_ref uuid,
  p_desc text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'issue_trust is server-only';
  END IF;

  PERFORM public.issue_trust_event(p_user_id, p_amount, p_type, p_ref, p_desc);
END;
$$;

-- Atomically claim an operation key and issue its Trust event. Same-key retries
-- with different award details are errors; identical retries are no-ops.
CREATE OR REPLACE FUNCTION public.issue_trust_once(
  p_claim_key text,
  p_user_id uuid,
  p_amount integer,
  p_type text,
  p_ref uuid,
  p_desc text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claim public.trust_issue_claims%ROWTYPE;
  v_issued boolean;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'issue_trust_once is server-only';
  END IF;
  IF p_claim_key IS NULL OR length(btrim(p_claim_key)) NOT BETWEEN 1 AND 200
     OR p_user_id IS NULL OR p_amount IS NULL OR p_amount = 0
     OR nullif(btrim(p_type), '') IS NULL THEN
    RAISE EXCEPTION 'invalid TrustCoin idempotency claim';
  END IF;

  IF lower(btrim(p_type)) IN ('signup_bonus', 'signup_bonus_topup') THEN
    IF lower(btrim(p_type)) = 'signup_bonus_topup' OR p_amount <> 200 OR p_ref IS NOT NULL THEN
      RAISE EXCEPTION 'signup bonus must be one canonical ₮200 grant without an event reference';
    END IF;
    IF NOT public.signup_bonus_is_eligible(p_user_id) THEN
      RAISE EXCEPTION 'signup bonus account is not eligible for this rollout';
    END IF;
  END IF;

  INSERT INTO public.trust_issue_claims (claim_key, user_id, amount, trust_type, reference_id)
  VALUES (p_claim_key, p_user_id, p_amount, p_type, p_ref)
  ON CONFLICT (claim_key) DO NOTHING;

  IF NOT FOUND THEN
    SELECT * INTO v_claim
      FROM public.trust_issue_claims
     WHERE claim_key = p_claim_key;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'TrustCoin claim disappeared during settlement';
    END IF;
    IF v_claim.user_id IS DISTINCT FROM p_user_id
       OR v_claim.amount IS DISTINCT FROM p_amount
       OR v_claim.trust_type IS DISTINCT FROM p_type
       OR v_claim.reference_id IS DISTINCT FROM p_ref THEN
      RAISE EXCEPTION 'TrustCoin idempotency key reused with different award details';
    END IF;
    RETURN false;
  END IF;

  v_issued := public.issue_trust_event(p_user_id, p_amount, p_type, p_ref, p_desc);
  RETURN v_issued;
END;
$$;

-- Retire both the legacy seven-field ₮10 trigger path and its function. The
-- authenticated endpoint calls the locked, server-verified function below,
-- which awards the approved ₮50 only when all six active UI fields are set.
DROP TRIGGER IF EXISTS on_onboarding_complete ON public.profiles;
DROP FUNCTION IF EXISTS public.award_profile_complete_bonus();

CREATE OR REPLACE FUNCTION public.claim_profile_completion_bonus(
  p_user_id uuid,
  p_amount integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_profile public.profiles%ROWTYPE;
  v_awarded boolean;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'claim_profile_completion_bonus is server-only';
  END IF;
  IF p_user_id IS NULL OR p_amount IS DISTINCT FROM 50 THEN
    RAISE EXCEPTION 'invalid profile completion bonus';
  END IF;

  SELECT * INTO v_profile
    FROM public.profiles
   WHERE id = p_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('awarded', false, 'reason', 'profile_not_found');
  END IF;

  IF v_profile.profile_bonus_claimed IS TRUE THEN
    RETURN jsonb_build_object('awarded', false, 'reason', 'already_claimed');
  END IF;

  IF nullif(btrim(v_profile.full_name), '') IS NULL
     OR nullif(btrim(v_profile.bio), '') IS NULL
     OR nullif(btrim(v_profile.avatar_url), '') IS NULL
     OR nullif(btrim(v_profile.cover_url), '') IS NULL
     OR nullif(btrim(v_profile.location), '') IS NULL
     OR nullif(btrim(v_profile.website), '') IS NULL THEN
    RETURN jsonb_build_object('awarded', false, 'reason', 'profile_incomplete');
  END IF;

  -- The old generic award route used type='award' and this description.
  -- Recognize those rows as well as the older profile-specific types.
  IF EXISTS (
    SELECT 1
      FROM public.trust_ledger
     WHERE user_id = p_user_id
       AND (
         type IN ('profile_complete', 'complete_profile', 'profile_complete_bonus')
         OR (type = 'award' AND lower(btrim(coalesce(description, ''))) = 'profile 100% complete')
       )
   ) THEN
    UPDATE public.profiles
       SET profile_bonus_claimed = true
     WHERE id = p_user_id
       AND profile_bonus_claimed IS DISTINCT FROM true;
    RETURN jsonb_build_object('awarded', false, 'reason', 'already_claimed');
  END IF;

  v_awarded := public.issue_trust_once(
    'profile-completion:v1:' || p_user_id::text,
    p_user_id,
    p_amount,
    'profile_complete',
    p_user_id,
    'Profile 100% complete bonus'
  );

  UPDATE public.profiles
     SET profile_bonus_claimed = true
   WHERE id = p_user_id;

  IF NOT v_awarded THEN
    RETURN jsonb_build_object('awarded', false, 'reason', 'already_claimed');
  END IF;

  RETURN jsonb_build_object('awarded', true, 'amount', p_amount, 'reason', 'awarded');
END;
$$;

-- The currently deployed signup handlers still have a legacy fallback that
-- directly inserts a new ₮200/₮200 wallet row when issue_trust() returns an
-- error. During the migration-before-deploy window that would bypass the NULL
-- cutoff above. Block that exact service-role REST fallback at the table edge;
-- the approved issue_trust_once() path runs as its function owner and remains
-- able to insert the wallet atomically.
CREATE OR REPLACE FUNCTION public.block_legacy_signup_balance_fallback()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user = 'service_role'
     AND NEW.balance = 200
     AND NEW.lifetime = 200 THEN
    RAISE EXCEPTION
      'direct service-role ₮200 signup balance inserts are disabled; use issue_trust_once';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.block_legacy_signup_balance_fallback()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.block_legacy_signup_balance_fallback()
  TO service_role;

DROP TRIGGER IF EXISTS trust_balances_block_signup_fallback ON public.trust_balances;
CREATE TRIGGER trust_balances_block_signup_fallback
  BEFORE INSERT ON public.trust_balances
  FOR EACH ROW EXECUTE FUNCTION public.block_legacy_signup_balance_fallback();

REVOKE ALL ON FUNCTION public.signup_bonus_is_eligible(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signup_bonus_is_eligible(uuid)
  TO service_role;

REVOKE ALL ON FUNCTION public.claim_profile_completion_bonus(uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_profile_completion_bonus(uuid, integer)
  TO service_role;

REVOKE ALL ON FUNCTION public.issue_trust(uuid, integer, text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_trust(uuid, integer, text, uuid, text)
  TO service_role;

REVOKE ALL ON FUNCTION public.issue_trust_once(text, uuid, integer, text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_trust_once(text, uuid, integer, text, uuid, text)
  TO service_role;

REVOKE ALL ON FUNCTION public.issue_trust_event(uuid, integer, text, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
