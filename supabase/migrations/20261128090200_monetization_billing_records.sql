-- Checkout intents and invoice-level payment history for entity-owned plans.
-- The plan catalog, customer, and subscription tables are created by the
-- preceding 20261128090000_freetrust_monetization migration.

create table if not exists public.monetization_checkout_intents (
  id uuid primary key default gen_random_uuid(),
  owner_type text not null check (owner_type in ('personal', 'business', 'organisation')),
  owner_id uuid not null,
  created_by uuid not null references auth.users(id) on delete cascade,
  plan_key text not null references public.monetization_plan_catalog(plan_key),
  billing_interval text not null check (billing_interval in ('month', 'year')),
  stripe_customer_id text not null,
  stripe_price_id text not null,
  stripe_checkout_session_id text unique,
  status text not null default 'pending'
    check (status in ('pending', 'completed', 'expired', 'failed')),
  expires_at timestamptz not null default (now() + interval '30 minutes'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint monetization_checkout_intent_customer_owner_fk
    foreign key (owner_type, owner_id, stripe_customer_id)
    references public.monetization_customers(owner_type, owner_id, stripe_customer_id)
    on delete restrict
);

create unique index if not exists monetization_checkout_one_pending_per_owner_idx
  on public.monetization_checkout_intents(owner_type, owner_id)
  where status = 'pending';

create index if not exists monetization_checkout_intents_created_by_idx
  on public.monetization_checkout_intents(created_by, created_at desc);

create table if not exists public.monetization_payments (
  id uuid primary key default gen_random_uuid(),
  owner_type text not null check (owner_type in ('personal', 'business', 'organisation')),
  owner_id uuid not null,
  stripe_subscription_id text not null,
  stripe_invoice_id text not null unique,
  stripe_payment_intent_id text unique,
  stripe_charge_id text,
  stripe_dispute_id text,
  amount_paid_cents bigint not null default 0 check (amount_paid_cents >= 0),
  amount_due_cents bigint not null default 0 check (amount_due_cents >= 0),
  amount_refunded_cents bigint not null default 0 check (amount_refunded_cents >= 0),
  currency text not null default 'eur' check (currency = 'eur'),
  livemode boolean not null default false,
  status text not null check (status in ('paid', 'failed', 'refunded', 'disputed', 'uncollectible')),
  period_start timestamptz,
  period_end timestamptz,
  paid_at timestamptz,
  last_stripe_event_created_at bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists monetization_payments_owner_created_idx
  on public.monetization_payments(owner_type, owner_id, created_at desc);

create index if not exists monetization_payments_subscription_idx
  on public.monetization_payments(stripe_subscription_id, created_at desc);

alter table public.monetization_checkout_intents enable row level security;
alter table public.monetization_payments enable row level security;

revoke all on public.monetization_checkout_intents from anon, authenticated;
revoke all on public.monetization_payments from anon, authenticated;
grant all on public.monetization_checkout_intents to service_role;
grant all on public.monetization_payments to service_role;
