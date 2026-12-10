# CJ Supplier Funding, Reserve, and Release Policy

**Status:** Draft operating specification for review; David selected the full-exposure reserve as the initial baseline. The policy still requires review/approval before implementation or live payment processing; this is not launch approval.  
**Scope:** FreeTrust's isolated, Ireland-only CJ supplier-product flow. Existing seller listings, basket/escrow, Stripe Connect, and other marketplace payment paths are out of scope.

This document records a conservative, auditable proposal before any supplier-funding code or schema change. It is not tax or legal advice. No tax code, rate, reserve percentage, or CJ wallet balance rule may be guessed from a product description or an approval boolean.

## Operating facts and current gaps

- CJ `payBalanceV2` debits FreeTrust's pre-funded CJ USD wallet; it does not transfer Stripe proceeds to CJ.
- The checkout currently charges the catalogue EUR price, but does not create a Stripe Tax calculation, set a per-line tax code/behavior, or establish a final tax amount. `tax_policy_approved` is not tax evidence.
- The order snapshot's `fxUsdToEurRate` is a catalogue/pricing estimate, not evidence of the FX rate or fees actually incurred when Stripe settles or when the CJ wallet was funded.
- There is no CJ order-specific Stripe balance-transaction ledger, no proceeds reservation, and no confirmed formula for CJ's spendable wallet balance. The local order-claim RPC does not retry `supplier_payment_pending`.
- The current processor still uses the legacy `max_supplier_payment_usd_cents` cap. This is not the proposed long-term eligibility rule; do not remove it until the replacement is verified and implemented atomically.
- Public sales, supplier submissions, and refund processing remain closed. The local workflow and catalogue-scale migrations remain unapplied.

All stored amounts below are integer minor units with an explicit ISO currency. Use decimal-safe arithmetic and deterministic rounding; never use floating-point money arithmetic.

## Proposed order-level calculations

### 1. Final customer payment and revenue before VAT

For order `o`:

- `G_o` = the **actual captured gross customer amount** for its matched Stripe Checkout Session/PaymentIntent/Charge, in EUR cents. It comes from the final provider objects, not just the catalogue price or the pre-checkout `amount_cents`.
- `T_o` = the verified tax on that exact sale: the sum of the final tax calculation's inclusive and exclusive tax amounts for the product and any separately charged shipping/fees. For the current one-line checkout, use the tax amount for that exact line. Persist the calculation ID, address source, product tax code, tax behavior, and breakdown.
- `SalesExTax_o = G_o - T_o`. It must be non-negative.

For an inclusive price, this removes included tax; for an exclusive price, the captured gross includes the added tax, which is also removed. Do not infer a zero from “no IOSS”: the buyer-responsible import VAT/customs disclosure is distinct from any tax FreeTrust must collect/remit. `T_o = 0` is allowed only when the reviewed product classification and applicable destination/source rules establish that no seller-collected tax is due.

Stripe Tax's exact verified product tax-code identifier, the seller's tax obligations/registrations, the applicable source/destination facts, and whether the FreeTrust display price is inclusive or exclusive must be established before enabling checkout. If any input or final tax amount is missing or stale, checkout and supplier payment fail closed.

### 2. Actual landed supplier cost and the 20% margin

- `P_o` = CJ's final verified payable amount in USD cents for the exact shipment/order, including the applicable product, freight, clearance, and supplier charges shown by CJ.
- `CostEUR_o` = the EUR cash cost attributable to that USD payable, using actual recorded funding/conversion transactions for the CJ wallet, plus any seller-borne non-recoverable costs not already included. Buyer-paid import charges are not FreeTrust cost only where the approved disclosure and actual tax/customs treatment support that allocation.
- For each EUR-funded CJ wallet top-up lot `l`, record the actual EUR cents debited `E_l`, USD cents credited `U_l`, and separately charged FX fee `X_l` EUR cents. Under the proposed FIFO lot allocation, if `u_l` USD cents from that lot fund an order, its conversion principal cost is `ceil(u_l * E_l / U_l)` EUR cents; allocate actual `X_l` proportionally in cents, assigning any rounding remainder deterministically to the final allocation. If the source currency is not EUR, record every actual conversion leg and fee and use the actual source-currency cost. Untraceable starting wallet funds are not eligible for order-level cost attribution.
- `CostEUR_o` includes actual supplier/wallet FX cost exactly once. Do not substitute the catalogue snapshot FX estimate or a mid-market rate. Stripe conversion/fee costs are recorded from Stripe's actual balance transactions and are not also added to CJ wallet cost.
- `GrossMargin_o = (SalesExTax_o - CostEUR_o) / SalesExTax_o`.
- Pass only when `SalesExTax_o > 0` and `CostEUR_o * 100 <= SalesExTax_o * 80` (integer comparison, equivalent to at least 20% gross margin on selling price excluding VAT).

