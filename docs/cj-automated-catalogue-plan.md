# CJ Automated Catalogue Discovery and Review Plan

**Status:** Updated 2026-12-01. David approved the D7 category scope, bounded D8 preparation scope, and local candidate queue/evidence/deduplication/admin-review code, tests, and migration drafting. The queue UI and APIs are integrated locally in the existing CJ admin; the root offline `npm run test:cj` suite passes 109/109. A read-only follow-up in this continuation found the candidate-review tables absent from Production (the existing CJ catalogue/order tables are empty), and present on non-Production branch `viyvivnhpagbxfthkvep` with migration ledger version `20261130202034` and zero candidate/evidence/event/catalogue/order records; that branch reports `MIGRATIONS_FAILED`. CJ cron routes are not scheduled. No CJ/provider request, migration application, deployment, publication, or commercial action was performed; the database checks do not verify the authenticated UI workflow.
**Verification (2026-12-01):** `npm run test:cj` — 109 passed, 0 failed; `npm run test:developer-api` — 5 passed, 0 failed; `npx tsc --noEmit` — exit 0; `npm run lint` — exit 0 with 163 warnings and 0 errors. `git diff --check` and no-index whitespace checks for the three touched untracked files are clean. No Next production build or authenticated browser walkthrough was run because no safe non-Production runtime was verified.

## D3 limits and test environment update (2026-12-02)

- The recommended starting envelope remains **proposal only**: one serial page-1 discovery run per approved category per day (`size=20`), enrich at most 10 new deduplicated candidates/category/day, stop at 15 unresolved private candidates/category, refresh private candidates no more than daily, target public evidence every 4 hours and fail closed after 6 hours, and share a persistent account-wide limiter of 0.5 requests/second with one in-flight CJ request. Workload-model points caps: 4,500/day/category (6,000 with an extra variant call), 9,000/day for two categories, and 13,500/day for three; add separate-variant stress caps 12,000/17,500 for two/three categories. None is approved or verified against the CJ account's available points/tier/shared use. The 5-orders/30-days pilot ceiling is also provisional. See [`cj-d3-operating-limits-decision-brief.md`](./cj-d3-operating-limits-decision-brief.md).
- The 10–15 products/category figure is a long-term catalogue capacity target, not a daily discovery quota. The current one-public-product-per-country index still blocks multi-item public scale until its separate migration is reviewed and approved.
- `freetrust-test` (`hgxjmcgomekffsuzgtbs`) remains the preferred isolated database target, but it is not ready: the schema was empty and the first ordered migration failed/rolled back because `public.profiles` was absent. A schema-only baseline matching the reviewed release source and strict TLS verification with the project CA are prerequisites. The prior test-only TLS bypass is withdrawn. Do not use the Production-backed Vercel Preview or the `MIGRATIONS_FAILED` branch `viyvivnhpagbxfthkvep` for authenticated testing. No migration or database query was performed for this update.
**Prepared:** 2026-11-28; approval status updated 2026-11-30
**Scope:** Republic of Ireland CJ physical-product pilot; scheduled discovery, factual verification, private draft preparation, and human review.

## Decision boundary

- D1 remains the approved market boundary: Republic of Ireland only, excluding Northern Ireland and all other destinations; one product and one variant selected only after evidence review. Ireland is the only initially enabled market.
- **D7 and the bounded D8 preparation scope were approved on 2026-11-30.** Approved candidate categories are paper stationery, non-electrical home organisation, and non-electrical decorative home accessories. Exclude children’s/toy products, electrical/battery items, food/food-contact, cosmetics, supplements, medical/health products, PPE, chemicals/cleaners, textiles/clothing, jewellery, and unclear or safety-critical items. D2–D6 and D3 operating limits remain open.
- D2 working direction is now agreed: at least 20% gross margin, customer-paid delivery revenue and its matching cost included, verified seller-collected tax excluded from the sales basis, and Stripe fees tracked separately from gross margin. D2 remains open pending verified candidate figures and accountant review of the final formula.
- The approved D8 scope is bounded candidate discovery, factual refresh/evidence capture, deduplication, private-draft preparation, and admin review in D7 categories. It does not approve automatic gate decisions, publication/restoration, checkout, customer charges, supplier orders/payments, refunds, or wallet top-ups. Jobs stay disabled by default; the separate D3 cadence/limits remain unapproved.
- Local code, focused tests, and a migration draft for the private queue/evidence/deduplication/review foundation are authorized. CJ/provider requests, migration application, deployment, and any live/public/commercial action remain separately gated. The 2026-11-28 source audit itself made no provider calls or production changes.
- A successful automated check is evidence for a human decision, not legal/accounting advice, product approval, or publication authorization. Discovery, draft creation, product approvals, publication, and live sales are distinct steps.

