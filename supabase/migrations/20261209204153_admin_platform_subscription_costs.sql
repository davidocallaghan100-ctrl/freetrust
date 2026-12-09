-- David-entered recurring subscription run-rate periods for the private Admin dashboard.
-- These are owner-entered estimates, not evidence of paid invoices or audited expenses.
begin;

create table public.admin_platform_subscription_costs (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null default gen_random_uuid(),
  service_name text not null check (char_length(btrim(service_name)) between 1 and 120),
  category text not null check (category in (
    'infrastructure', 'developer_tools', 'ai', 'communications', 'marketing', 'payments', 'other'
  )),
  monthly_amount numeric(12, 2) not null check (monthly_amount > 0 and monthly_amount <= 9999999999.99),
  currency text not null check (currency in ('EUR', 'USD', 'GBP', 'CHF', 'CAD', 'AUD')),
  effective_from_month date not null check (extract(day from effective_from_month) = 1),
  effective_to_month date check (
    effective_to_month is null
    or (extract(day from effective_to_month) = 1 and effective_to_month >= effective_from_month)
  ),
  notes text check (notes is null or char_length(notes) <= 500),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint admin_platform_subscription_costs_period_start_unique unique (subscription_id, effective_from_month)
);

create unique index admin_platform_subscription_costs_one_open_period_idx
  on public.admin_platform_subscription_costs (subscription_id)
  where effective_to_month is null;

create index admin_platform_subscription_costs_history_idx
  on public.admin_platform_subscription_costs (subscription_id, effective_from_month desc);

create index admin_platform_subscription_costs_month_lookup_idx
  on public.admin_platform_subscription_costs (effective_from_month, effective_to_month, currency);

alter table public.admin_platform_subscription_costs enable row level security;
revoke all on public.admin_platform_subscription_costs from public, anon, authenticated;
grant all on public.admin_platform_subscription_costs to service_role;

comment on table public.admin_platform_subscription_costs is
  'Private owner-entered recurring subscription run-rate periods; not invoice-confirmed or audited expenses.';
comment on column public.admin_platform_subscription_costs.effective_to_month is
  'Inclusive calendar month. Null means this rate period has not been ended or superseded.';

create or replace function public.record_admin_platform_subscription_cost_rate(
  p_subscription_id uuid,
  p_service_name text,
  p_category text,
  p_monthly_amount numeric,
  p_currency text,
  p_effective_from_month date,
  p_notes text,
  p_created_by uuid
) returns table (subscription_id uuid, period_id uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_subscription_id uuid := coalesce(p_subscription_id, gen_random_uuid());
  v_active_id uuid;
  v_active_start date;
  v_period_id uuid;
begin
  if p_service_name is null or char_length(btrim(p_service_name)) not between 1 and 120
     or p_category not in ('infrastructure', 'developer_tools', 'ai', 'communications', 'marketing', 'payments', 'other')
     or p_monthly_amount is null or p_monthly_amount <= 0 or p_monthly_amount > 9999999999.99
     or p_currency not in ('EUR', 'USD', 'GBP', 'CHF', 'CAD', 'AUD')
     or p_effective_from_month is null or extract(day from p_effective_from_month) <> 1
     or p_created_by is null
     or (p_notes is not null and char_length(p_notes) > 500) then
    raise exception using errcode = '22023', message = 'Invalid subscription cost period';
  end if;

  if p_subscription_id is not null then
    select c.id, c.effective_from_month
      into v_active_id, v_active_start
      from public.admin_platform_subscription_costs c
     where c.subscription_id = v_subscription_id
       and c.effective_to_month is null
     for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'Active subscription period not found';
    end if;
    if p_effective_from_month <= v_active_start then
      raise exception using errcode = '22023', message = 'New rate must start after the existing rate';
    end if;

    update public.admin_platform_subscription_costs
       set effective_to_month = (p_effective_from_month - interval '1 month')::date,
           updated_at = now()
     where id = v_active_id;
  end if;

  insert into public.admin_platform_subscription_costs (
    subscription_id, service_name, category, monthly_amount, currency,
    effective_from_month, notes, created_by
  ) values (
    v_subscription_id, btrim(p_service_name), p_category, p_monthly_amount, p_currency,
    p_effective_from_month, nullif(btrim(coalesce(p_notes, '')), ''), p_created_by
  ) returning id into v_period_id;

  return query select v_subscription_id, v_period_id;
end;
$function$;

create or replace function public.end_admin_platform_subscription_cost(
  p_subscription_id uuid,
  p_effective_to_month date
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_active_id uuid;
  v_active_start date;
begin
  if p_subscription_id is null or p_effective_to_month is null
     or extract(day from p_effective_to_month) <> 1 then
    raise exception using errcode = '22023', message = 'Invalid subscription end month';
  end if;

  select c.id, c.effective_from_month
    into v_active_id, v_active_start
    from public.admin_platform_subscription_costs c
   where c.subscription_id = p_subscription_id
     and c.effective_to_month is null
   for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Active subscription period not found';
  end if;
  if p_effective_to_month < v_active_start then
    raise exception using errcode = '22023', message = 'End month precedes the active rate';
  end if;

  update public.admin_platform_subscription_costs
     set effective_to_month = p_effective_to_month,
         updated_at = now()
   where id = v_active_id;
  return v_active_id;
end;
$function$;

revoke all on function public.record_admin_platform_subscription_cost_rate(uuid, text, text, numeric, text, date, text, uuid)
  from public, anon, authenticated;
grant execute on function public.record_admin_platform_subscription_cost_rate(uuid, text, text, numeric, text, date, text, uuid)
  to service_role;

revoke all on function public.end_admin_platform_subscription_cost(uuid, date)
  from public, anon, authenticated;
grant execute on function public.end_admin_platform_subscription_cost(uuid, date)
  to service_role;

commit;