Stripe processing fees are actual transaction costs, recorded separately from gross margin. They reduce cleared proceeds once; they are not silently treated as tax or supplier cost. Recompute the margin before accepting the order from a verified current landed-cost quote, and recheck actual CJ payable before supplier payment. An under-margin or unverified order is blocked/quarantined; do not compensate with an arbitrary spend cap.

### 3. Stripe-cleared order proceeds and actual payment fees/FX

Require an exact one-to-one chain of order metadata → Checkout Session → succeeded/captured PaymentIntent → Charge → Charge BalanceTransaction. Persist unique provider IDs and verify that the transaction source, amount, currency, and order match. A webhook saying “paid” alone is insufficient.

For every linked Stripe balance transaction, record `amount`, `fee`, `fee_details`, `net`, `currency`, `exchange_rate`, `status`, `available_on`, `source`, and transaction type. The cleared-net amount is the actual `net` once Stripe reports `status = available` and `available_on <= now`. Stripe documents `net = amount - fee`; therefore use the provider's `net` as the funds basis and record `fee` separately—**never subtract the same fee a second time**.

Convert a non-EUR balance transaction to EUR only with the actual provider `exchange_rate` and correct currency minor-unit exponents. Stripe defines the rate direction as source amount × rate = destination amount. Resolve the actual source/destination currencies from the Charge and balance transaction; if the balance transaction's net is already in EUR, use it directly. If EUR is the source and net is in the destination currency, convert back by dividing the signed net by that exact source-to-destination rate, rounding positive available proceeds down and negative obligations away from zero. If EUR is neither unambiguously identified side, require the actual intervening conversion transaction. If the rate direction or currency pair cannot be reconciled, the order has zero supplier-eligible proceeds until reconciled. If a conversion or FX-fee entry is separate from the transaction's `net`, include it once as a linked, actual cost. Include confirmed refunds, fee credits/reversals, and other order-linked balance transactions exactly once by unique transaction ID; pending/ambiguous adjustments remain held.

For the initial approved implementation, require both the customer Charge and its balance transaction to be in EUR. If either currency differs, fail closed until the cross-currency settlement, refund, and reserve arithmetic is separately implemented and tested using the actual conversion evidence.

`NetClearedEUR_o` is the sum in EUR of those order-linked, available net balance effects after confirmed adjustments. Pending refunds or disputes do not reduce exposure until the provider confirms the result; their potential amount remains reserved.

### 4. Tax and refund/dispute reserve

The initial baseline selected by David is intentionally conservative: reserve the maximum verified customer claim still possible for the order, not an invented percentage. Keep this full-exposure reserve initially. Revisit a smaller reserve only after reviewing actual refund/dispute outcomes and approving an evidence-backed policy change; no live CJ customer orders/refund history currently supports a smaller reserve.

- `T0_o` = unpaid tax currently due for the sale, based on verified tax records, less only tax remittances/credits actually confirmed. A pending credit or refund does not reduce it.
- `C_o` = maximum still-outstanding customer cash claim for this charge, in EUR cents, including tax and refundable standard delivery. During the applicable withdrawal window this is the remaining amount legally refundable; reduce it only after the refund succeeds **and** its linked balance effect is reconciled/final. For an open dispute, compare the remaining refund exposure with the open disputed amount and use the larger amount for the same charge, capped at the still-unrefunded captured amount; do not double-count the same customer claim as both a refund and a dispute.
- `Tclaim_o` = the tax that would remain due after the maximum `C_o` claim is paid, using verified post-refund tax treatment. If that amount cannot be established, **do not calculate positive supplier-eligible proceeds**; do not assume that tax is automatically reversed.
- `TaxRefundDisputeHold_o = max(T0_o, C_o + Tclaim_o)`.
- For ledger presentation, `TaxHold_o = T0_o` and `CustomerClaimHold_o = max(0, TaxRefundDisputeHold_o - TaxHold_o)`. These sub-ledgers sum to the scenario-based hold without counting the same tax liability twice.
- `OtherRestricted_o` = other actual order-linked pending/restricted amounts not already included in Stripe `net` or the hold above. Include each actual fee/FX debit once only; a cost already deducted from `net` is not deducted again.
- `SupplierEligibleProceedsEUR_o = max(0, NetClearedEUR_o - TaxRefundDisputeHold_o - OtherRestricted_o)`.

