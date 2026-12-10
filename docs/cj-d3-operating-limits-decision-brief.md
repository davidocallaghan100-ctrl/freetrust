# D3 Decision Brief — Ireland Pilot Operating Limits

- **Status:** Proposal for review only; D3 remains open and unapproved.
- **Prepared:** 2026-11-28
- **Review note:** David is comfortable retaining the revised workload-based figures as provisional recommendations and requires the system design to scale across multiple separately approved physical-product categories. D3 remains open until the CJ account tier, production request limits/environment, and D4/D5/D6 financial dependencies are verified. The earlier 1,000-points/day strawman is superseded below. D7's three Ireland categories and the bounded D8 private-preparation/admin-review scope were approved on 2026-11-30; those approvals do not authorize provider calls, a canary, job activation, migration application, deployment, publication, or commerce actions.
- **Related record:** [`cj-gate-a-decision-register.md`](./cj-gate-a-decision-register.md)
- **Scope:** Bounded CJ discovery, evidence refresh, private-draft preparation, admin review, and a possible later one-product Ireland sales pilot.

## Decision boundary

This brief proposes numerical and operational limits to make a later D8 workflow bounded and auditable. It does not approve implementation, a CJ API request, production setting changes, migration, deployment, publication, checkout, customer charges, supplier orders/payments, refunds, or wallet funding. Every proposed value below needs David's explicit D3 approval. Provider testing and live activity also require their own authorization.

- D1 remains Ireland-only (Republic of Ireland; exclude Northern Ireland and all other destinations), with one product and one variant selected only after evidence review.
- D2's 20% margin direction is agreed, but the final formula and actual candidate evidence still need accountant review. D4's full-exposure reserve is a selected conservative baseline, not an approved policy. D5 wallet funding and D6 tax treatment remain open.
- D7's approved Ireland categories are paper stationery, non-electrical home organisation, and non-electrical decorative home accessories. The categories are not a compliance certification, product selection, or provider-call authorization. Query keywords, supplier-taxonomy mapping, and any future query list remain separately unapproved. Digital Products and Online Courses remain out of scope.
- David's scale requirement is to support multiple D7-approved physical-product categories without starving review or public refresh. Run category discovery serially, but size the shared public refresh lane, candidate capacity, and points/QPS budget against totals across every approved category. This is an architecture requirement, not approval to add categories or implement the workflow.
- D8's approved bounded-preparation direction is factual discovery/enrichment, evidence capture, deduplication, private non-purchasable draft preparation, and admin oversight. Jobs remain disabled by default; human per-product/variant publication approval and every independent product/financial gate remain mandatory. D8 approval does not authorize a CJ request or scheduled job; D3 controls and separate provider approval are still required.
- The existing stock-recovery auto-republish behavior and no-IOSS-to-tax-approval mapping are pre-implementation blockers. They have not been changed here.

## Proposal for David to review

The following conservative starting limits are **recommendations, not decisions**. They are intended for a later approved, low-volume canary, not as permission to operate it.