## What exists in the local source

| Capability | Current behavior | Source |
|---|---|---|
| Manual supplier discovery | The David-only admin route searches CJ by keyword and filters current search results to on-sale products reporting verified inventory. Search-card inventory is aggregate; it is not Ireland-specific variant stock. | [`app/api/admin/cj-catalogue/route.ts`](../app/api/admin/cj-catalogue/route.ts), [`lib/fulfillment/cj-client.ts`](../lib/fulfillment/cj-client.ts) |
| Exact product/variant inspection | Admin can fetch product details and verified inventory, including variant identifiers/SKUs and stock by warehouse country. | [`app/api/admin/cj-catalogue/route.ts`](../app/api/admin/cj-catalogue/route.ts) |
| Ireland freight estimate | An admin-selected variant, source country, quantity, product specifications, and optional Eircode are used for a read-only CJ freight estimate to `IE`. It is an estimate, not a stock reservation or order. | [`app/api/admin/cj-catalogue/route.ts`](../app/api/admin/cj-catalogue/route.ts), [`app/admin/cj-catalogue/CjCatalogueClient.tsx`](../app/admin/cj-catalogue/CjCatalogueClient.tsx) |
| Private draft import | The admin explicitly selects one variant and freight option. The import route re-fetches product details, stock, and freight, then upserts one row by CJ variant ID with `status='draft'` and `is_public=false`. | [`app/api/admin/cj-catalogue/import/route.ts`](../app/api/admin/cj-catalogue/import/route.ts), [`lib/fulfillment/cj-catalogue.ts`](../lib/fulfillment/cj-catalogue.ts) |
| Saved-catalogue refresh handler (not scheduled) | `/api/cron/cj-catalogue-sync` is guarded by the cron bearer secret, exact `CJ_CATALOGUE_SYNC_ENABLED=true`, and `CJ_API_KEY`; each invocation selects at most one oldest-updated, non-archived saved row. It refreshes an existing catalogue entry; it does not discover products. Current `vercel.json` has no CJ cron schedule, and runtime environment values were not inspected. | [`vercel.json`](../vercel.json), [`app/api/cron/cj-catalogue-sync/route.ts`](../app/api/cron/cj-catalogue-sync/route.ts), [`lib/fulfillment/cj-catalogue-sync.ts`](../lib/fulfillment/cj-catalogue-sync.ts) |
| Catalogue/public-read gates | The base schema stores one row per unique CJ variant and includes draft/active/paused/archived state, approval booleans, supplier facts, and inventory/shipping timestamps. Public reads require an active, explicitly public Ireland row and fresh stock/shipping evidence (six-hour maximum age), as well as additional seller, pricing, disclosure, and product-evidence gates. | [`supabase/migrations/20261124002058_cj_supplier_catalogue.sql`](../supabase/migrations/20261124002058_cj_supplier_catalogue.sql), [`lib/fulfillment/cj-catalogue.ts`](../lib/fulfillment/cj-catalogue.ts) |
| Evidence parsers | Product compliance and returns evidence can be parsed and checked for required fields and reviewer records; these checks establish completeness, not that the evidence is true or that a product complies. | [`lib/fulfillment/cj-compliance.ts`](../lib/fulfillment/cj-compliance.ts) |

The base catalogue migration says it was applied to Production; the follow-up read-only query confirmed the base catalogue and order tables exist but contain no rows. The candidate-review tables and migration are absent from Production. The local-only catalogue-scale migration removes a one-public-product-per-country index and explicitly requires separate migration approval; it was not applied or assessed as a prerequisite for this plan.

## Remaining gaps outside the approved local queue foundation

