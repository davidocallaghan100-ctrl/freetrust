-- Local-only additive follow-up to remove the one-public-product-per-country
-- catalogue ceiling. Per-product stock, seller, evidence, price, and checkout
-- gates remain unchanged. Do not apply without separate migration approval.
drop index if exists public.cj_supplier_one_public_product_per_country_idx;

-- Match the public catalogue's destination + created_at/id ordering so larger
-- categories can be browsed without sorting every published row.
create index if not exists cj_supplier_catalogue_public_order_idx
  on public.cj_supplier_catalogue (destination_country_code, created_at desc, id asc)
  where is_public = true and status = 'active';