| Control | Proposed initial limit | Reason / stop behavior |
|---|---|---|
| Market and category | Ireland only; each job covers one D7-approved physical-product category, and category jobs run serially | Keep D1 fixed; do not infer category legality from CJ taxonomy or auto-expand scope. Previously approved categories still count toward total public-refresh capacity. |
| Discovery cadence | At most one scheduled run per day per approved category; never overlap category runs | One daily page per category bounds intake. A run is one CJ Product List V2 page only; do not automatically fetch page 2+. |
| Search page size | `page=1`, `size=20` maximum (CJ documents `size` 1–100) | Smaller than the API maximum of 100; review only within the approved query/category. |
| New candidates | At most 10 distinct candidates per category per day, after deduplication | Cap enrichment work even if a page returns more products; unselected results can be reconsidered in a later run only under the approved criteria. |
| Active candidate/private-draft queue | At most 15 open, unresolved, non-public items per category | Includes discovered/enriching/prepared/needs-review/needs-refresh items and approved-but-still-private drafts. Terminal rejected/expired items and published products release an open slot, but their history/identity suppression remains. See lifecycle rules below. |
| Public pilot scope | At most one individually approved product/variant publicly purchasable | Consistent with D1. Any expansion requires separate review and approval. |
| Later catalogue-scale planning | Capacity model for 10–15 public products per separately approved category after the one-product pilot | This reflects the stated catalogue target only. The current schema has a one-public-product-per-destination index; a local-only scale migration exists but is unapplied and requires separate migration review/approval. D3 does not bypass that gate or approve additional publication. |
| Private-candidate refresh | No more than once per candidate per 24 hours, except an admin-requested evidence refresh | Every refresh is counted against the same points/request budgets. A fresh pre-publication check is still required after separate approval. |
| Public evidence freshness | Proposed refresh objective: every 4 hours per active item; fail closed at the existing 6-hour stock/shipping evidence age | The existing schema/public-read path uses a six-hour freshness maximum. A delayed/failed refresh must make an item unavailable, not extend freshness. This brief does not enable a public item. |
| Scheduled-run overlap | One active catalogue job at a time across serverless instances | Requires a shared claim/lease and account-wide limiter; isolate-local throttling is insufficient. No job may bypass the common CJ budget. |
| Point budget | Replace the earlier 1,000/day placeholder with a workload formula; provisional single-category cap: 4,500 points/day for 15 public products, 15 open candidates, and one 10-candidate discovery run. Use 6,000/day if a separate variant endpoint is required. | The earlier 1,000/day ceiling cannot sustain the 4-hour target at intended catalogue scale. Formula, 25% headroom, and multi-category scaling are below. Account-specific availability and other CJ usage remain unknown; stop before exceeding either this local cap or CJ's available points. |
| Per-candidate paid-call envelope | Current code path: up to 30 points per candidate for product details (variant facts included), exact stock, and Ireland freight; plus the shared 50-point list page amortized across candidates (5 points each when enriching 10). | A separate `/product/variant/query` adds 10 points if needed; it is not called by the inspected current path. Do not double-count the inventory query and separate variant query unless the actual code uses both. |
| Request pacing | One shared CJ-account bucket at no more than 0.5 requests/second (one request every 2 seconds), one in-flight request | Conservative against the published Free/Level 0–1 limit of 1 request/second; do not increase based on an assumed account tier. Also remain under per-IP and account-count restrictions. |
| Retry policy | No immediate retry for point exhaustion, permission/configuration, parameter, or product/variant errors. At most one delayed retry for a clearly transient read-only GET, within the same daily budget; honor `Retry-After` where supplied. | Every call to a points-priced endpoint consumes points; retries count too. No blind retry after ambiguity and no automated CJ write endpoints in this workflow. If the budget is reached, pause until the next UTC budget period and review. |
| Draft/publish separation | Automated work may only create/update private, non-purchasable drafts after D7/D8 approval | All D2–D7 approvals remain false unless the corresponding independent evidence review records them. No scheduled publish or restore. |
| Order-count/time pilot | Provisional ceiling: 5 paid customer orders or 30 calendar days from the first paid order, whichever comes first | Carry-forward placeholder only; it was discussed as provisional and is not approved. Stop accepting new pilot orders at the first limit pending review/extension. It is not a monetary spend cap. |
| Financial exposure | No invented dollar cap. Before any live pilot, calculate and approve the maximum exposure from the actual D2 candidate price/cost, D4 full customer-claim/tax reserve, and D5 independently pre-funded CJ wallet needs for the proposed order count. | If an exposure amount, required reserve, tax treatment, wallet sufficiency, or a refund/dispute shortfall cannot be verified, keep checkout and supplier payment disabled. Do not use restricted Stripe proceeds to fund CJ. No wallet top-up is authorized. |

The 4-hour refresh objective is deliberately inside the existing 6-hour evidence gate. If a run fails, exceeds its budget, or cannot obtain fresh evidence, the product must become unavailable when its evidence ages past the existing bound. A timeout or missing response is not verified zero stock. A fresh positive-stock result alone never republishes a product; restoration remains an explicit human action after all gates pass.

## CJ limits verified from current public documentation

Checked 2026-11-28 against CJ's official documentation:

### Request frequency

- CJ documents a default maximum of 10 requests/second per IP and a maximum of 30 requests/second for non-login interfaces.
- It also limits an IP to three CJ user accounts in a rolling 24-hour period, unless the account is eligible for and uses CJ's IP whitelist feature.
- More restrictively, CJ sets per-user-level limits: Free or sales level 0/1 = 1 request/second; Plus/level 2 = 2; Prime/level 3 = 4; Advanced/levels 4/5 = 6. CJ notes limits can be adjusted.
- The proposed shared 0.5 requests/second is an operating safety margin, not CJ's limit and not a verified account entitlement. The user's current CJ tier and deployment egress IP behavior have not been checked.

### Point quota and priced reads

CJ's current points rules say the former daily call-count regime is deprecated. The public documentation states that all users receive a 50,000-point/day base, resetting at 00:00 UTC, and recent CJ transaction amounts may add points at 100 points per USD; the user's account-specific total is unknown. CJ's API responses include `pointsInfo`; the documented insufficient-points response is HTTP 429. Points replenish each minute at `Total Points / 1440`, capped at that day's total. The points page also describes API-access suspension after 30 consecutive days with zero CJ transaction amount; this is an account lifecycle risk, not an operating quota.

Current published costs for the expected read sequence:

| Endpoint | Published points/call | Use in this proposal |
|---|---:|---|
| `/product/listV2` | 50 | One page per daily discovery run |
| `/product/query` | 10 | Product detail and variant facts; used by the inspected candidate/refresh path |
| `/product/variant/query` | 10 | Optional separate variant lookup; the inspected current product-detail response already includes variants |
| `/product/stock/getInventoryByPid` | 10 | Product inventory, including variant-specific stock; used by the inspected path |
| `/product/stock/queryByVid` or `/product/stock/queryBySku` | 10 | Alternative exact-variant/SKU inventory lookup |
| `/logistic/freightCalculate` or `/logistic/freightCalculateTip` | 10 | Destination-specific freight estimate |

