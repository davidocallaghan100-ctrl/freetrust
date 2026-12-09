-- Distinguish initial creates from rate changes so a retried create with edited details cannot become a new rate.
begin;

create or replace function public.record_admin_platform_subscription_cost_rate(
  p_subscription_id uuid,
  p_service_name text,
  p_category text,
  p_monthly_amount numeric,
  p_currency text,
  p_effective_from_month date,
  p_notes text,
  p_created_by uuid,
  p_is_initial_create boolean
) returns table (subscription_id uuid, period_id uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_subscription_id uuid := p_subscription_id;
  v_period_id uuid;
  v_active_id uuid;
  v_active_start date;
  v_normalized_notes text := nullif(btrim(coalesce(p_notes, '')), '');
begin
  if p_subscription_id is null
     or p_service_name is null or char_length(btrim(p_service_name)) not between 1 and 120
     or p_category is null or p_category not in ('infrastructure', 'developer_tools', 'ai', 'communications', 'marketing', 'payments', 'other')
     or p_monthly_amount is null or p_monthly_amount <= 0 or p_monthly_amount > 9999999999.99
     or p_currency is null or p_currency not in ('EUR', 'USD', 'GBP', 'CHF', 'CAD', 'AUD')
     or p_effective_from_month is null or extract(day from p_effective_from_month) <> 1
     or p_created_by is null
     or p_is_initial_create is null
     or (p_notes is not null and char_length(p_notes) > 500) then
    raise exception using errcode = '22023', message = 'Invalid subscription cost period or request reference';
  end if;

  -- Serialize duplicate submissions and simultaneous rate changes for this logical subscription.
  perform pg_advisory_xact_lock(hashtextextended(v_subscription_id::text, 0));

  -- A matching period is the durable idempotency record for this UUID + effective month.
  select c.id
    into v_period_id
    from public.admin_platform_subscription_costs c
   where c.subscription_id = v_subscription_id
     and c.effective_from_month = p_effective_from_month
   for update;
  if found then
    if exists (
      select 1
        from public.admin_platform_subscription_costs c
       where c.id = v_period_id
         and c.service_name = btrim(p_service_name)
         and c.category = p_category
         and c.monthly_amount = p_monthly_amount
         and c.currency = p_currency
         and c.notes is not distinct from v_normalized_notes
         and c.created_by = p_created_by
    ) then
      return query select v_subscription_id, v_period_id;
      return;
    end if;
    raise exception using errcode = '23505', message = 'A rate for this subscription and month already exists with different details';
  end if;

  if p_is_initial_create then
    if exists (
      select 1
        from public.admin_platform_subscription_costs c
       where c.subscription_id = v_subscription_id
    ) then
      raise exception using errcode = '23505', message = 'Initial create request reference already belongs to another rate';
    end if;
  else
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
    p_effective_from_month, v_normalized_notes, p_created_by
  ) returning id into v_period_id;

  return query select v_subscription_id, v_period_id;
end;
$function$;

revoke all on function public.record_admin_platform_subscription_cost_rate(uuid, text, text, numeric, text, date, text, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.record_admin_platform_subscription_cost_rate(uuid, text, text, numeric, text, date, text, uuid, boolean)
  to service_role;

commit;
