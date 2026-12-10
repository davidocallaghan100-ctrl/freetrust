-- TEST ONLY: schema-only Trust baseline for Supabase project freetrust-test
-- (hgxjmcgomekffsuzgtbs). Never execute this file against Production.
--
-- This prepares the partial, data-less test project for Stage A. It refuses to
-- run if auth users or profile rows exist, copies no Production data, and
-- recreates only the Trust/profile schema contracts needed for migration tests.
-- The profile-completion trigger below intentionally represents the pre-Stage
-- A seven-field ₮10 path so migration rollback can verify it is restored.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM auth.users LIMIT 1)
     OR EXISTS (SELECT 1 FROM public.profiles LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing schema baseline: freetrust-test must have no auth users or profile rows';
  END IF;
END;
$$;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS full_name text,
  ADD COLUMN IF NOT EXISTS bio text,
  ADD COLUMN IF NOT EXISTS avatar_url text,
  ADD COLUMN IF NOT EXISTS cover_url text,
  ADD COLUMN IF NOT EXISTS location text,
  ADD COLUMN IF NOT EXISTS website text,
  ADD COLUMN IF NOT EXISTS username text,
  ADD COLUMN IF NOT EXISTS profile_bonus_claimed boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS onboarding_complete boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS trust_balance integer DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.trust_balances (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  balance integer NOT NULL DEFAULT 0 CHECK (balance >= 0),
  lifetime integer NOT NULL DEFAULT 0,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.trust_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
  amount integer NOT NULL,
  type text NOT NULL,
  reference_id uuid,
  description text,
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS trust_ledger_type_created_idx
  ON public.trust_ledger (type, created_at DESC);
CREATE INDEX IF NOT EXISTS trust_ledger_user_created_idx
  ON public.trust_ledger (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS trust_ledger_user_type_created_idx
  ON public.trust_ledger (user_id, type, created_at DESC);

ALTER TABLE public.trust_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trust_ledger ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Trust balances are public" ON public.trust_balances;
CREATE POLICY "Trust balances are public"
  ON public.trust_balances FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Users can insert own balance row" ON public.trust_balances;
CREATE POLICY "Users can insert own balance row"
  ON public.trust_balances FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own balance" ON public.trust_balances;
CREATE POLICY "Users can update own balance"
  ON public.trust_balances FOR UPDATE TO authenticated
  USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own ledger entry" ON public.trust_ledger;
CREATE POLICY "Users can insert own ledger entry"
  ON public.trust_ledger FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can view own ledger" ON public.trust_ledger;
CREATE POLICY "Users can view own ledger"
  ON public.trust_ledger FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users view own ledger" ON public.trust_ledger;
CREATE POLICY "Users view own ledger"
  ON public.trust_ledger FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE ON public.trust_balances TO authenticated;
GRANT SELECT ON public.trust_balances TO anon;
GRANT SELECT, INSERT ON public.trust_ledger TO authenticated;

CREATE OR REPLACE FUNCTION public.enforce_balance_update_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.balance IS DISTINCT FROM NEW.balance
     AND current_setting('app.allow_balance_update', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'direct trust_balances.balance UPDATE is forbidden'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trust_balances_drift_guard ON public.trust_balances;
CREATE TRIGGER trust_balances_drift_guard
  BEFORE UPDATE OF balance ON public.trust_balances
  FOR EACH ROW EXECUTE FUNCTION public.enforce_balance_update_guard();

CREATE OR REPLACE FUNCTION public.mirror_trust_balance_to_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.profiles
     SET trust_balance = NEW.balance
   WHERE id = NEW.user_id
     AND trust_balance IS DISTINCT FROM NEW.balance;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trust_balances_mirror_to_profile ON public.trust_balances;
CREATE TRIGGER trust_balances_mirror_to_profile
  AFTER INSERT OR UPDATE OF balance ON public.trust_balances
  FOR EACH ROW EXECUTE FUNCTION public.mirror_trust_balance_to_profile();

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
  IF auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'issue_trust is server-only';
  END IF;
  IF p_user_id IS NULL OR p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'invalid Trust Coin award';
  END IF;

  PERFORM set_config('app.allow_balance_update', 'yes', true);
  INSERT INTO public.trust_ledger (user_id, amount, type, reference_id, description)
  VALUES (p_user_id, p_amount, p_type, p_ref, p_desc);
  INSERT INTO public.trust_balances (user_id, balance, lifetime)
  VALUES (p_user_id, p_amount, greatest(p_amount, 0))
  ON CONFLICT (user_id) DO UPDATE SET
    balance = public.trust_balances.balance + p_amount,
    lifetime = public.trust_balances.lifetime + greatest(p_amount, 0),
    updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.issue_trust(uuid, integer, text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_trust(uuid, integer, text, uuid, text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.award_profile_complete_bonus()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.onboarding_complete IS DISTINCT FROM true
     AND NEW.onboarding_complete = true THEN
    IF NEW.profile_bonus_claimed IS TRUE THEN
      RETURN NEW;
    END IF;
    IF NEW.full_name IS NOT NULL AND NEW.full_name <> ''
       AND NEW.bio IS NOT NULL AND NEW.bio <> ''
       AND NEW.avatar_url IS NOT NULL AND NEW.avatar_url <> ''
       AND NEW.cover_url IS NOT NULL AND NEW.cover_url <> ''
       AND NEW.location IS NOT NULL AND NEW.location <> ''
       AND NEW.website IS NOT NULL AND NEW.website <> ''
       AND NEW.username IS NOT NULL AND NEW.username <> '' THEN
      PERFORM public.issue_trust(
        NEW.id, 10, 'profile_complete', NULL,
        'Profile 100% complete bonus (auto-awarded on onboarding completion)'
      );
      UPDATE public.profiles
         SET profile_bonus_claimed = true
       WHERE id = NEW.id AND profile_bonus_claimed = false;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_onboarding_complete ON public.profiles;
CREATE TRIGGER on_onboarding_complete
  AFTER UPDATE OF onboarding_complete ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.award_profile_complete_bonus();

INSERT INTO supabase_migrations.schema_migrations
  (version, name, statements, created_by, idempotency_key, rollback)
VALUES
  ('20261210123500', 'trust_award_test_schema_baseline_20261210',
   ARRAY['Schema-only Trust award baseline executed from docs/trust-award-stage-a-test-baseline.sql; no Production rows copied'],
   'davidocallaghan100@gmail.com',
   'freetrust-test-trust-award-baseline-20261210',
   ARRAY[]::text[])
ON CONFLICT (version) DO NOTHING;

COMMIT;
