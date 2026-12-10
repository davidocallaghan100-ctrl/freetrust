# CJ Funding Source Audit — Historical Source Notes

**Status:** Historical, read-only source audit; **not an implementation specification**. [`cj-supplier-funding-policy.md`](./cj-supplier-funding-policy.md) is the sole reference for proposed funding rules. This memo contains no operative funding formulas, eligibility rules, or provider-action instructions. Its earlier formulas and instructions are withdrawn and retained only as historical audit context. The canonical policy remains a draft requiring business, legal, tax, and accounting approval. This document changes no runtime behavior, database schema, Stripe configuration, CJ settings, or live gates. It is not tax, accounting, or legal advice.

**Scope:** The isolated FreeTrust CJ physical-product flow, currently Ireland-only. It does not alter seller listings, escrow, basket/Stripe Connect settlement, or retailer click-outs. `payBalanceV2` debits the pre-funded CJ wallet; an order proceeds allocation is an accounting control, not a direct Stripe-to-CJ transfer.

## Historical interim proposals — withdrawn and non-operative

> **Do not implement formulas or eligibility instructions from earlier versions of this memo.** The following entries record their disposition only. For all current proposed funding rules, refer exclusively to [`cj-supplier-funding-policy.md`](./cj-supplier-funding-policy.md); that policy remains draft and unapproved.

- The historical `N_o` aggregation of Stripe balance effects is withdrawn. It is not an alternative proceeds formula.
- The historical `tax_reserve_o` calculation based on assessed tax less confirmed credits is withdrawn. It is not an alternative tax-hold formula.
- The historical simple `refund_reserve_o` / full-principal reserve proposal is withdrawn. It is not an alternative reserve-sizing rule.
- The historical `wallet_coverage_ok` shorthand is not an executable balance formula. CJ spendable-balance semantics remain unverified; **no arithmetic using `amount`, `noWithdrawalAmount`, or `freezeAmount` is approved**.
- Any historical `order_coverage_ok` or equivalent rule that treats customer proceeds as supplier-payment coverage is withdrawn. Customer proceeds and the pre-funded CJ wallet remain separate funding sources under the canonical draft.
- No formula or instruction in this memo authorizes checkout, a CJ order, a wallet top-up, `payBalanceV2`, a refund, a sandbox call, or any other provider action.

## Audit findings in the current local source

The following are read-only source observations, not funding rules or instructions. They describe the local code reviewed for this audit and do not attest to production configuration or runtime state.

- `app/api/checkout/cj/route.ts:243-281` creates a EUR Checkout Session with one `unit_amount`; it does not set Stripe Tax `automatic_tax`, a product `tax_code`, tax behavior, or a Tax Calculation. No tax output is stored in the order snapshot.
- `lib/fulfillment/cj-webhook.ts:81-93,122-183` validates and records the paid Checkout Session and PaymentIntent ID, but does not retrieve/verify the Charge or Balance Transaction. `app/api/webhooks/stripe/route.ts:87-104,465-475` routes CJ session completion separately and ignores the CJ `payment_intent.succeeded` event for supplier processing.
- `lib/fulfillment/cj-pricing.ts:14-26` and `lib/fulfillment/cj-order-processor.ts:425-480` still enforce the legacy per-product cap and convert the paid EUR amount with the catalogue FX snapshot. They do not reserve order-specific net proceeds, verify settlement, or check a CJ wallet balance. The existing 20% margin check is a separate pre-tax landed-cost control.
- `lib/fulfillment/cj-refunds.ts:54-142` reconciles and creates a full customer refund for the CJ supplier-failure path; it deliberately sends unrelated/partial existing refund histories to reconciliation. There is no complete order funding ledger for all possible refund/dispute transactions.
- The local migration `supabase/migrations/20261124195000_cj_supplier_live_sale_workflow.sql:328-380` stores delivery/refund fields and permits `supplier_payment_pending`, but has no Stripe Charge/Balance Transaction, tax, FX, reserve, or delivery-deadline ledger. Its `claim_cj_supplier_orders` RPC at lines 389-420 claims `paid` and expired `processing` only, not `supplier_payment_pending`.
- `app/api/cron/cj-order-fulfillment/route.ts` processes claimed payment steps; the local routes/config do not provide a verified delivery/status polling path that populates `delivered_at`. The Stripe webhook switch has no CJ dispute-event handler. Therefore the reserve release conditions are not currently observable end-to-end.
- `lib/fulfillment/cj-client.ts:530-569` fetches CJ's exact payable during parent generation and calls the wallet-debit endpoint, but includes no wallet-balance method. The reviewed client converts the returned payable through JavaScript `Number()` and rounding; exact decimal and field-precedence behavior requires review before implementation.
- The reviewed Stripe and CJ documentation observations, including Stripe's description of Balance Transaction `net` and CJ's published balance fields, do not establish account-specific settlement or spendable-wallet values. The canonical policy is the only proposed source for how those facts would be used.

## Open issues carried forward — audit index only

This list preserves audit follow-ups; it does not establish separate formulas, eligibility conditions, or authorization. The canonical policy is the sole reference for proposed funding rules.

- The full-exposure reserve baseline and its timing/scope require policy approval; a smaller reserve is not supported by current CJ outcome history.
- Product tax treatment, registration, exact tax code, and price behavior require review for the Ireland pilot and its shipment-origin lanes.
- Actual CJ wallet funding lots and conversion costs have not been verified; catalogue FX is not account-specific settlement or wallet evidence.
- CJ spendable-balance and payable semantics remain unresolved; the local claim path does not retry `supplier_payment_pending`.
- Delivery, refund, dispute, and tax-reversal evidence is not observable end-to-end in the reviewed local source.
- Customer proceeds remain distinct from the proposed pre-funded CJ wallet; no provider action is authorized by this audit memo.

## References

- Stripe Balance Transaction object: https://docs.stripe.com/api/balance_transactions/object
- Stripe Balance Transaction types: https://docs.stripe.com/reports/balance-transaction-types
- Stripe Charge object: https://docs.stripe.com/api/charges/object
- Stripe Tax Calculation: https://docs.stripe.com/api/tax/calculations/create
- Stripe Tax Transaction from calculation: https://docs.stripe.com/api/tax/transactions/create_from_calculation
- Stripe Tax Transaction reversal: https://docs.stripe.com/api/tax/transactions/create_reversal
- Stripe product tax codes and behavior: https://docs.stripe.com/tax/products-prices-tax-codes
- Current Stripe SDK v22 local types: `node_modules/stripe/cjs/resources/BalanceTransactions.d.ts`, `Charges.d.ts`, and `PaymentIntents.d.ts`.
- Canonical proposed funding rules: [`cj-supplier-funding-policy.md`](./cj-supplier-funding-policy.md). This historical audit does not replace that policy or the Ireland/EU consumer-rights decisions recorded in `.memory/capabilities/freetrust-cj-fulfillment.md`.
