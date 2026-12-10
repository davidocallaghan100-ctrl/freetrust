-- Local-only, private CJ candidate review foundation for the Republic of Ireland.
-- This migration adds no provider calls, cron jobs, catalogue imports, publication,
-- checkout, order, refund, or payment behavior. Do not apply without separate approval.

create table public.cj_catalogue_candidates (
  id uuid primary key default gen_random_uuid(),
  cj_product_id text not null
    check (cj_product_id = btrim(cj_product_id) and char_length(cj_product_id) between 1 and 120),
  cj_variant_id text not null unique
    check (cj_variant_id = btrim(cj_variant_id) and char_length(cj_variant_id) between 1 and 120),
  cj_variant_sku text
    check (cj_variant_sku is null or char_length(btrim(cj_variant_sku)) between 1 and 160),
  title text
    check (title is null or char_length(btrim(title)) between 1 and 240),
  variant_label text
    check (variant_label is null or char_length(btrim(variant_label)) between 1 and 200),
  category text not null check (category in (
    'paper_stationery',
    'home_organisation_non_electrical',
    'home_decor_non_electrical'
  )),
  destination_country_code text not null default 'IE' check (destination_country_code = 'IE'),
  status text not null default 'new' check (status in (
    'new', 'needs_evidence', 'in_review', 'ready_for_private_draft', 'rejected'
  )),
  -- Captured source data is an observation, not evidence verification or approval.
  observed_snapshot jsonb not null default '{}'::jsonb
    check (jsonb_typeof(observed_snapshot) = 'object' and octet_length(observed_snapshot::text) <= 32768),
  created_by uuid not null references auth.users(id) on delete restrict,
  updated_by uuid not null references auth.users(id) on delete restrict,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index cj_catalogue_candidates_review_idx
  on public.cj_catalogue_candidates (status, category, updated_at desc, id asc);

create table public.cj_catalogue_candidate_evidence (
  id uuid primary key default gen_random_uuid(),
  candidate_id uuid not null references public.cj_catalogue_candidates(id) on delete restrict,
  evidence_type text not null check (evidence_type in (
    'product_identity',
    'manufacturer_identity',
    'eu_responsible_person',
    'materials_and_intended_use',
    'labels_and_warnings',
    'instructions_language',
    'conformity_document',
    'variant_stock',
    'ireland_freight',
    'supplier_cost',
    'returns_arrangement',
    'seller_identity',
    'other'
  )),
  source_label text not null check (char_length(btrim(source_label)) between 2 and 160),
  source_url text check (source_url is null or source_url ~ '^https://[^[:space:]]{1,2000}$'),
  summary text not null check (char_length(btrim(summary)) between 5 and 2500),
  review_status text not null default 'unreviewed'
    check (review_status in ('unreviewed', 'verified', 'rejected', 'needs_follow_up')),
  review_notes text,
  reviewed_by uuid references auth.users(id) on delete restrict,
  reviewed_at timestamptz,
  created_by uuid not null references auth.users(id) on delete restrict,
  captured_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint cj_catalogue_candidate_evidence_review_consistency check (
    (review_status = 'unreviewed' and reviewed_by is null and reviewed_at is null and review_notes is null)
    or
    (review_status <> 'unreviewed' and reviewed_by is not null and reviewed_at is not null
      and char_length(btrim(coalesce(review_notes, ''))) between 1 and 500)
  )
);

create index cj_catalogue_candidate_evidence_candidate_idx
  on public.cj_catalogue_candidate_evidence (candidate_id, captured_at desc, id asc);

create table public.cj_catalogue_candidate_events (
  id uuid primary key default gen_random_uuid(),
  candidate_id uuid not null references public.cj_catalogue_candidates(id) on delete restrict,
  evidence_id uuid references public.cj_catalogue_candidate_evidence(id) on delete restrict,
  event_type text not null check (event_type in (
    'candidate_created', 'candidate_status_changed', 'evidence_added', 'evidence_reviewed'
  )),
  previous_status text,
  next_status text,
  reason text,
  actor_id uuid not null references auth.users(id) on delete restrict,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  occurred_at timestamptz not null default now()
);

create index cj_catalogue_candidate_events_candidate_idx
  on public.cj_catalogue_candidate_events (candidate_id, occurred_at desc, id desc);

alter table public.cj_catalogue_candidates enable row level security;
alter table public.cj_catalogue_candidate_evidence enable row level security;
alter table public.cj_catalogue_candidate_events enable row level security;

-- Reads are available only through server-side routes after the FreeTrust admin
-- allowlist check. Writes are exposed only through the atomic RPCs below.
revoke all on public.cj_catalogue_candidates from public, anon, authenticated, service_role;
revoke all on public.cj_catalogue_candidate_evidence from public, anon, authenticated, service_role;
revoke all on public.cj_catalogue_candidate_events from public, anon, authenticated, service_role;
grant select on public.cj_catalogue_candidates to service_role;
grant select on public.cj_catalogue_candidate_evidence to service_role;
grant select on public.cj_catalogue_candidate_events to service_role;

create or replace function public.create_cj_catalogue_candidate(
  p_cj_product_id text,
  p_cj_variant_id text,
  p_cj_variant_sku text,
  p_title text,
  p_variant_label text,
  p_category text,
  p_observed_snapshot jsonb,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_candidate public.cj_catalogue_candidates%rowtype;
  v_catalogue_id uuid;
begin
  if p_actor_id is null
    or p_cj_product_id is null
    or p_cj_product_id <> btrim(p_cj_product_id)
    or char_length(p_cj_product_id) not between 1 and 120
    or p_cj_variant_id is null
    or p_cj_variant_id <> btrim(p_cj_variant_id)
    or char_length(p_cj_variant_id) not between 1 and 120
    or p_category is null
    or p_category not in ('paper_stationery', 'home_organisation_non_electrical', 'home_decor_non_electrical')
    or p_observed_snapshot is null
    or jsonb_typeof(p_observed_snapshot) <> 'object'
    or octet_length(p_observed_snapshot::text) > 32768 then
    raise exception 'invalid_candidate_input' using errcode = '22023';
  end if;

  -- Do not create a second review record for a variant already in the supplier
  -- catalogue. The variant identifier remains exact/case-sensitive.
  select c.id into v_catalogue_id
  from public.cj_supplier_catalogue as c
  where c.cj_variant_id = p_cj_variant_id
  limit 1;
  if v_catalogue_id is not null then
    return jsonb_build_object('result', 'already_in_catalogue', 'catalogueId', v_catalogue_id);
  end if;

  insert into public.cj_catalogue_candidates (
    cj_product_id, cj_variant_id, cj_variant_sku, title, variant_label,
    category, observed_snapshot, created_by, updated_by
  ) values (
    p_cj_product_id, p_cj_variant_id, nullif(btrim(p_cj_variant_sku), ''),
    nullif(btrim(p_title), ''), nullif(btrim(p_variant_label), ''),
    p_category, p_observed_snapshot, p_actor_id, p_actor_id
  )
  on conflict (cj_variant_id) do nothing
  returning * into v_candidate;

  if not found then
    update public.cj_catalogue_candidates
    set last_seen_at = clock_timestamp()
    where cj_variant_id = p_cj_variant_id
    returning * into v_candidate;
    return jsonb_build_object('result', 'duplicate', 'candidate', to_jsonb(v_candidate));
  end if;

  insert into public.cj_catalogue_candidate_events (
    candidate_id, event_type, next_status, reason, actor_id, metadata
  ) values (
    v_candidate.id, 'candidate_created', 'new', 'Candidate captured for human review.', p_actor_id,
    jsonb_build_object('category', p_category, 'destinationCountryCode', 'IE')
  );

  return jsonb_build_object('result', 'created', 'candidate', to_jsonb(v_candidate));
end;
$$;

create or replace function public.review_cj_catalogue_candidate(
  p_candidate_id uuid,
  p_expected_updated_at timestamptz,
  p_next_status text,
  p_reason text,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_candidate public.cj_catalogue_candidates%rowtype;
  v_previous_status text;
  v_allowed boolean := false;
begin
  if p_actor_id is null or p_expected_updated_at is null or p_next_status is null
    or p_next_status not in ('new', 'needs_evidence', 'in_review', 'ready_for_private_draft', 'rejected')
    or char_length(btrim(coalesce(p_reason, ''))) not between 1 and 500 then
    raise exception 'invalid_candidate_review' using errcode = '22023';
  end if;

  select * into v_candidate
  from public.cj_catalogue_candidates
  where id = p_candidate_id
  for update;
  if not found then
    raise exception 'candidate_not_found' using errcode = 'P0002';
  end if;
  if v_candidate.updated_at is distinct from p_expected_updated_at then
    raise exception 'candidate_review_conflict' using errcode = '40001';
  end if;

  v_previous_status := v_candidate.status;
  v_allowed := case v_candidate.status
    when 'new' then p_next_status in ('needs_evidence', 'in_review', 'rejected')
    when 'needs_evidence' then p_next_status in ('in_review', 'rejected')
    when 'in_review' then p_next_status in ('needs_evidence', 'ready_for_private_draft', 'rejected')
    when 'ready_for_private_draft' then p_next_status in ('in_review', 'rejected')
    when 'rejected' then p_next_status = 'in_review'
    else false
  end;
  if not v_allowed then
    raise exception 'invalid_candidate_status_transition' using errcode = '22023';
  end if;

  update public.cj_catalogue_candidates
  set status = p_next_status, updated_by = p_actor_id, updated_at = clock_timestamp()
  where id = p_candidate_id
  returning * into v_candidate;

  insert into public.cj_catalogue_candidate_events (
    candidate_id, event_type, previous_status, next_status, reason, actor_id
  ) values (
    v_candidate.id, 'candidate_status_changed', v_previous_status,
    p_next_status, btrim(p_reason), p_actor_id
  );

  return jsonb_build_object('result', 'updated', 'candidate', to_jsonb(v_candidate));
end;
$$;

create or replace function public.add_cj_catalogue_candidate_evidence(
  p_candidate_id uuid,
  p_evidence_type text,
  p_source_label text,
  p_source_url text,
  p_summary text,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_candidate public.cj_catalogue_candidates%rowtype;
  v_evidence public.cj_catalogue_candidate_evidence%rowtype;
begin
  if p_actor_id is null then
    raise exception 'invalid_evidence_actor' using errcode = '22023';
  end if;
  select * into v_candidate
  from public.cj_catalogue_candidates
  where id = p_candidate_id
  for update;
  if not found then
    raise exception 'candidate_not_found' using errcode = 'P0002';
  end if;

  insert into public.cj_catalogue_candidate_evidence (
    candidate_id, evidence_type, source_label, source_url, summary, created_by
  ) values (
    p_candidate_id, p_evidence_type, btrim(p_source_label), nullif(btrim(p_source_url), ''), btrim(p_summary), p_actor_id
  ) returning * into v_evidence;

  update public.cj_catalogue_candidates
  set updated_by = p_actor_id, updated_at = clock_timestamp()
  where id = p_candidate_id;

  insert into public.cj_catalogue_candidate_events (
    candidate_id, evidence_id, event_type, reason, actor_id,
    metadata
  ) values (
    p_candidate_id, v_evidence.id, 'evidence_added', 'Evidence captured; reviewer status remains unreviewed.', p_actor_id,
    jsonb_build_object('evidenceType', p_evidence_type)
  );

  return jsonb_build_object('result', 'created', 'evidence', to_jsonb(v_evidence));
end;
$$;

create or replace function public.review_cj_catalogue_candidate_evidence(
  p_candidate_id uuid,
  p_evidence_id uuid,
  p_expected_updated_at timestamptz,
  p_review_status text,
  p_reason text,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_candidate public.cj_catalogue_candidates%rowtype;
  v_evidence public.cj_catalogue_candidate_evidence%rowtype;
  v_previous_status text;
begin
  if p_actor_id is null or p_expected_updated_at is null or p_review_status is null
    or p_review_status not in ('verified', 'rejected', 'needs_follow_up')
    or char_length(btrim(coalesce(p_reason, ''))) not between 1 and 500 then
    raise exception 'invalid_evidence_review' using errcode = '22023';
  end if;

  select * into v_candidate
  from public.cj_catalogue_candidates
  where id = p_candidate_id
  for update;
  if not found then
    raise exception 'candidate_not_found' using errcode = 'P0002';
  end if;
  select * into v_evidence
  from public.cj_catalogue_candidate_evidence
  where id = p_evidence_id and candidate_id = p_candidate_id
  for update;
  if not found then
    raise exception 'evidence_not_found' using errcode = 'P0002';
  end if;
  if v_evidence.updated_at is distinct from p_expected_updated_at then
    raise exception 'evidence_review_conflict' using errcode = '40001';
  end if;
  if v_evidence.review_status = p_review_status then
    raise exception 'evidence_review_unchanged' using errcode = '22023';
  end if;

  v_previous_status := v_evidence.review_status;
  update public.cj_catalogue_candidate_evidence
  set review_status = p_review_status,
      review_notes = btrim(p_reason),
      reviewed_by = p_actor_id,
      reviewed_at = clock_timestamp(),
      updated_at = clock_timestamp()
  where id = p_evidence_id
  returning * into v_evidence;

  update public.cj_catalogue_candidates
  set updated_by = p_actor_id, updated_at = clock_timestamp()
  where id = p_candidate_id;

  insert into public.cj_catalogue_candidate_events (
    candidate_id, evidence_id, event_type, previous_status, next_status, reason, actor_id
  ) values (
    p_candidate_id, p_evidence_id, 'evidence_reviewed', v_previous_status, p_review_status,
    btrim(p_reason), p_actor_id
  );

  return jsonb_build_object('result', 'updated', 'evidence', to_jsonb(v_evidence));
end;
$$;

revoke all on function public.create_cj_catalogue_candidate(text, text, text, text, text, text, jsonb, uuid)
  from public, anon, authenticated;
revoke all on function public.review_cj_catalogue_candidate(uuid, timestamptz, text, text, uuid)
  from public, anon, authenticated;
revoke all on function public.add_cj_catalogue_candidate_evidence(uuid, text, text, text, text, uuid)
  from public, anon, authenticated;
revoke all on function public.review_cj_catalogue_candidate_evidence(uuid, uuid, timestamptz, text, text, uuid)
  from public, anon, authenticated;

grant execute on function public.create_cj_catalogue_candidate(text, text, text, text, text, text, jsonb, uuid)
  to service_role;
grant execute on function public.review_cj_catalogue_candidate(uuid, timestamptz, text, text, uuid)
  to service_role;
grant execute on function public.add_cj_catalogue_candidate_evidence(uuid, text, text, text, text, uuid)
  to service_role;
grant execute on function public.review_cj_catalogue_candidate_evidence(uuid, uuid, timestamptz, text, text, uuid)
  to service_role;

comment on table public.cj_catalogue_candidates is
  'Private Ireland-only CJ candidate review queue. Observed source snapshots are unverified and never publishable by themselves.';
comment on table public.cj_catalogue_candidate_evidence is
  'Admin-captured source references and reviewer states; no record automatically satisfies legal, tax, returns, pricing, or publication gates.';
comment on table public.cj_catalogue_candidate_events is
  'Append-only admin audit events for candidate and evidence changes. No public or commerce state is represented.';
