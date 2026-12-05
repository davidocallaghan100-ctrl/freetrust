-- Keep marketplace history when a member product/service is permanently
-- removed. The listing itself is deleted, but conversations, messages,
-- reviews, and order snapshots remain available. Basket rows remain transient
-- and continue to cascade from listings.

alter table public.reviews
  alter column listing_id drop not null,
  add column if not exists listing_title_snapshot text;

alter table public.conversations
  add column if not exists listing_title_snapshot text;

-- The listing DELETE trigger below detaches reviews before the parent row is
-- removed. Permit only that nested trigger update; normal review inserts and
-- edits keep the existing completed-order validation unchanged.
create or replace function public.validate_completed_order_review()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'UPDATE'
     and old.listing_id is not null
     and new.listing_id is null
     and new.listing_title_snapshot is not null
     and (to_jsonb(new) - ARRAY['listing_id', 'listing_title_snapshot'])
         = (to_jsonb(old) - ARRAY['listing_id', 'listing_title_snapshot'])
     and pg_trigger_depth() > 1 then
    return new;
  end if;

  -- Preserve historical reviews when their source order/item is removed,
  -- but do not allow a caller to manually detach a live review from proof.
  if tg_op = 'UPDATE'
     and new.order_id is null
     and new.order_item_id is null
     and (old.order_id is not null or old.order_item_id is not null) then
    if old.order_id is not null then
      perform 1 from public.orders where id = old.order_id;
    else
      perform 1 from public.order_items where id = old.order_item_id;
    end if;
    if not found then return new; end if;
    raise exception 'A completed-order review cannot be detached from its order reference';
  end if;

  if (new.order_id is null) = (new.order_item_id is null) then
    raise exception 'A review must reference exactly one completed order or basket item';
  end if;

  if new.order_id is not null then
    perform 1
      from public.orders o
      where o.id = new.order_id
        and o.status = 'completed'
        and coalesce(o.type, '') <> 'product_basket'
        and o.buyer_id = new.reviewer_id
        and o.seller_id = new.reviewee_id
        and o.listing_id = new.listing_id
        and new.target_type = 'seller';
    if not found then
      raise exception 'Reviews require a completed order bought by the reviewer for this seller and listing';
    end if;
  else
    perform 1
      from public.order_items oi
      join public.orders o on o.id = oi.order_id
     where oi.id = new.order_item_id
        and oi.buyer_id = new.reviewer_id
        and oi.seller_id = new.reviewee_id
        and oi.listing_id = new.listing_id
        and oi.delivery_status = 'completed'
        and oi.completed_at is not null
        and o.type = 'product_basket'
        and o.status in ('paid', 'completed')
        and new.target_type = 'seller';
    if not found then
      raise exception 'Reviews require a completed basket item bought by the reviewer for this seller and listing';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists reviews_require_completed_order on public.reviews;
create trigger reviews_require_completed_order
  before insert or update of reviewer_id, reviewee_id, listing_id, target_type, order_id, order_item_id
  on public.reviews
  for each row execute function public.validate_completed_order_review();

-- Constraint names can differ across the legacy and production migrations.
-- Drop every single-column FK from these tables' listing_id to listings.id,
-- regardless of its name or delete action, so an old CASCADE cannot continue
-- deleting history alongside the new SET NULL constraint.
do $$
declare
  fk record;
begin
  for fk in
    select c.conname
      from pg_constraint c
      join pg_attribute a
        on a.attrelid = c.conrelid
       and a.attname = 'listing_id'
       and not a.attisdropped
     where c.contype = 'f'
       and c.conrelid = 'public.reviews'::regclass
       and c.confrelid = 'public.listings'::regclass
       and c.conkey = array[a.attnum]::smallint[]
  loop
    execute format('alter table public.reviews drop constraint %I', fk.conname);
  end loop;

  for fk in
    select c.conname
      from pg_constraint c
      join pg_attribute a
        on a.attrelid = c.conrelid
       and a.attname = 'listing_id'
       and not a.attisdropped
     where c.contype = 'f'
       and c.conrelid = 'public.conversations'::regclass
       and c.confrelid = 'public.listings'::regclass
       and c.conkey = array[a.attnum]::smallint[]
  loop
    execute format('alter table public.conversations drop constraint %I', fk.conname);
  end loop;
end
$$;

alter table public.reviews
  add constraint reviews_listing_id_fkey
  foreign key (listing_id) references public.listings(id) on delete set null;

alter table public.conversations
  add constraint conversations_listing_id_fkey
  foreign key (listing_id) references public.listings(id) on delete set null;

create or replace function public.preserve_listing_history_before_delete()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update public.reviews
     set listing_title_snapshot = coalesce(listing_title_snapshot, old.title),
         listing_id = null
   where listing_id = old.id;

  update public.conversations
     set listing_title_snapshot = coalesce(listing_title_snapshot, old.title),
         listing_id = null
   where listing_id = old.id;

  return old;
end;
$$;

