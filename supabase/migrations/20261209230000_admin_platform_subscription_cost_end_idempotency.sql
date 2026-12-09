-- Make repeated end requests return success for the already-ended inclusive month.
-- Use the same subscription advisory lock as rate changes to serialize history edits.
begin;

create or replace function public.end_admin_platform_subscription_cost(
  p_subscription_id uuid,
  p_effective_to_month date
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_ended_id uuid;
  v_active_id uuid;
  v_active_start date;
begin
  if p_subscription_id is null or p_effective_to_month is null
     or extract(day from p_effective_to_month) <> 1 then
    raise exception using errcode = '22023', message = 'Invalid subscription end month';
  end if;

  -- Serialize end retries with rate changes for this logical subscription.
  perform pg_advisory_xact_lock(hashtextextended(p_subscription_id::text, 0));

  -- The exact inclusive end month is the durable idempotency key for this action.
  select c.id
    into v_ended_id
    from public.admin_platform_subscription_costs c
   where c.subscription_id = p_subscription_id
     and c.effective_to_month = p_effective_to_month
   order by c.effective_from_month desc
   limit 1
   for update;
  if found then
    return v_ended_id;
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

revoke all on function public.end_admin_platform_subscription_cost(uuid, date)
  from public, anon, authenticated;
grant execute on function public.end_admin_platform_subscription_cost(uuid, date)
  to service_role;

commit;