1. **No scheduled discovery or approved query registry.** D7 categories are now approved, but search keywords, supplier taxonomy mapping, provider cadence, account-wide budgets, and discovery execution remain outside the local queue foundation.
2. **No production candidate population or scheduled review history.** The local foundation is being added as separate candidate/evidence/event records. It does not populate candidates, call CJ, run jobs, create catalogue rows, or write to production until separately authorized.
3. **Automatic restoration conflicted with human approval.** The former sync path could reactivate and republish a stock-paused public row after stock returned. Local source now clears legacy restoration markers and leaves paused/private state unchanged; no positive-stock sync publishes or restores a product. A supplier-detail/inventory request failure now also withdraws an active public row immediately while preserving last-known stock and check timestamps; an unknown response is not recorded as verified zero. Both behaviors have mocked regression coverage, but remain local and undeployed.
4. **No-IOSS was incorrectly mapped to tax approval on draft import.** The importer formerly set `tax_policy_approved=true` from the global no-IOSS direction. Local source now stores `false` for tax approval and all other independent review flags on private draft import. This is covered by a mocked importer regression, but remains uncommitted and undeployed; D6 remains open.
5. **Price/cost refresh is provisional.** Current sync can derive a landed-cost estimate from supplier cost, freight, and a stored USD-to-EUR rate, and checks a legacy fixed supplier-payment cap. That is not an approved D2 cost calculation, verified wallet FX treatment, or D5 wallet approval. Local sync preserves a human-approved retail price; if fresh costs invalidate the margin it withdraws the public row for review instead of silently raising the price. D2 and D5 remain open, so automated price approval is not authorized.
6. **Freshness and errors are not field-level operational history.** Public reads have a six-hour stock/shipping freshness bound. Product/inventory request failures now withdraw public visibility and preserve prior facts/timestamps, but errors are still represented by a row-level `last_sync_error_code`, not per-field source/error history. The proposed workflow needs distinct checked-at/source/error status per evidence field and must fail closed when required evidence is stale or unknown.
7. **Rate limiting is isolate-local.** The CJ client serializes calls at roughly 1.1 seconds per process instance and uses a 15-second timeout. Serverless instances do not share this limiter; there is no global quota budget or general retry policy. CJ's public QPS and points documentation was checked on 2026-11-28, but the account's user tier, current points telemetry, egress-IP behavior, and exact future endpoint mix remain unverified. D3 has a proposal-only cadence, request-pacing, and points budget in [`cj-d3-operating-limits-decision-brief.md`](./cj-d3-operating-limits-decision-brief.md); nothing is approved or tested against CJ.
8. **Oversight is manual and owner-only.** The existing admin page supports supplier search, inspect, quote, private-draft import, candidate capture, queue filtering, evidence capture/review, candidate status changes, and audit history. Candidate review APIs recheck the admin allowlist and use no CJ client. Candidate search, product inspection, freight quotes, and import remain manual/provider-connected actions; no automated discovery runs. The queue has an honest empty state and no seeded records. Do not introduce a separate “CJ Operations” dashboard or additional reviewer roles.
9. **Automated tests are incomplete for orchestration.** The local queue adds focused validation, deduplication, evidence, and review-state checks. No scheduled-discovery, provider budget, job-lease/retry, or live CJ behavior is implemented or verified.

### Safety blocker status

The two identified safety defects have narrow local code fixes and regression evidence as of 2026-11-30: (1) stock recovery cannot republish or reactivate a paused/private row; (2) no-IOSS cannot set tax approval during import. These changes are uncommitted and undeployed. David has since authorized the private queue foundation only; that does not close D2–D6/D3 or authorize provider calls, migration application, production-setting changes, deployment, or public/live activity. Any future discovery job requires separate D3 controls and explicit provider authorization.

## Approved D7 and D8 boundaries

These are limited scope approvals, not legal/commercial certifications or live-operation approvals.

### D7 — Product eligibility and evidence handling

Approved candidate categories for Ireland are: paper stationery; non-electrical home organisation; non-electrical decorative home accessories. Exclude children’s/toy products, electrical/battery items, food/food-contact, cosmetics, supplements, medical/health products, PPE, chemicals/cleaners, textiles/clothing, jewellery, and unclear or safety-critical items. Candidate evidence records should preserve source, capture time, reviewer state, and reason. Evidence type/status is only an internal record: it does not certify compliance, tax treatment, returns, pricing, seller identity, or publication readiness. Missing or uncertain facts keep the candidate private. Qualified legal/tax reviewers decide matters in their professional scope.

### D8 — Bounded preparation and human oversight

Approved preparation scope is candidate discovery, factual refresh/evidence capture, deduplication, private-draft preparation, and admin review, limited to D7 categories and D1 Ireland. This does not authorize any CJ request or scheduled job: jobs stay disabled by default, and D3 owns cadence, request/points limits, and pilot controls. No automated action may set D2–D7 approval fields, approve compliance, publish or restore a listing, or initiate checkout, charges, orders, refunds, or wallet top-ups. Migration application, deployment, and provider testing remain separate approvals.

