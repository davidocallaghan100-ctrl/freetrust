-- Production indexes were built with CREATE INDEX CONCURRENTLY before this
-- migration was registered. This idempotent form can be recorded through the
-- normal transactional migration runner without rebuilding those indexes.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

CREATE INDEX IF NOT EXISTS idx_ext_prod_serpapi_title_trgm
  ON public.external_product_listings USING gin (title extensions.gin_trgm_ops)
  WHERE source = 'serpapi';

CREATE INDEX IF NOT EXISTS idx_ext_prod_serpapi_retailer_trgm
  ON public.external_product_listings USING gin (retailer_name extensions.gin_trgm_ops)
  WHERE source = 'serpapi';

CREATE INDEX IF NOT EXISTS idx_ext_prod_serpapi_category_trgm
  ON public.external_product_listings USING gin (category extensions.gin_trgm_ops)
  WHERE source = 'serpapi';

CREATE INDEX IF NOT EXISTS idx_ext_prod_serpapi_subcategory_trgm
  ON public.external_product_listings USING gin (subcategory extensions.gin_trgm_ops)
  WHERE source = 'serpapi';