The order-specific hold is **not available for CJ supplier payment**. No cross-order pooling or use of one order's reserved proceeds is allowed. This full-exposure baseline can leave an order with zero supplier-eligible proceeds until delivery and expiry of the applicable claim window. The separate pre-funded CJ wallet is the proposed supplier-payment cash source during that period; see the cash-flow model below. Any future reduction of the reserve requires actual outcome data, a specific evidence-backed formula, and policy review/approval before coding.

#### Cash-flow implications: separate customer proceeds and CJ wallet

Treat these as separate cash sources and ledgers:

1. **Customer payment:** the buyer pays in EUR through Stripe. After settlement, record the order-linked Stripe net proceeds and actual fees/FX. Allocate the applicable tax and full refund/dispute exposure to restricted order-level reserve balances. This allocation is an internal accounting/control record; it does not by itself mean Stripe has segregated the funds or that they are legally held in escrow.
2. **Customer proceeds while reserved:** until the release conditions pass, `TaxRefundDisputeHold_o` and `OtherRestricted_o` are unavailable for any supplier debit. Under the selected full-exposure baseline, `SupplierEligibleProceedsEUR_o` can be zero for the whole withdrawal/claim period. Do not count reserved EUR proceeds as CJ wallet cash, as wallet sufficiency, or as funding for a supplier payment.
3. **Supplier payment:** the proposed cash source is FreeTrust's independently pre-funded CJ wallet in USD. `payBalanceV2` debits that wallet, not the Stripe transaction. A later supplier payment while customer proceeds remain reserved must therefore be fully covered by the independently verified CJ spendable USD balance and linked to the exact order/payable; it must not rely on the held customer proceeds.
4. **Wallet funding:** top-ups remain manual. Record each actual source-currency debit, USD credited, applicable exchange rate, and fee as a wallet funding lot for cost attribution. Do not auto-top-up, sweep Stripe proceeds into CJ, or automatically use released proceeds to replenish the CJ wallet. Any later movement of funds is a separate action and requires its own approval.
5. **Shortfall:** once CJ spendable-balance semantics are verified, `WalletGapUSD_o = max(0, P_o - CJSpendableUSD)` may be used only as a read-only shortfall measure. If spendable funds are insufficient or unknown, do not call the CJ payment endpoint; keep the order in a safe pending/manual-review state under the separately approved process. Do not invent a retry deadline or top-up amount before wallet semantics are established.

This model recognizes the working-capital consequence: FreeTrust may need enough manually funded USD in the CJ wallet to pay supplier orders before the related EUR proceeds are released from their reserve. Releasing customer proceeds later changes their availability allocation; it does not retroactively make them the source of an already completed CJ wallet debit.

### 5. Supplier-payment eligibility and CJ wallet

The following are proposed **funding-control conditions only**. They describe a future decision; they do not authorize or execute a CJ provider call:

1. The exact customer charge is succeeded/captured, reconciled to the order, and its Stripe balance transaction is available by `available_on`; there is no unresolved reversal, payment failure, or risk hold.
2. Final tax classification/calculation and actual supplier/FX cost are verified; the order passes the 20% gross-margin test above.
3. Record the funding source as the separate pre-funded CJ USD wallet; do not treat `SupplierEligibleProceedsEUR_o` or any reserved Stripe proceeds as supplier-payment funds. The customer payment must still be cleared and the order's economics must still pass.
4. CJ's authoritative spendable USD balance covers `P_o` in full, and the payment identifiers/amount match the confirmed CJ parent/shipment order.
5. Product/stock/freight, recipient, fraud/risk, idempotency, and all other launch gates remain valid.
6. A side-effect-free funding-control decision is reviewed and approved separately from live supplier processing. It may evaluate verified persisted facts, but it must not itself initiate supplier payment, refund, wallet top-up, or other provider writes. Do not wire it to the live worker until the policy has been reviewed/approved; authorizing any live provider action remains a separate decision.

CJ's public balance response exposes `amount`, `noWithdrawalAmount`, and `freezeAmount`, but the available documentation does not establish their exact payment-eligibility arithmetic. Therefore **no formula such as `amount - noWithdrawalAmount - freezeAmount` is approved**. Verify the official semantics first; until then wallet sufficiency is unknown and CJ payment remains blocked. The legacy fixed per-order cap may be retired only after this replacement is reviewed, tested, and deployed under separate approval. No arbitrary daily/weekly cap is introduced.