Local candidate states are `new`, `needs_evidence`, `in_review`, `ready_for_private_draft`, and `rejected`. `ready_for_private_draft` is only an internal queue status; it does not itself create a catalogue row or authorize any publication action. Evidence review and candidate status changes require an admin actor, reason, and audit event. The approved queue UI is integrated into the existing CJ Catalogue admin and covered by offline candidate-review and catalogue-sync regression tests; authenticated database/browser behavior remains unverified because no safe non-Production walkthrough was run. The migration was not applied in this review; the Production/non-Production schema observations are recorded above.

## Proposed target architecture

### 1. Scope and control plane

- Treat the approved D1 market constraint as an invariant: all candidate freight/delivery scope is `IE`; exclude `XI`/Northern Ireland and all other destinations. Do not create active future-market entries.
- Maintain only the three approved D7 category slugs in the local queue. Search keywords, supplier taxonomy mapping, and provider query lists are not yet approved. Do not infer legal product category from CJ taxonomy or automatically broaden the allowlist. Digital Products and Online Courses remain out of scope.
- Design for multiple separately D7-approved physical-product categories over time: discovery jobs are serialized by category, while the shared due-public-item refresh lane, account-wide CJ request/point budgets, and review telemetry cover all approved categories. Keep separate per-category candidate queues/limits so one category cannot bypass review or starve another category's public evidence refresh. The 10–15-products/category model is a capacity target, not category or publication approval; use D3's summed `R`, `Q`, and `P` budget and refresh calculations.
- Keep all future jobs default-off and separate discovery, enrichment, candidate-to-draft preparation, catalogue refresh, publication, and live order processing. Enabling a discovery flag must never enable public listing, Checkout, supplier orders, refunds, or supplier payments. No job wiring or enable flag is included in the approved queue foundation.
- Preserve CJ credentials server-side. Do not log credentials, recipient information, or full Eircodes; log a job/candidate ID and sanitized CJ error/request ID instead.

### 2. Candidate and evidence lifecycle

Use a private candidate record, distinct from the sellable catalogue row, keyed idempotently by the exact CJ variant identifier. Preserve CJ identifier case; trim only transport whitespace. The Ireland-only queue does not include provider source-country selection. Resolve warehouse selection before adding any future multi-origin preparation, because the current sellable catalogue is unique on `cj_variant_id`.

The local human-review queue uses this bounded lifecycle (it does not call CJ, create catalogue rows, or publish):

```text
new → needs_evidence ↔ in_review → ready_for_private_draft
 │             │            │                  │
 └─────────────┴────────────┴──────────────────┴→ rejected
rejected → in_review (explicit reason required)
```

The future provider-backed pipeline remains a separate proposal:

```text
discovered → enriching → private_draft_prepared → admin_oversight
                              │                         ├──→ needs_refresh / rejected
                              │                         └──→ explicit_publish_approval
                              └──→ retryable_error / terminal_error
explicit_publish_approval → public only if every required gate is current and passed
```

- Discovery records the approved query/category, CJ product ID, observed aggregate inventory (clearly labelled aggregate), first/last seen, and source timestamps. Deduplicate repeated search results; do not create a sellable row from search-card data.
- Enrichment fetches exact product details and variants; records the selected variant's SKU/specifications/images, on-sale state, verified stock by country, selected stock origin, and current Ireland freight options. Keep provenance, checked-at time, and source/error status per field. Do not treat aggregate stock as Irish stock or a freight estimate as reserved availability.
- Within the approved category/query scope and the separately approved operating limits, the scheduled pipeline may automatically discover products, enrich exact variants, and create/update **private, non-purchasable drafts** when required factual fields are present. Deduplication, per-run/category limits, and idempotent upsert behavior must prevent a discovery run from creating an uncontrolled draft backlog.
- Automatic checks may decide whether evidence is complete enough to prepare a draft or flag it for admin attention. They cannot decide legal classification, product safety/conformity, returns terms, tax treatment, pricing approval, or publication.
- The admin oversees the prepared-draft queue and records product-specific evidence decisions. Only an explicit authenticated admin approval for that product/variant may authorize publication, and only while every separately required gate is current and passed. No scheduled job may publish or restore publication.
- A private draft is not a public listing and must not be purchasable. Automated discovery, evidence completeness, and draft creation must leave `tax_policy_approved`, `pricing_approved`, `compliance_approved`, and `returns_policy_approved` false unless the corresponding separately approved evidence review explicitly records them.

