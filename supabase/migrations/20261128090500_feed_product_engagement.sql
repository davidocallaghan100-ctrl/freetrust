-- Extend the existing virtual listing-backed feed engagement tables to
-- support physical/digital product cards. Listings remain in `listings`;
-- no duplicate rows are inserted into `feed_posts`.

alter table public.feed_item_reactions
  drop constraint if exists feed_item_reactions_item_type_check;

alter table public.feed_item_reactions
  add constraint feed_item_reactions_item_type_check
  check (item_type in ('article', 'service', 'product'));

alter table public.feed_item_comments
  drop constraint if exists feed_item_comments_item_type_check;

alter table public.feed_item_comments
  add constraint feed_item_comments_item_type_check
  check (item_type in ('article', 'service', 'product'));
