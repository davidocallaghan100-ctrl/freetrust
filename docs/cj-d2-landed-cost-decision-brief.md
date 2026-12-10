# D2 Decision Brief — Ireland Pilot Landed Cost and Margin

- **Status:** David agreed the D2 direction below on 2026-11-28; final D2 approval remains pending candidate-specific evidence and accountant review.
- **Date prepared:** 2026-11-28
- **Related record:** [`cj-gate-a-decision-register.md`](./cj-gate-a-decision-register.md)
- **Policy source:** [`cj-supplier-funding-policy.md`](./cj-supplier-funding-policy.md)

## Decision requested

For the one Ireland-pilot product and variant, the agreed working direction is **at least 20% gross margin on selling price excluding verified seller-collected tax**. Include customer-paid delivery revenue and its matching delivery cost in the calculation. Keep Stripe processing fees outside the gross-margin formula, but record them separately when assessing actual order profitability. Use verified landed costs, not estimates. D2 remains open until the final formula and actual candidate figures are reviewed by the accountant and candidate-specific evidence is recorded.

This brief is not tax/accounting advice and does not approve publication, checkout, supplier processing, implementation, migration, deployment, or any payment/provider action.

## Proposed calculation to review

For one sale/order, using exact integer minor units and a single explicitly identified currency for the margin comparison:

```text
SalesExTax = actual customer amount attributable to the product plus customer-paid delivery
             minus verified seller-collected tax attributable to those same components

LandedCost = verified supplier product payable
             + matching delivery/fulfilment cost attributable to customer-paid delivery
             + other seller-borne freight/clearance/supplier charges not already included
             + seller-borne non-recoverable charges not already included
             + actual CJ-wallet conversion principal and FX fees, counted once

GrossMargin = (SalesExTax - LandedCost) / SalesExTax
Pass only if SalesExTax > 0 and LandedCost * 100 <= SalesExTax * 80
```

This is the agreed working direction for D2, not yet the accountant-approved final formula. Include the matching delivery cost only once: if it is already included in the supplier payable or another cost line, do not add it again. Keep Stripe processing fees outside `LandedCost`/the gross-margin test and report them separately alongside actual order profitability. Do not infer `tax = 0` from the no-IOSS direction: buyer-paid import charges and any seller-collected VAT or other FreeTrust tax obligations are separate questions.

For a cent-denominated EUR price floor after a verified EUR landed cost is available, the proposed minimum ex-tax price is `ceil(landed_cost_cents / 0.80)`, equivalently integer ceiling of `5 * landed_cost_cents / 4`. Confirm the chosen rounding policy and apply it deterministically; do not use floating-point money arithmetic.

## Decisions for David/accountant

Record the agreed direction and complete the remaining evidence/accountant review:

1. **Supplier cost:** Include the final CJ payable for the exact product/variant and order, with supplier charges, freight, and clearance charges shown by CJ. Identify any excluded amounts and why.
2. **Delivery charged to the customer — agreed direction:** Include customer-paid delivery in ex-tax revenue and include its matching delivery/fulfilment cost in landed cost. Verify the amount and who bears it; identify the matching component and count it once only.
3. **Seller-borne taxes/duties/non-recoverable charges:** Specify which verified costs belong in landed cost. Do not treat buyer-paid import charges as FreeTrust cost only where the actual approved disclosure and tax/customs treatment support that allocation.
4. **Wallet FX:** Use actual evidence for EUR debited, USD credited, and separately charged FX fees attributable to the CJ wallet. Exclude catalogue FX estimates and mid-market rates as proof of actual cost. Count FX cost once only.
5. **Stripe processing and settlement costs — agreed direction:** Keep Stripe processing fees outside *gross margin* and landed cost; record actual fees separately when assessing each order's profitability. The accountant should confirm the final contribution/profitability presentation; do not silently move these fees into landed cost.
6. **Price/tax basis:** Have the tax adviser/accountant confirm product classification, destination/source facts, tax registrations/obligations, exact tax treatment, and whether display price is inclusive or exclusive. Do not guess Stripe Tax's product tax code. No-IOSS is not evidence that FreeTrust owes no tax.
7. **Refresh and rounding:** Define when supplier cost/freight/FX evidence is stale, how often it must be refreshed, and the deterministic currency conversion and cent-rounding rules used for price-floor and actual-order checks.

## Evidence required before a numerical worked example

The selected product/variant must first be established through the separately approved evidence review. Then attach or record:

- Exact CJ product and variant identifiers, option, destination eligibility, and fresh verified Ireland stock.
- Supplier price and actual order-level payable components, with currency, timestamp, and source.
- Ireland shipping lane/method and current quote, plus clearance, duty/tax, and other charges with who bears each charge.
- Evidence for actual wallet-funding/conversion cost (source-currency debit, USD credited, rate, and fees); catalogue FX snapshot alone is insufficient.
- Proposed customer product price and delivery charge, currency, verified seller-collected tax treatment, and the tax basis for each amount.
- Accountant's disposition of the questions above and any agreed exclusions, assumptions, and rounding rule.

No candidate is currently selected and no verified candidate-level evidence set is in this brief. Therefore this document intentionally contains **no illustrative product amounts or numerical example**. Do not fill the template with guessed or synthetic FreeTrust product data.

### Candidate calculation record (complete only after evidence review)

| Input | Verified value | Currency | Evidence/source and timestamp | Reviewer note |
|---|---:|---|---|---|
| Customer product amount | — | — | — | — |
| Customer delivery amount (if applicable) | — | — | — | — |
| Verified seller-collected tax | — | — | — | — |
| Final CJ product payable | — | — | — | — |
| Matching delivery/fulfilment cost included in margin basis | — | — | — | Count once; identify delivery component |
| Other freight/clearance/supplier charges | — | — | — | Avoid duplication with payable/delivery cost |
| Seller-borne non-recoverable charges | — | — | — | — |
| Actual wallet FX principal/fees | — | — | — | — |
| Stripe processing fees | — | — | — | Report separately from gross margin |
| SalesExTax | — | — | Calculated from verified inputs | — |
| LandedCost | — | — | Calculated from verified inputs | — |
| Gross margin and 20% threshold result | — | — | Deterministic integer/decimal-safe calculation | — |

## Accountant/adviser boundary and approval record

Qualified reviewers should decide the product-specific tax classification, registrations, tax collection/remittance and refund behavior, price tax basis, and accounting treatment for delivery, supplier charges, duties, and FX. Record reviewer identity/role, date, evidence reviewed, decisions, unresolved assumptions, and required follow-up here. Do not present this AI-prepared brief or its proposed formula as professional advice.

- **David's D2 direction:** Agreed 2026-11-28; final formula/accountant approval pending
- **Accountant review:** Pending
- **Candidate-specific evidence review:** Pending product/variant selection
- **D2 closed:** No

## What D2 does not authorize

D2 approval alone would not approve pilot limits/operations (D3), the refund/dispute reserve or shortfall policy (D4), wallet funding or top-up amount (D5), tax treatment (D6), product publication, implementation, schema/migration work, deployment, provider activity, customer charges, supplier orders/payments, or live enablement. All those gates remain separate.