### 3. Admin oversight in the existing CJ catalogue

Extend the existing owner-only CJ catalogue admin (not a separate operations dashboard) with:

- candidate queue filters for status, approved category/query, source country, evidence age, and error state;
- a per-candidate evidence panel showing product/variant IDs, verified inventory by source country, supplier cost, Ireland freight components/ETA, timestamps, and provenance;
- clear distinction between aggregate search inventory, exact variant stock, supplier estimate, verified evidence, and reviewer-entered evidence;
- actions to inspect/refresh, reject with reason, mark evidence insufficient/request refresh, and separately approve publication for an individual product/variant after the gate checks pass;
- a job-run summary and retryable/terminal exception list, without exposing credentials or customer data;
- reviewer identity, timestamp, decision, reason, and the evidence snapshot/version considered for each action.

The initial approval model remains David-only. Do not add team review roles without a separate permissions decision.

### 4. Job orchestration and resilience

- Separate discovery, candidate enrichment, saved-catalogue refresh, and draft creation into distinct bounded job types. Do not combine them with payment/order jobs.
- Use durable run records, atomic candidate claims/leases, idempotency keys, bounded exponential backoff with jitter, `Retry-After` handling where provided, and an explicit terminal/manual-review state. Repeated invocations must not create duplicate candidates, drafts, or reviewer events.
- Apply a shared per-CJ-key rate limiter and a low concurrency budget across serverless instances. The current proposal is in [`cj-d3-operating-limits-decision-brief.md`](./cj-d3-operating-limits-decision-brief.md); use only D3-approved values and separately approved provider testing before any request. The existing 15-minute refresh schedule is not evidence that discovery can safely use that rate.
- Keep retries bounded and distinguish transient transport/rate-limit failures from invalid product/variant data and no-longer-available items. Do not blindly retry malformed/terminal responses.
- On missing, stale, or uncertain stock/price/freight evidence, preserve the last known snapshot for audit but mark it stale/uncertain and prevent readiness/public visibility. Do not convert a request failure into verified zero stock; verified zero is a distinct supplier response.
- The refresh job may update factual supplier fields and withdraw public visibility on invalid/stale facts. It must never publish or restore publication. Restoration requires fresh evidence plus explicit human re-approval.

### 5. Data and audit model (migration source; absent from Production)

The local migration draft adds:

- **candidate queue:** exact CJ product/variant identity, destination `IE`, one approved category, status, bounded observed-source snapshot, creator/updater, and timestamps;
- **evidence:** source label/HTTPS reference, evidence type, summary, captured time, reviewer status and reason;
- **candidate events:** append-only, actor-attributed candidate/evidence actions and reasons.

The tables are RLS-enabled and readable only through the service-role server client after the route's FreeTrust admin allowlist check; mutations use atomic service-role-only RPCs, and the event table grants no UPDATE/DELETE to that role. Exact `cj_variant_id` uniqueness is case-sensitive and distinct from any product/legal approval. No customer/order data, supplier request, run/lease table, cron, or raw response archive is included. The migration source is present locally and is absent from Production; the read-only check found it recorded on the non-Production branch above. No migration was applied in this review.

## Phased delivery and acceptance evidence