drop trigger if exists preserve_listing_history_before_delete on public.listings;
create trigger preserve_listing_history_before_delete
  before delete on public.listings
  for each row execute function public.preserve_listing_history_before_delete();

-- Runtime guard for the admin deletion API. Column presence alone is not
-- sufficient evidence that history preservation is active: both FKs and the
-- pre-delete snapshot trigger must be in place before a listing is removed.
create or replace function public.listing_history_preservation_enabled()
returns boolean
language sql
security definer
set search_path = pg_catalog, public
as $$
  select
    exists (
      select 1 from pg_attribute
       where attrelid = 'public.reviews'::regclass
         and attname = 'listing_title_snapshot'
         and not attisdropped
    )
    and exists (
      select 1 from pg_attribute
       where attrelid = 'public.conversations'::regclass
         and attname = 'listing_title_snapshot'
         and not attisdropped
    )
    and exists (
      select 1 from pg_attribute
       where attrelid = 'public.reviews'::regclass
         and attname = 'listing_id'
         and not attisdropped
         and not attnotnull
    )
    and exists (
      select 1 from pg_attribute
       where attrelid = 'public.conversations'::regclass
         and attname = 'listing_id'
         and not attisdropped
         and not attnotnull
    )
    and exists (
      select 1
        from pg_constraint c
        join pg_attribute child_key
          on child_key.attrelid = c.conrelid
         and child_key.attname = 'listing_id'
         and not child_key.attisdropped
        join pg_attribute parent_key
          on parent_key.attrelid = c.confrelid
         and parent_key.attname = 'id'
         and not parent_key.attisdropped
       where c.conname = 'reviews_listing_id_fkey'
         and c.conrelid = 'public.reviews'::regclass
         and c.confrelid = 'public.listings'::regclass
         and c.contype = 'f'
         and c.conkey = array[child_key.attnum]::smallint[]
         and c.confkey = array[parent_key.attnum]::smallint[]
         and c.confdeltype = 'n'
         and c.convalidated
    )
    and exists (
      select 1
        from pg_constraint c
        join pg_attribute child_key
          on child_key.attrelid = c.conrelid
         and child_key.attname = 'listing_id'
         and not child_key.attisdropped
        join pg_attribute parent_key
          on parent_key.attrelid = c.confrelid
         and parent_key.attname = 'id'
         and not parent_key.attisdropped
       where c.conname = 'conversations_listing_id_fkey'
         and c.conrelid = 'public.conversations'::regclass
         and c.confrelid = 'public.listings'::regclass
         and c.contype = 'f'
         and c.conkey = array[child_key.attnum]::smallint[]
         and c.confkey = array[parent_key.attnum]::smallint[]
         and c.confdeltype = 'n'
         and c.convalidated
    )
    and not exists (
      select 1
        from pg_constraint c
        join pg_attribute a
          on a.attrelid = c.conrelid
         and a.attname = 'listing_id'
         and not a.attisdropped
       where c.contype = 'f'
         and c.conrelid = 'public.reviews'::regclass
         and c.confrelid = 'public.listings'::regclass
         and c.conkey = array[a.attnum]::smallint[]
         and c.confdeltype <> 'n'
    )
    and not exists (
      select 1
        from pg_constraint c
        join pg_attribute a
          on a.attrelid = c.conrelid
         and a.attname = 'listing_id'
         and not a.attisdropped
       where c.contype = 'f'
         and c.conrelid = 'public.conversations'::regclass
         and c.confrelid = 'public.listings'::regclass
         and c.conkey = array[a.attnum]::smallint[]
         and c.confdeltype <> 'n'
    )
    and exists (
      select 1 from pg_trigger
       where tgrelid = 'public.listings'::regclass
         and tgname = 'preserve_listing_history_before_delete'
         and tgfoid = 'public.preserve_listing_history_before_delete()'::regprocedure
         and tgtype = 11 -- BEFORE ROW DELETE
         and not tgisinternal
         and tgenabled in ('O', 'A')
    )
    and exists (
      select 1
        from pg_trigger t
        where t.tgrelid = 'public.reviews'::regclass
          and t.tgname = 'reviews_require_completed_order'
          and t.tgfoid = 'public.validate_completed_order_review()'::regprocedure
          and t.tgtype = 23 -- BEFORE ROW INSERT OR UPDATE OF columns
          and (
            select count(*) = 6
              from pg_attribute a
             where a.attrelid = t.tgrelid
               and a.attname::text = any(array['reviewer_id', 'reviewee_id', 'listing_id', 'target_type', 'order_id', 'order_item_id'])
               and not a.attisdropped
               and t.tgattr::smallint[] @> array[a.attnum]::smallint[]
          )
          and not t.tgisinternal
         and t.tgenabled in ('O', 'A')
    );
$$;

revoke all on function public.listing_history_preservation_enabled() from public, anon, authenticated;
grant execute on function public.listing_history_preservation_enabled() to service_role;

notify pgrst, 'reload schema';
