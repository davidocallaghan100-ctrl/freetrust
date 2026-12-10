-- Isolate FreeTrust account subscriptions by Stripe test/live mode.
-- This migration deliberately refuses to guess the mode of existing billing
-- rows. If any rows exist, review and write an explicit backfill before use.

do $$
begin
  if exists (select 1 from public.monetization_customers)
     or exists (select 1 from public.monetization_checkout_intents)
     or exists (select 1 from public.monetization_subscriptions)
     or exists (select 1 from public.monetization_payments) then
    raise exception using
      errcode = '55000',
      message = 'Monetization livemode isolation requires an explicit reviewed backfill because billing rows already exist';
  end if;
end;
$$;

alter table public.monetization_customers
  add column if not exists livemode boolean;
alter table public.monetization_customers
  alter column livemode set not null;

alter table public.monetization_checkout_intents
  add column if not exists livemode boolean;
alter table public.monetization_checkout_intents
  alter column livemode set not null;

-- All mode-bearing records must supply livemode explicitly; a silent default
-- can otherwise misclassify a live record as test (or vice versa).
alter table public.monetization_subscriptions
  alter column livemode drop default;
alter table public.monetization_payments
  alter column livemode drop default;

alter table public.monetization_subscriptions
  drop constraint if exists monetization_subscription_customer_owner_fk;
alter table public.monetization_checkout_intents
  drop constraint if exists monetization_checkout_intent_customer_owner_fk;

-- Replace only the pre-isolation Stripe/owner unique keys on these tables.
do $$
declare
  v_constraint record;
  v_columns text[];
begin
  for v_constraint in
    select conrelid, conname, conkey from pg_constraint
    where contype = 'u'
      and conrelid in (
        'public.monetization_customers'::regclass,
        'public.monetization_subscriptions'::regclass,
        'public.monetization_checkout_intents'::regclass,
        'public.monetization_payments'::regclass
      )
  loop
    select array_agg(att.attname::text order by key.ordinality)
      into v_columns
      from unnest(v_constraint.conkey) with ordinality as key(attnum, ordinality)
      join pg_attribute att
        on att.attrelid = v_constraint.conrelid
       and att.attnum = key.attnum;

    if (
      v_constraint.conrelid = 'public.monetization_customers'::regclass
      and v_columns in (
        array['stripe_customer_id']::text[],
        array['owner_type', 'owner_id']::text[],
        array['owner_type', 'owner_id', 'stripe_customer_id']::text[]
      )
    ) or (
      v_constraint.conrelid = 'public.monetization_subscriptions'::regclass
      and v_columns in (
        array['stripe_subscription_id']::text[],
        array['stripe_checkout_session_id']::text[],
        array['stripe_schedule_id']::text[]
      )
    ) or (
      v_constraint.conrelid = 'public.monetization_checkout_intents'::regclass
      and v_columns = array['stripe_checkout_session_id']::text[]
    ) or (
      v_constraint.conrelid = 'public.monetization_payments'::regclass
      and v_columns in (
        array['stripe_invoice_id']::text[],
        array['stripe_payment_intent_id']::text[]
      )
    ) then
      execute format(
        'alter table %s drop constraint %I',
        v_constraint.conrelid::regclass,
        v_constraint.conname
      );
    end if;
  end loop;
end;
$$;

alter table public.monetization_customers
  add constraint monetization_customers_owner_mode_key
    unique (owner_type, owner_id, livemode),
  add constraint monetization_customers_stripe_customer_mode_key
    unique (stripe_customer_id, livemode),
  add constraint monetization_customers_owner_customer_mode_key
    unique (owner_type, owner_id, stripe_customer_id, livemode);

alter table public.monetization_subscriptions
  add constraint monetization_subscriptions_stripe_subscription_mode_key
    unique (stripe_subscription_id, livemode),
  add constraint monetization_subscriptions_checkout_session_mode_key
    unique (stripe_checkout_session_id, livemode),
  add constraint monetization_subscriptions_schedule_mode_key
    unique (stripe_schedule_id, livemode),
  add constraint monetization_subscription_customer_owner_mode_fk
    foreign key (owner_type, owner_id, stripe_customer_id, livemode)
    references public.monetization_customers(owner_type, owner_id, stripe_customer_id, livemode)
    on delete restrict;

alter table public.monetization_checkout_intents
  add constraint monetization_checkout_intents_session_mode_key
    unique (stripe_checkout_session_id, livemode),
  add constraint monetization_checkout_intent_customer_owner_mode_fk
    foreign key (owner_type, owner_id, stripe_customer_id, livemode)
    references public.monetization_customers(owner_type, owner_id, stripe_customer_id, livemode)
    on delete restrict;

alter table public.monetization_payments
  add constraint monetization_payments_invoice_mode_key
    unique (stripe_invoice_id, livemode),
  add constraint monetization_payments_payment_intent_mode_key
    unique (stripe_payment_intent_id, livemode),
  add constraint monetization_payments_subscription_mode_fk
    foreign key (stripe_subscription_id, livemode)
    references public.monetization_subscriptions(stripe_subscription_id, livemode)
    on delete restrict;

create unique index monetization_payments_charge_mode_idx
  on public.monetization_payments(stripe_charge_id, livemode)
  where stripe_charge_id is not null;
create unique index monetization_payments_dispute_mode_idx
  on public.monetization_payments(stripe_dispute_id, livemode)
  where stripe_dispute_id is not null;

drop index if exists public.monetization_subscriptions_one_open_owner_idx;
create unique index monetization_subscriptions_one_open_owner_mode_idx
  on public.monetization_subscriptions(owner_type, owner_id, livemode)
  where status in ('incomplete', 'trialing', 'active', 'past_due', 'unpaid', 'paused');

drop index if exists public.monetization_checkout_one_pending_per_owner_idx;
create unique index monetization_checkout_one_pending_owner_mode_idx
  on public.monetization_checkout_intents(owner_type, owner_id, livemode)
  where status = 'pending';

create index monetization_subscriptions_owner_mode_idx
  on public.monetization_subscriptions(owner_type, owner_id, livemode, created_at desc);
create index monetization_checkout_intents_owner_mode_idx
  on public.monetization_checkout_intents(owner_type, owner_id, livemode, status, created_at desc);
create index monetization_payments_owner_mode_created_idx
  on public.monetization_payments(owner_type, owner_id, livemode, created_at desc);
create index monetization_payments_subscription_mode_created_idx
  on public.monetization_payments(stripe_subscription_id, livemode, created_at desc);