| Phase | Work after approval | Minimum acceptance evidence | Explicitly excluded |
|---|---|---|---|
| 0 — Decisions and scope lock | D1, D7 categories, and bounded D8 preparation scope are recorded as approved; D2–D6 and D3 operating limits remain open. | Decision register records the narrow approvals and remaining gates. | Provider requests, migration application, deployment, publication, or commerce actions. |
| 1 — Local candidate-review foundation | Authorized local-only work: candidate/evidence/event schema draft, admin-only API, exact-ID deduplication, and focused tests. Do not add a provider client or job. | Validated request schemas; atomic audit RPCs; status/evidence tests; no CJ calls; Production lacks the queue tables while the checked non-Production branch has the migration but zero rows and reports `MIGRATIONS_FAILED`; existing CJ safety and marketplace regressions remain green. | Scheduled automation, provider calls, migration application, deployment, publication, orders, refunds, or payments. |
| 2 — Admin-curated queue UI | Integrated locally in the existing owner-only CJ Catalogue admin; keep the interface David-only. | Root `npm run test:cj` passes 109/109 offline tests, including queue/UI/API contracts and no-publish guardrails. The real authenticated database-backed workflow and browser walkthrough remain unverified; Production migration application remains separately gated. | A new CJ Operations dashboard, staff roles, publication controls, or public marketplace changes. |
| 3 — Read-only scheduled discovery/enrichment | With explicit provider-test approval, run a low-volume, default-off canary for only approved queries and Ireland scope; persist run/evidence records. | Sanitized run evidence for query scope, exact product/variant normalization, country-specific stock, Ireland freight, timestamps, rate-limit behavior, retries, and manual exception handling. | Draft creation unless separately enabled; publication, Checkout, orders, payments, or wallet top-up. |
| 4 — Automatic private-draft preparation | Within the D7/D8-approved scope and D3 operating limits, prepare/update eligible private drafts automatically and idempotently after fresh factual rechecks. Keep publication approval separate. | Audit event links discovery/evidence version→draft; all D2–D7 approval fields remain false unless individually reviewed; prove draft stays private/unpurchasable; test stale/duplicate/retry cases and no automatic restore. | Human candidate selection as a prerequisite to drafting, public publishing, or any customer/supplier transaction. |
| 5 — Human publication approval / later commercial release | Give the admin an explicit per-product/variant publication decision. Only after all applicable product-level gates and separate release requirements pass may an approved action publish. Treat live commercial activity as a distinct later approval. | Reviewer, time, reason, and evidence-version audit; product-specific evidence and disclosures; approved landed-cost/tax; fresh stock; no auto-publish/restore; regression tests and separate production go/no-go record. | Automated publication/restoration; this plan grants no launch, charge, supplier order/payment, or live-enable authority. |

Phases 1–2 are authorized only within the local queue foundation described above; both are now implemented locally. D2–D6 and D3 remain open and do not block this isolated review foundation, but provider-backed discovery/canary, migration application, deployment, publication, and live activity each retain separate approval boundaries.

## Source references and audit limits

- CJ admin search/detail/freight: [`app/api/admin/cj-catalogue/route.ts`](../app/api/admin/cj-catalogue/route.ts)
- Draft import: [`app/api/admin/cj-catalogue/import/route.ts`](../app/api/admin/cj-catalogue/import/route.ts), [`lib/fulfillment/cj-catalogue.ts`](../lib/fulfillment/cj-catalogue.ts)
- Local candidate review API (does not call CJ): [`app/api/admin/cj-catalogue/candidates/route.ts`](../app/api/admin/cj-catalogue/candidates/route.ts) and its `[id]` evidence/review routes.
- Candidate input/state validation: [`lib/fulfillment/cj-candidate-review.ts`](../lib/fulfillment/cj-candidate-review.ts); focused regressions: [`scripts/cj-candidate-review.test.mjs`](../scripts/cj-candidate-review.test.mjs).
- Candidate/evidence/audit migration source: [`supabase/migrations/20261130120000_cj_candidate_review_queue.sql`](../supabase/migrations/20261130120000_cj_candidate_review_queue.sql). Read-only checks found it absent from Production and recorded on branch `viyvivnhpagbxfthkvep`; no migration was applied in this review.
- Refresh behavior: [`app/api/cron/cj-catalogue-sync/route.ts`](../app/api/cron/cj-catalogue-sync/route.ts), [`lib/fulfillment/cj-catalogue-sync.ts`](../lib/fulfillment/cj-catalogue-sync.ts)
- Existing catalogue schema: [`supabase/migrations/20261124002058_cj_supplier_catalogue.sql`](../supabase/migrations/20261124002058_cj_supplier_catalogue.sql)
- Local-only scale migration: [`supabase/migrations/20261126190000_cj_catalogue_scale.sql`](../supabase/migrations/20261126190000_cj_catalogue_scale.sql)
- Decision gates: [`cj-gate-a-decision-register.md`](./cj-gate-a-decision-register.md), [`cj-d2-landed-cost-decision-brief.md`](./cj-d2-landed-cost-decision-brief.md), and [`cj-d3-operating-limits-decision-brief.md`](./cj-d3-operating-limits-decision-brief.md)

This is a local source audit. Production runtime configuration, account-specific CJ tier/points/access, current supplier availability, and deployment state were not checked. A limited read-only Supabase query checked CJ table presence, migration history, and row counts; it did not verify authenticated database/browser behavior. CJ public rate/points documentation was reviewed on 2026-11-28 as recorded in the D3 brief; no provider request was made. No product candidate was selected or verified in this work.
