-- Durable, idempotent state for member-confirmed Stripe Connect country recovery.
-- This draft is additive and must not be applied to Production without review/approval.

CREATE TABLE IF NOT EXISTS public.stripe_connect_account_replacement_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  previous_account_id text NOT NULL CHECK (length(btrim(previous_account_id)) > 0),
  target_country text NOT NULL CHECK (target_country ~ '^[A-Z]{2}$'),
  replacement_account_id text,
  status text NOT NULL DEFAULT 'creating' CHECK (status IN ('creating', 'account_created', 'linked', 'manual_review')),
  review_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stripe_connect_account_replacement_attempts_member_old_unique
    UNIQUE (user_id, previous_account_id),
  CONSTRAINT stripe_connect_account_replacement_attempts_new_unique
    UNIQUE (replacement_account_id)
);

CREATE INDEX IF NOT EXISTS stripe_connect_account_replacement_attempts_user_idx
  ON public.stripe_connect_account_replacement_attempts(user_id, created_at DESC);

ALTER TABLE public.stripe_connect_account_replacement_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.stripe_connect_account_replacement_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.stripe_connect_account_replacement_attempts TO service_role;
