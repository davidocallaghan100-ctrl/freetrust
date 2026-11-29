-- Serialize public ad selection and rotate eligible campaigns fairly.
-- Delivery history is the primary least-recently-served signal; the cursor
-- deterministically breaks ties when multiple campaigns have equal history.

begin;

alter table public.monetization_ad_settings
  add column if not exists last_served_campaign_id uuid
    references public.ad_campaigns(id) on delete set null;

create or replace function public.create_fair_ad_delivery(
  p_campaign_ids uuid[],
  p_slot_key uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_last_served_campaign_id uuid;
  v_campaign_id uuid;
  v_delivery_token uuid;
  v_existing_campaign_id uuid;
  v_existing_delivery_token uuid;
begin
  if p_slot_key is null then
    raise exception 'Invalid ad delivery request';
  end if;
  if coalesce(cardinality(p_campaign_ids), 0) = 0 then
    return null;
  end if;

  -- One singleton lock serializes inline and desktop placement decisions,
  -- preventing concurrent requests from repeatedly choosing the same ad.
  select s.last_served_campaign_id
    into v_last_served_campaign_id
    from public.monetization_ad_settings s
   where s.singleton_id = 1
   for update;
  if not found then
    raise exception 'Ad rotation settings are unavailable';
  end if;

  -- Preserve the delivery retry contract if a response is lost after commit.
  select d.campaign_id, d.delivery_token
    into v_existing_campaign_id, v_existing_delivery_token
    from public.ad_deliveries d
   where d.slot_key = p_slot_key
   limit 1;
  if found then
    return jsonb_build_object(
      'campaign_id', v_existing_campaign_id,
      'delivery_token', v_existing_delivery_token
    );
  end if;

  for v_campaign_id in
    select c.id
      from public.ad_campaigns c
     where c.id = any(p_campaign_ids)
       and c.status = 'active'
       and c.approved_at is not null
       and c.start_at <= now()
       and (c.end_at is null or c.end_at > now())
       and (
         c.billing_mode = 'admin_free'
         or (
           c.billing_mode = 'prepaid'
           and c.funded_balance_cents > 0
           and c.spent_cents < c.lifetime_budget_cents
           and c.cost_per_click_cents is not null
           and c.cost_per_click_cents > 0
         )
       )
     order by
       (select max(d.delivered_at)
          from public.ad_deliveries d
         where d.campaign_id = c.id) asc nulls first,
       case
         when v_last_served_campaign_id is null or c.id > v_last_served_campaign_id then 0
         else 1
       end,
       c.id
  loop
    -- Reuse existing row locks, status/budget guards, and delivery writes.
    v_delivery_token := public.create_ad_delivery(v_campaign_id, p_slot_key);
    if v_delivery_token is null then
      continue;
    end if;

    update public.monetization_ad_settings
       set last_served_campaign_id = v_campaign_id,
           updated_at = now()
     where singleton_id = 1;

    return jsonb_build_object(
      'campaign_id', v_campaign_id,
      'delivery_token', v_delivery_token
    );
  end loop;

  return null;
end;
$$;

revoke all on function public.create_fair_ad_delivery(uuid[], uuid) from public, anon, authenticated;
grant execute on function public.create_fair_ad_delivery(uuid[], uuid) to service_role;

commit;
