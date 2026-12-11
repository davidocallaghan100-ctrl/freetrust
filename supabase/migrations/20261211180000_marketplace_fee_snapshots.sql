-- Durable, order-scoped marketplace fee snapshots for the versioned standard
-- 5% buyer + 5% seller policy. Legacy rows remain NULL and retain their terms.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS item_subtotal_cents integer,
  ADD COLUMN IF NOT EXISTS buyer_fee_cents integer,
  ADD COLUMN IF NOT EXISTS seller_fee_cents integer,
  ADD COLUMN IF NOT EXISTS seller_payout_cents integer,
  ADD COLUMN IF NOT EXISTS buyer_fee_rate_bps integer,
  ADD COLUMN IF NOT EXISTS seller_fee_rate_bps integer,
  ADD COLUMN IF NOT EXISTS fee_policy_version text;

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS seller_fee_cents integer,
  ADD COLUMN IF NOT EXISTS buyer_fee_rate_bps integer,
  ADD COLUMN IF NOT EXISTS seller_fee_rate_bps integer,
  ADD COLUMN IF NOT EXISTS fee_policy_version text;

DO $marketplace_fee_snapshot_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.orders'::regclass
       AND conname = 'orders_marketplace_fee_snapshot_check'
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_marketplace_fee_snapshot_check CHECK (
        (
          item_subtotal_cents IS NULL AND buyer_fee_cents IS NULL
          AND seller_fee_cents IS NULL AND seller_payout_cents IS NULL
          AND buyer_fee_rate_bps IS NULL AND seller_fee_rate_bps IS NULL
          AND fee_policy_version IS NULL
        ) OR (
          item_subtotal_cents IS NOT NULL AND item_subtotal_cents > 0
          AND buyer_fee_cents IS NOT NULL AND buyer_fee_cents >= 0
          AND seller_fee_cents IS NOT NULL AND seller_fee_cents >= 0
          AND seller_payout_cents IS NOT NULL AND seller_payout_cents >= 0
          AND buyer_fee_rate_bps IS NOT NULL AND buyer_fee_rate_bps = 500
          AND seller_fee_rate_bps IS NOT NULL AND seller_fee_rate_bps = 500
          AND fee_policy_version IS NOT NULL AND fee_policy_version = 'marketplace-fixed-5x5-v1'
          AND type IS NOT NULL
           AND type IN ('product', 'service', 'gig', 'custom', 'product_basket')
          AND buyer_fee_cents::bigint = round(item_subtotal_cents::numeric * buyer_fee_rate_bps::numeric / 10000)::bigint
          AND seller_fee_cents <= item_subtotal_cents
          AND seller_payout_cents::bigint = item_subtotal_cents::bigint - seller_fee_cents::bigint
          AND payment_amount_cents IS NOT NULL
          AND payment_amount_cents::bigint = item_subtotal_cents::bigint + buyer_fee_cents::bigint
          AND (
            type = 'product_basket'
            OR seller_fee_cents::bigint = round(item_subtotal_cents::numeric * seller_fee_rate_bps::numeric / 10000)::bigint
          )
        )
      ) NOT VALID;
  END IF;
  ALTER TABLE public.orders VALIDATE CONSTRAINT orders_marketplace_fee_snapshot_check;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.order_items'::regclass
       AND conname = 'order_items_marketplace_fee_snapshot_check'
  ) THEN
    ALTER TABLE public.order_items
      ADD CONSTRAINT order_items_marketplace_fee_snapshot_check CHECK (
        (
          seller_fee_cents IS NULL AND buyer_fee_rate_bps IS NULL
          AND seller_fee_rate_bps IS NULL AND fee_policy_version IS NULL
        ) OR (
          seller_fee_cents IS NOT NULL AND seller_fee_cents >= 0
          AND buyer_fee_cents IS NOT NULL AND buyer_fee_cents >= 0
          AND subtotal_cents IS NOT NULL AND subtotal_cents > 0
          AND platform_fee_cents IS NOT NULL AND platform_fee_cents >= 0
          AND seller_payout_cents IS NOT NULL AND seller_payout_cents >= 0
          AND buyer_fee_rate_bps IS NOT NULL AND buyer_fee_rate_bps = 500
          AND seller_fee_rate_bps IS NOT NULL AND seller_fee_rate_bps = 500
          AND fee_policy_version IS NOT NULL AND fee_policy_version = 'marketplace-fixed-5x5-v1'
          AND seller_fee_cents = platform_fee_cents
          AND seller_fee_cents <= subtotal_cents
          AND seller_payout_cents::bigint = subtotal_cents::bigint - seller_fee_cents::bigint
          AND seller_fee_cents::bigint = round(subtotal_cents::numeric * seller_fee_rate_bps::numeric / 10000)::bigint
        )
      ) NOT VALID;
  END IF;
  ALTER TABLE public.order_items VALIDATE CONSTRAINT order_items_marketplace_fee_snapshot_check;
END
$marketplace_fee_snapshot_constraints$;

COMMENT ON COLUMN public.orders.fee_policy_version IS
  'Version identifier for the immutable buyer/seller marketplace fee snapshot; NULL preserves legacy order terms.';
COMMENT ON COLUMN public.order_items.seller_fee_cents IS
  'Seller fee snapshot for this basket item; platform_fee_cents remains the legacy compatibility alias.';
COMMENT ON COLUMN public.order_items.fee_policy_version IS
  'Version identifier for this basket item fee snapshot; NULL preserves legacy order terms.';
