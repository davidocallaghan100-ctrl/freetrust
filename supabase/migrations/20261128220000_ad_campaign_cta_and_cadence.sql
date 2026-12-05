-- Persist advertiser-selected CTA labels and set paid inline-feed cadence to 10.
-- This is an additive, approval-gated migration; do not apply it implicitly.

begin;

alter table public.ad_campaigns
  add column if not exists cta_action text not null default 'learn_more';

alter table public.ad_campaigns
  drop constraint if exists ad_campaigns_cta_action_check;

alter table public.ad_campaigns
  add constraint ad_campaigns_cta_action_check
  check (cta_action in (
    'learn_more', 'sign_up', 'contact_us', 'book_now',
    'shop_now', 'get_quote', 'apply_now', 'get_directions'
  ));

alter table public.monetization_ad_settings
  alter column organic_posts_between_ads set default 10;

alter table public.monetization_ad_settings
  drop constraint if exists monetization_ad_settings_organic_posts_between_ads_check;

alter table public.monetization_ad_settings
  add constraint monetization_ad_settings_organic_posts_between_ads_check
  check (organic_posts_between_ads in (4, 5, 10));

insert into public.monetization_ad_settings(singleton_id, organic_posts_between_ads)
values (1, 10)
on conflict (singleton_id) do update
  set organic_posts_between_ads = excluded.organic_posts_between_ads,
      updated_at = now();

commit;