The inspected current route uses one product detail query, one product inventory query (which returns the chosen product's variants and their stock), and one Ireland freight query per candidate: 30 points per candidate. It does **not** call `/product/variant/query` separately. The discovery page costs 50 points once; with 10 candidates enriched, that is 35 points/candidate on average (30 + 5 amortized search points), or 350 total. With one candidate only, it is 80 total (50 + 30). If a future code path needs a distinct variant query, add 10 points per candidate; 10 candidates then cost 450 total (50 + 10 × 40), or 45 per candidate on average. These are published-cost estimates, not measured account usage.

### Product list pagination

The current admin search asks CJ for 10 results per page, and the client allows at most 20; CJ's public documentation permits page sizes up to 100. The D3 cap of 20 is a proposed future bound, not current route behavior. A list-page request costs 50 regardless of how many results are enriched. If a candidate is rejected by the preliminary search filter and never enriched, do not allocate the full per-candidate detail/stock/freight cost to it.

If an endpoint is unlisted, CJ says it does not consume points, but it still counts toward request-frequency limits. Count each priced request and retry against the local budget even if it returns an error. Authentication/token calls do not appear in the published point-cost table, so do not assign them a point cost from assumption; include them in QPS/concurrency planning and verify actual response telemetry before any test.

## Queue capacity and lifecycle

The 15-item ceiling is a **concurrent open-review/private-draft queue limit per approved category**, not a lifetime candidate limit and not a cap on an eventual public catalogue:

- Count each unresolved item once by the proposed idempotency key `IE + CJ variant ID`. `discovered`, `enriching`, `prepared`, `needs_review`, `needs_refresh`, and approved-but-still-private draft items occupy a slot. Until source-warehouse identity is resolved, do not create a second candidate for the same variant just because a different origin appears; mark the origin conflict for review.
- A rejected item becomes terminal and frees one queue slot. Retain its decision, reason, evidence version, and a suppression/deduplication record; repeated search results do not put it back in the queue. Only an admin can explicitly reopen it, with a reason and fresh evidence, and reopening consumes a slot.
- Proposed expiry: an item with no final reviewer disposition after 30 calendar days from first discovery becomes `expired`, releases its open slot, and retains its history/suppression record. Repeated sightings do not reset the expiry clock. Re-entry requires an explicit admin reopen after a fresh supplier check; no silent recycling.
- A reviewed-but-rejected item remains suppressed and does not consume a slot. A reviewed item approved only for a private draft leaves the discovery-review stage but still counts against the 15 unpublished-item ceiling until it is published, rejected, or archived. A published item leaves the open queue but remains in the durable identity/history registry and counts toward `P`, the public-refresh budget.
- Repeated results for already reviewed/published variants are idempotent updates to the existing record, not new candidates. A meaningful change does not bypass review; it triggers a new evidence version and, if needed, an explicit admin reopen.
- When all 15 slots are occupied, stop before enriching more candidates or creating drafts. Do not evict, delete, or expire an item early to make room; present the limit and oldest unresolved items for admin review.

These lifecycle rules are proposed, not implemented. The queue does not limit the lifetime of the catalogue: after the first one-product pilot and separate category/release approvals, 10–15 products per category can be reviewed and published over time as decisions close queue slots. Published-item capacity remains governed by fresh-evidence workload and its own approvals.

## Daily and monthly point model

For the current documented endpoint sequence, use this planning formula (30-day month):

```text
BasePointsPerDay = 50R + 30NR + 30Q + 180P
```

- `R` = number of approved category discovery runs per day; at most one per category, serially.
- `N` = number of new candidates fully enriched per run; proposed maximum 10. Each run's one `listV2` page costs 50 points, and each enriched candidate costs up to 30 points.
- `Q` = number of open private candidates actually refreshed that day; proposed ceiling 15 per category, each full refresh up to 30 points. A stale or failed result remains incomplete; this term is a worst-case refresh budget, not a requirement to call CJ every day for every draft.
- `P` = all public product variants across approved categories. Each product's due 4-hour refresh uses three priced reads at 10 points each: details/variant facts, inventory, and destination-specific freight. Six refreshes/day gives 180 points per public item/day.

Apply proposed **25% headroom** for bounded transient retries and ordinary response/endpoint variation, then round the computed daily ceiling upward to the next 500 points. Do not expand beyond this ceiling without recalculating and approving D3. A separately called `/product/variant/query` adds `10NR + 10Q + 60P` points/day before headroom.

| One fully active approved category | Daily point estimate | 30-day estimate | Proposed ceiling including 25% headroom |
|---|---:|---:|---:|
| Discovery: one page + 10 new candidates | 350 | 10,500 | — |
| Refresh all 15 open private candidates once | 450 | 13,500 | — |
| Public refresh, 10 products, every 4 hours | 1,800 | 54,000 | — |
| Public refresh, 15 products, every 4 hours | 2,700 | 81,000 | — |
| Combined: discovery + 15 private refreshes + 10 public products | 2,600 | 78,000 | 3,500/day (105,000/30 days) |
| Combined: discovery + 15 private refreshes + 15 public products | 3,500 | 105,000 | 4,500/day (135,000/30 days) |
| Combined plus a separate variant lookup for every candidate/refresh | 4,650 | 139,500 | 6,000/day (180,000/30 days) |

The combined rows are deliberately conservative workload ceilings, not a forecast that 10 genuinely new candidates will exist every day. Once the queue reaches 15, discovery/enrichment pauses until a reviewer releases capacity; repeated results are deduplicated and should cost only the page request. For a mature category with 15 public products but no open private queue and no new enrichment, a daily page plus public refresh is about 2,750 points/day (82,500 per 30 days); if discovery is also paused, public refresh alone is 2,700/day (81,000 per 30 days). This catalogue-only model does not allocate points to unlisted order/fulfilment endpoints; any endpoint that is points-priced in CJ's current table or any other shared CJ workflow must be added to the account-level budget before it runs.

At the intended 15 public products/category scale, the former 1,000-point/day placeholder cannot maintain four-hour freshness: it covers 33 complete 30-point item refreshes/day, equivalent to only five products refreshed six times/day, versus 90 required item refreshes/day for 15 products. The proposed 4,500/day cap supports the single-category current-code workload above while consuming 9% of CJ's published 50,000-point base; 6,000/day (12% of base) covers the separate-variant-query stress case. These are per-automation estimates, not verified account availability or a CJ monthly quota.

For multiple approved categories, `P` and `Q` are totals across all categories, not just the category currently being searched. At full planning load—15 public items/category, up to 15 open candidates/category refreshed daily, and one daily discovery run/category enriching up to 10 candidates—the current-code estimate is 3,500 points/category/day. This assumes review throughput releases enough queue capacity for the day's new candidates; if the queue is full, discovery pauses and the `N` term drops. The following shows 30-day estimates and 25%-headroom caps:

| Approved categories at full planning load | Public `P` | Daily base | 30-day base | Proposed daily cap with headroom | 30-day cap |
|---:|---:|---:|---:|---:|---:|
| 1 | 15 | 3,500 | 105,000 | 4,500 | 135,000 |
| 2 | 30 | 7,000 | 210,000 | 9,000 | 270,000 |
| 3 | 45 | 10,500 | 315,000 | 13,500 | 405,000 |

If a separate variant endpoint is necessary for every candidate/refresh, the corresponding daily bases become 4,650 / 9,300 / 13,950 and the rounded daily caps become 6,000 / 12,000 / 17,500 (30-day bases 139,500 / 279,000 / 418,500; caps 180,000 / 360,000 / 525,000). If only one category is searched per day, use `R=1` but still count every public product and refreshed candidate in `P` and `Q`. Recalculate and obtain D3 approval as the catalogue grows; do not carry the single-category 4,500 cap forward unchanged.

## Maintaining a four-hour public refresh

The current local `syncCjCatalogueEntry()` path performs, per saved product row:

1. `/product/query` — 10 points; returns current product and variant facts/prices.
2. `/product/stock/getInventoryByPid` — 10 points; returns inventory for the product's variants, then the code selects the chosen variant and verified source country.
3. `/logistic/freightCalculateTip` — 10 points; recalculates freight from that source country to `IE` for the selected variant.

The CRO seller-identity verification is not a CJ API call and is excluded from CJ points, but it still needs its own latency/error handling. No separate `/product/variant/query` is used by this path. Thus one complete public refresh is 3 CJ requests/30 points per item. Fifteen public items due once every four hours require 45 priced CJ requests/450 points per 4-hour window, 2,700 points/day, and 81,000 points per 30-day month. At the proposed 0.5 requests/second shared pace, the 45 requests take about 90 seconds of minimum-spacing time (plus provider/network latency), well within the four-hour window if jobs are scheduled and not starved.

The existing cron runs every 15 minutes and selects one oldest-updated row with any status except archived. With exactly 15 rows and every invocation delivered, a full pass is 225 minutes (3 hours 45 minutes), leaving only 15 minutes of nominal slack. Non-public drafts/paused rows compete with public rows; 30 such rows would take 7 hours 30 minutes, exceeding both the four-hour objective and six-hour hard freshness gate. Missed/overlapping cron invocations and isolate-local rate limits are not accounted for. The existing route also has the documented auto-republish blocker, so it must not be treated as a production-ready refresh design.

For a later separately approved implementation, maintain the four-hour target with a **dedicated due-public-item lane**, highest priority over draft refreshes, using an atomic global lease and one request at a time through the shared limiter. A proposed 10-minute dispatch tick can process one public item per tick at 15 items (a 2.5-hour pass with 90 minutes of schedule slack); scale items-per-tick as `ceil(P / 24)` for larger `P`, while still serializing CJ requests. Avoid issuing a CJ read on idle ticks. Count every 30-point item refresh and retry in the same formula/budget above. If a public item's last successful stock/shipping evidence reaches six hours, fail closed immediately; a delayed refresh never extends the timestamp. This describes a future design only—no scheduler or code was changed.

## Limits dependent on account or deployment evidence

| Dependency | Why it matters | Current state / requirement |
|---|---|---|
| CJ user/sales tier | Published per-user rate varies from 1 to 6 requests/second, and CJ may adjust limits | Unknown. Proposed 0.5/sec is below the lowest published tier but must be rechecked against the account's current CJ limits before a provider test. |
| CJ points total and `pointsInfo` | 50,000 is the published base; recent transaction conversion can change total/availability; other uses may already consume points | Account-specific total/usage not checked. Before a separately approved test, verify actual remaining/total/used telemetry and leave room for unrelated CJ workflows; never infer that the whole published base is free for catalogue work. |
| Shared CJ account/API key use | Orders, admin checks, another app/store, or other agents may consume the same point quota or QPS | Not measured. The quota counter must account for shared use or reserve an explicit account-level budget; if unrelated traffic cannot be bounded, lower the automation ceiling or keep it off. |
| Egress IP and account count | CJ has per-IP request limits and a three-account-per-IP/24-hour limit; serverless egress/whitelisting may change behavior | Not verified. Use one authorized CJ account; validate the actual production egress arrangement separately. Do not add accounts/IPs to evade limits. |
| Cron delivery, cold starts, and concurrency | Vercel cron may be delayed/missed; functions may overlap or cold-start; module-local limiter/token cache is not global | The local schedule is every 15 minutes, but production delivery/overlap behavior and shared egress are not verified. Require durable queue/leases, global quota state, missed-run handling, and bounded catch-up before relying on a freshness SLA. |
| Token-cache/auth requests | New serverless instances may need an auth/token call; these are not in the published point-cost table but still count as requests | Actual cold-start frequency is unknown. Include auth in shared QPS scheduling and verify its point treatment/response telemetry before any request. |
| Non-CJ dependencies | Each refresh also verifies CRO identity and persists to Supabase; these do not consume CJ points but can delay/abort a cycle | Production latency/availability and queue lease behavior were not measured. Fail closed if supplier evidence cannot be committed or verified. |
| Catalogue schema limit | Current base schema permits only one public CJ product per destination; a local-only migration removes that index | The scale migration is unapplied and was not modified. Supporting the 10–15 public-item/category target requires separate schema/migration review, approval, and verification; D3 point budgets do not authorize it. |

The points-based regime is documented as effective for both pre-June 1 and later CJ registrations by July 1, 2026; on the current review date it is expected to apply, but the account response remains authoritative. No account or deployment values were read and no provider call was made.

## Request-budget calculation and enforcement conditions

Before any separately authorized provider test or future implementation:

1. Map each actual request in discovery, detail/variant lookup, stock verification, freight estimation, and draft refresh to its official CJ endpoint and point cost. A change in that sequence changes the budget.
2. Enforce the workload-derived UTC-day ceiling across all workers and serverless instances sharing the CJ account (4,500 points for the stated one-category current-code scenario; 6,000 if a distinct variant query is needed; recalculate as `R`, `Q`, or `P` grows). Track actual calls, documented point costs, returned `pointsInfo`, errors, and retries. Do not rely on an isolate-local limiter or a single invocation's counters.
3. Apply the shared 0.5 request/second pacing and one in-flight request across catalogue jobs. Keep other CJ activity under the same account/IP restrictions; if unrelated calls cannot be measured, lower the automation budget or leave it disabled.
4. Stop before a call when the automation's remaining point budget is less than its published call cost, when `pointsInfo` cannot be parsed, or when CJ reports insufficient points. Do not spin on 429; preserve the error/request ID and defer/manual-review under the approved schedule.
5. A run reaching any candidate, queue, request, or point cap ends cleanly with a visible “limit reached—admin review required” result. Partial evidence remains marked incomplete and cannot create a publishable product.

The existing CJ client spaces calls by about 1.1 seconds **per process instance** and has a 15-second timeout. This is not a shared distributed rate limiter. The existing scheduled catalogue refresh runs every 15 minutes and selects at most one saved row per invocation; it refreshes existing entries rather than discovering products. Neither behavior establishes a safe future discovery budget.

## Proposed stop conditions

Immediately pause discovery/draft preparation and keep any affected product unavailable for any of the following:

- A query/category would leave D7's approved scope, or the activity would exceed D8's approved private-preparation/admin-review boundary. D7/D8 approval does not authorize a provider request or job activation.
- Any daily request/point/candidate/queue cap is reached, any overlapping job is detected, or the global limiter/usage record is unavailable.
- CJ returns a rate-limit, insufficient-points, API-disabled, authentication, malformed-data, or repeated service error; follow official response signals and do not retry blindly.
- A candidate's exact variant, Ireland eligibility, verified stock origin, price, freight, or evidence timestamp is unknown/stale/inconsistent.
- A product is rejected or has an evidence gap; preserve the audit reason and do not automatically reintroduce it.
- Before a separately approved sales pilot: D2 margin/evidence fails or is unresolved; D4 reserve/shortfall conditions are not met; D5 wallet semantics/funds are unknown; D6 tax review is incomplete; buyer disclosures, product evidence, returns, seller identity, or refund handling are not ready.
- During a separately approved pilot: the proposed 5-paid-order/30-day ceiling is reached; an unresolved consumer claim, payment reconciliation issue, margin failure, tax/reserve shortfall, supplier failure, stale stock/freight, or any safety/privacy incident occurs. Stop new orders; continue to service existing obligations and reconcile them.

These are proposed operational safeguards, not a replacement for any legal, accounting, tax, release, or provider approval. No operational exception may override a closed gate.

## Acceptance evidence before D3 can close

David's D3 approval should identify the accepted values, any changes, reviewer/date, and the evidence used. D3 cannot close until the actual CJ account tier, production request limits/egress environment, available points/shared usage, and the financial dependencies below are verified. No provider call or implementation is authorized to obtain them; if verification requires a provider request or production change, stop and wait for separate approval. D4, D5, and D6 must be resolved before considering a live pilot. Before D8 implementation or any provider canary, the implementation plan should additionally demonstrate:

- The already-approved D7 categories and D8 action boundary are recorded, plus a separately reviewed query/keyword list consistent with those approvals; none of these authorizes provider traffic by itself.
- A multi-category capacity model that sums all approved categories into one account-wide points/QPS budget and prioritizes all due public items without allowing one category's candidate queue to starve another category's public evidence refresh.
- Verified CJ account tier and actual production request constraints, including relevant egress-IP/account sharing. Record current point telemetry/other CJ usage using a separately approved method; do not treat the public 50,000-point base as entirely available to catalogue automation.
- A per-endpoint call/point-cost worksheet for the actual code path, with the maximum per-candidate, per-run, retry, refresh, and UTC-day consumption calculated.
- A shared, persistent limiter/quota counter design that survives serverless overlap and restart; tests prove parallel invocations cannot exceed caps.
- Tests for queue-full and candidate-limit pauses, deduplication/rejection suppression, partial evidence, stale data, rate-limit and insufficient-points stops, bounded transient retry, and no automatic publish/restore.
- Before multi-item public catalogue scale, separate approval and verification of the existing one-public-product-per-country schema constraint and the local-only scale migration; no broad migration push or implicit index removal.
- A sanitized run/audit summary with the approved query/category, destination, candidate counts, calls/points, timestamps, limits reached, errors/request IDs, and admin follow-up; no credentials, customer data, or full Eircodes.
- For a later sales pilot, candidate-specific D2 figures/accountant review, D4 full-exposure reserve and shortfall process, D5 verified wallet funding/spendable semantics, D6 adviser decision, required product/seller/returns evidence, and a maximum exposure calculation before the separately approved launch.

## Recommendation on the five-order/30-day pilot ceiling

My recommendation is to **retain 5 paid orders/30 days only as a provisional, conservative cohort ceiling**, not approve it yet and not treat it as financial protection by itself. It is a reasonable small observation window for one product/variant if every other gate passes, but the number of orders does not bound the cash exposure unless each order's maximum cost and claim are known.

Before accepting even the first paid order, model the five-order stress case with candidate-specific evidence: D2 verified landed cost and margin; D4 full outstanding customer-claim/tax reserve and shortfall funding; D5 authoritative CJ spendable-balance semantics and enough manually funded USD for the accepted supplier obligations; D6 tax advice; and the tested refund/reconciliation path. Reserves remain order-specific with no cross-order pooling, while the CJ wallet is a distinct funding source. If the verified reserve and working capital safely cover five concurrent orders, 5/30 can remain the starting pilot cap. If capacity supports fewer, derive a lower order-count ceiling from that evidence; if one order cannot be fully covered or any amount is unknown, keep checkout/supplier processing disabled. Do not substitute an arbitrary dollar cap or rely on customer proceeds reserved for refunds to pay CJ.

The clock would start at the first paid order; at either limit, stop accepting new pilot orders but continue fulfilment, refund, and customer obligations for existing orders. Extending the cap or moving beyond the one-product pilot requires a recorded review/approval. This is a recommendation, not an authorization to launch.

## Decision record

- **David's current position (2026-11-28):** Revised workload framework and figures are acceptable only as provisional recommendations; multi-category scalability is required. No numeric D3 approval.
- **D3 closure dependencies:** Actual CJ account tier and production request limits/environment/available points; D4 reserve/shortfall policy; D5 wallet funding/spendable-balance requirements; D6 tax treatment/adviser requirements.
- **David D3 decision:** Pending
- **Accepted discovery cadence / category scope:** Pending
- **Accepted candidate, queue, and draft caps:** Pending
- **Accepted CJ point budget, request pacing, and retry limits:** Pending
- **Accepted public evidence refresh target:** Pending
- **Accepted sales pilot order/time limit:** Pending
- **Maximum exposure calculation / D4-D6 prerequisites:** Pending; no amount can be set from the current evidence
- **D3 closed:** No

## Safe non-Production verification path (2026-12-02)

The separate Supabase project `freetrust-test` (`hgxjmcgomekffsuzgtbs`) is the preferred target, but it is **not test-ready**. Its public schema was empty; an ordered attempt to apply the repository migration chain failed on the first migration (`20240101000000_messaging.sql`) because `public.profiles` was absent, and that transaction rolled back. No migration was applied. The checked-in legacy schema/bootstrap files are not a verified current baseline.

Before authenticated route/browser testing, establish a known-good, schema-only baseline aligned to the exact reviewed release source in this isolated project, with no Production data. Connect only with strict TLS certificate verification using the project's CA; the prior test-only TLS-verification exception was withdrawn and must not be reused. Use fake records, no CJ/Stripe credentials, and no enabled jobs. Do not use the existing Vercel Preview: its Supabase URL/service-role configuration points to Production. Do not use branch `viyvivnhpagbxfthkvep` for end-to-end testing; it has no verified schema/authenticated path and reports `MIGRATIONS_FAILED`.

If the project's CA, baseline, or target identity cannot be verified, stop before database queries or migrations and keep browser verification local/fixture-only. This environment recommendation grants no migration, provider, or Production authorization.

## Official CJ references

All references below were reviewed read-only on 2026-11-28; no CJ API call was made.

- Interface Call Restrictions (base, user-level, and per-IP frequency): https://developers.cjdropshipping.com/en/api/start/limit.html
- API Points Resource Rules (daily points, endpoint costs, errors, telemetry, replenishment): https://developers.cjdropshipping.com/en/api/api2/standard/points.html
- Product List V2 parameters and pagination: https://developers.cjdropshipping.com/en/api/api2/api/product.html#_1-2-product-list-v2-get
- Product synchronization flow (list, detail, optional variants, real-time inventory): https://developers.cjdropshipping.com/en/api/start/Products-Synchronization-Processing.html
- Freight calculation endpoints: https://developers.cjdropshipping.com/en/api/api2/api/logistic.html#_1-logistics

## What this brief does not authorize

This brief does not authorize a product/variant selection, CJ API call or canary, automated job activation, provider/production setting change, migration application, deployment, publication, checkout, customer order/charge, refund, CJ order/payment, wallet balance call/top-up, or other provider action. The separately approved local candidate-review foundation (code, tests, and migration drafting) remains bounded to private evidence/review and does not include provider-backed discovery or live commerce. D3 approval alone would not close D2 or D4–D6 and would not authorize a provider canary, migration application, deployment, publication, or live operation.