## Reserve release conditions

All event times are persisted as UTC instants. Calculate consumer-law deadlines using the applicable Ireland/EU calendar rules and `Europe/Dublin`, based on reliable delivery evidence; do not approximate a statutory deadline as a blind `delivery_at + 14 * 24 hours` duration.

- **Settlement hold:** release into `NetClearedEUR_o` only when the matched Stripe balance transaction is `available` and `available_on` has passed. Pending/unknown settlement remains unavailable.
- **Tax hold:** release/reclassify only after authoritative evidence that the tax was remitted, is not due, or was reduced by a finalized tax credit/refund. Elapsed time and a product approval flag do not release it.
- **Withdrawal/refund hold:** keep the maximum customer claim held until the order is reliably marked delivered, the applicable 14-day withdrawal-notice deadline has passed, and there is no timely notice, pending refund, unresolved customer claim, or unresolved dispute. A timely notice keeps the hold until the return/proof-of-return and refund/claim outcome are resolved under the approved policy. Missing delivery evidence means no time-based release.
- **Supplier failure:** retain the hold while a full refund is pending. Close/reclassify it only after Stripe confirms the refund succeeded and the linked refund transaction and tax/fee adjustments are reconciled. A refund request, API timeout, or email notice alone is not confirmation.
- **Dispute:** keep the disputed exposure held until Stripe's dispute outcome and the resulting balance effects are final and reconciled. Never release on an intermediate status.
- **Other legal claims:** expiry of the withdrawal window does not waive conformity/statutory rights. Any known defect, return, chargeback, or other open claim stays held until resolved. A separate legal review must confirm whether the proposed reserve period/amount is adequate for Ireland's wider consumer-rights exposure.
- **Ledger operation:** reserve, release, and reclassification are immutable, idempotent ledger events with provider evidence and unique IDs. No direct balance mutation, double release, blind retry, or manual status edit may make reserved funds supplier-available.

## Required evidence before implementation

1. Product-specific tax classification and destination/source tax treatment reviewed by an appropriate tax authority/adviser; exact tax code confirmed from Stripe's official tax-code list/API; tax registration and price behavior determined. Stripe warns that tax-code identifiers must not be guessed, and an explicitly set price tax behavior cannot later be changed.
2. Final tax calculation can be bound to the exact address, product, checkout total, and order snapshot; production refund/tax-credit behavior is tested.
3. Stripe settlement/account currency and actual exchange-rate/fee behavior are reconciled from provider objects, including refund/dispute transactions.
4. CJ wallet funding lots and their actual EUR/USD conversion costs are traceable; any existing untraceable balance is excluded from order-level cost attribution.
5. CJ confirms, through authoritative documentation or a separately approved read-only verification, exactly which wallet fields/amounts are spendable by `payBalanceV2`.
6. Review and approve this policy, including the full-exposure reserve and the separate-wallet cash-flow model. Any later smaller reserve requires sufficient real refund/dispute data and an evidence-backed formula; no such CJ history currently exists.
7. Only after policy approval, design the additive ledger/schema and side-effect-free funding controls separately from the live order processor. Cover atomic claims/retries, retryable `supplier_payment_pending`, unique PaymentIntent/Charge/BalanceTransaction/CJ IDs, partial/full refunds, disputes, duplicate events, stale/unknown states, and crash recovery. Keep all live sale/order/refund/payment gates closed; integrating controls into live supplier processing requires separate approval. Any sandbox provider call also requires its own explicit authorization.

## References

- Stripe Balance Transaction object: https://docs.stripe.com/api/balance_transactions/object
- Stripe Tax calculation create: https://docs.stripe.com/api/tax/calculations/create
- Stripe product tax codes and tax behavior: https://docs.stripe.com/tax/products-prices-tax-codes
- Stripe Tax codes: https://docs.stripe.com/tax/tax-codes
- CJ Shopping balance docs: https://developers.cjdropshipping.com/en/api/api2/api/shopping.html#_2-1-get-balance-get
- Existing checkout: `app/api/checkout/cj/route.ts`
- Existing pricing and margin helper: `lib/fulfillment/cj-pricing.ts`
- Existing paid-order processor: `lib/fulfillment/cj-order-processor.ts`
- Local workflow schema (unapplied): `supabase/migrations/20261124195000_cj_supplier_live_sale_workflow.sql`
- Supporting read-only source audit (non-operative; its earlier proceeds-coverage proposal is superseded): `docs/cj-order-reserve-policy.md`
