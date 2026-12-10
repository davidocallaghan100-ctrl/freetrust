-- FreeTrust personal and entity-owned Professional/Business subscriptions.
-- Additive only: marketplace order settlement, TrustCoin, community memberships,
-- and existing feed records remain unchanged.

create extension if not exists pgcrypto;

create table if not exists public.monetization_plan_catalog (
  plan_key text primary key check (plan_key in ('professional', 'business')),
  display_name text not null,
  monthly_price_cents integer not null check (monthly_price_cents > 0),
  annual_price_cents integer not null check (annual_price_cents > 0),
  currency text not null default 'eur' check (currency = 'eur'),
  stripe_product_id text,
  stripe_monthly_price_id text,
  stripe_annual_price_id text,
  enabled boolean not null default true,
  features jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

insert into public.monetization_plan_catalog
  (plan_key, display_name, monthly_price_cents, annual_price_cents, currency, features)
values
  ('professional', 'Professional', 1900, 19000, 'eur',
    '["advanced_analytics","visitor_history","content_performance","listing_performance","promotion_tools"]'::jsonb),
  ('business', 'Business', 4900, 49000, 'eur',
    '["advanced_analytics","visitor_history","content_performance","listing_performance","business_analytics","team_analytics","promotion_tools"]'::jsonb)
on conflict (plan_key) do nothing;

create table if not exists public.monetization_customers (
  id uuid primary key default gen_random_uuid(),
  owner_type text not null check (owner_type in ('personal', 'business', 'organisation')),
  owner_id uuid not null,
  created_by uuid references auth.users(id) on delete set null,
  stripe_customer_id text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_type, owner_id),
  unique (owner_type, owner_id, stripe_customer_id)
);

create table if not exists public.monetization_subscriptions (
  id uuid primary key default gen_random_uuid(),
  owner_type text not null check (owner_type in ('personal', 'business', 'organisation')),
  owner_id uuid not null,
  created_by uuid references auth.users(id) on delete set null,
  plan_key text not null references public.monetization_plan_catalog(plan_key),
  billing_interval text not null check (billing_interval in ('month', 'year')),
  currency text not null default 'eur' check (currency = 'eur'),
  stripe_customer_id text not null,
  stripe_subscription_id text not null unique,
  stripe_price_id text not null,
  stripe_checkout_session_id text unique,
  stripe_latest_invoice_id text,
  stripe_last_payment_intent_id text,
  status text not null check (status in (
    'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due',
    'unpaid', 'canceled', 'paused'
  )),
  payment_state text not null default 'unpaid' check (payment_state in (
    'unpaid', 'paid', 'past_due', 'requires_action', 'refunded', 'disputed', 'revoked'
  )),
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  canceled_at timestamptz,
  ended_at timestamptz,
  scheduled_plan_key text references public.monetization_plan_catalog(plan_key),
  scheduled_billing_interval text check (scheduled_billing_interval in ('month', 'year')),
  scheduled_price_id text,
  scheduled_change_at timestamptz,
  stripe_schedule_id text unique,
  last_stripe_event_created_at bigint,
  last_payment_event_created_at bigint,
  livemode boolean not null default false,
  last_refund_at timestamptz,
  disputed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint monetization_subscription_customer_owner_fk
    foreign key (owner_type, owner_id, stripe_customer_id)
    references public.monetization_customers(owner_type, owner_id, stripe_customer_id)
    on delete restrict
);

create index if not exists monetization_subscriptions_owner_idx
  on public.monetization_subscriptions(owner_type, owner_id, created_at desc);
create index if not exists monetization_subscriptions_status_period_idx
  on public.monetization_subscriptions(status, current_period_end desc);
create unique index if not exists monetization_subscriptions_one_open_owner_idx
  on public.monetization_subscriptions(owner_type, owner_id)
  where status in ('incomplete', 'trialing', 'active', 'past_due', 'unpaid', 'paused');

-- All access goes through authenticated server routes and webhook handlers.
alter table public.monetization_plan_catalog enable row level security;
alter table public.monetization_customers enable row level security;
alter table public.monetization_subscriptions enable row level security;

revoke all on public.monetization_plan_catalog from public, anon, authenticated;
revoke all on public.monetization_customers from public, anon, authenticated;
revoke all on public.monetization_subscriptions from public, anon, authenticated;

grant all on public.monetization_plan_catalog to service_role;
grant all on public.monetization_customers to service_role;
grant all on public.monetization_subscriptions to service_role;
