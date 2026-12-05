# Held-Payout Five-Case €5 Smoke-Test Script

**Manual runbook only.** This is not a payment automation script and does not authorize any transaction. Run only after the combined release is approved, David has completed the dashboard checks in `held-payouts-go-live-checklist.md`, and David's approval explicitly includes these five real €5 EUR transactions and their possible refunds/reversals. Do not run against a test account or a synthetic/seeded listing unless that specific environment and data are separately approved.

## Shared preflight

1. Record the approved release commit/deployment ID, tester identities, approved pilot seller IDs, and exact test window in the operational log.
2. Use existing active listings or a seller-created proposal priced at **€5.00 EUR**. Apply the normal buyer fee shown by checkout; verify the aggregate charge remains below the approved pilot cap. Do not edit prices or timestamps to bypass normal safeguards.
3. Use consenting buyer/seller accounts and real, approved listing/proposal data. Do not create fake users, listings, or seeded orders. Case 2's explicitly approved, seller-consenting pilot-test dispute is the only planned test dispute. Keep each case isolated with a fresh order.
4. Before every checkout, verify the displayed EUR amount, buyer fee, seller identity, pilot eligibility, and total cap. Cancel before payment if any value is unexpected.
5. Capture order ID, line ID (when applicable), Stripe PaymentIntent/Charge ID, settlement-ledger ID, payout/transfer ID if created, refund/reversal ID if applicable, and audit timestamps. Do not include secret keys or webhook secrets in the record.
6. Do not shorten service/shipped-goods review timers or create fake delivery evidence. If a normal review window cannot elapse in the approved test window, stop that case and report it rather than editing timestamps.

## Case 1 — Single-item buyer acceptance and release

1. Buy one approved €5.00 EUR single-item held-payout listing from an allowlisted pilot seller.
2. Verify one held order/ledger entry, the correct buyer fee and seller allocation, and no transfer or bank payout before the ordinary delivery/review and buyer-acceptance gates are satisfied.
3. Complete the real delivery and buyer acceptance through the normal app flow.
4. After the configured review gate is satisfied, verify one expected Connect settlement action and its payout reconciliation (when a bank-payout event exists), plus terminal ledger/order state and audit record. Confirm no legacy or instant-payout fallback occurred.

**Pass:** correct identity and cents at every step; one release only; no payout before eligibility.

## Case 2 — Single-item dispute resolved for the seller

1. Buy a separate approved €5.00 EUR single-item held-payout listing from an allowlisted seller.
2. With the pilot seller's agreement and a consenting buyer tester, open the deliberately approved app test dispute through the normal buyer flow. Use this reason exactly: `Pilot test - agreed with seller`; do not represent it as a real customer complaint.
3. As an authorized admin, record the seller-favourable decision with the required typed reason. Verify the decision is tied to the correct order and that no payout occurs before that decision.
4. Release through the normal held-payout admin workflow and verify the expected Connect settlement action and its payout reconciliation, dispute closure, final ledger/order state, and audit history.

**Pass:** only the explicitly approved seller-favourable decision unlocks release; no order/line mismatch, duplicate payout, or omitted audit record.

## Case 3 — Single-item full refund

1. Buy a separate approved €5.00 EUR single-item held-payout listing. Before starting a refund, confirm its ledger row is still `held`, has no payout ID, and no release/refund/reconciliation is in progress; otherwise stop this case.
2. From the FreeTrust admin settlement workflow, issue the explicitly approved full refund; do not use the Stripe Dashboard.
3. Verify the buyer receives the exact approved amount including the applicable buyer fee; verify seller recovery follows the existing transfer-reversal rule and uses stable idempotency.
4. Confirm the order/ledger/refund request reach the expected terminal state and the Stripe refund/reversal identifiers and audit metadata match the same order.

**Pass:** one refund, correct charge/currency/amount and seller recovery, no duplicate mutation, and no unresolved reconciliation state.

## Case 4 — Basket checkout from an approved pilot seller

1. Add one approved €5.00 EUR item from an allowlisted pilot seller to a fresh basket and check out through the held basket path. The normal buyer fee applies; confirm the aggregate charge stays under the approved cap.
2. Verify exactly one buyer charge, the correct basket parent, one line-scoped settlement ledger entry, the allocated 5% buyer fee and 5% seller/platform fee, and no payout before the item lifecycle allows release.
3. Complete delivery/receipt through the normal flow and wait for the ordinary release gate.
4. Verify the expected line-scoped Connect settlement action and payout reconciliation, line finalization, correct parent-order terminal status, and the agreed ₮100 `complete_order` reward is issued at most once for that seller in the basket.

**Pass:** one buyer charge, line-scoped records, correct seller/amount, one payout, and at most one seller reward.

## Case 5 — Seller-created €5 custom order

1. Have an approved pilot seller create a real €5.00 EUR custom proposal for a consenting buyer, with complete delivery terms.
2. Verify the buyer acceptance page presents those exact terms. Accept once and verify the server records an immutable amount/terms snapshot before held Stripe Checkout.
3. Complete payment and verify the paid webhook/session matches seller, buyer, EUR amount, order identity, and accepted snapshot.
4. Complete the actual delivery and ordinary buyer review/acceptance flow; verify the expected settlement action and payout reconciliation, with terminal audit state only after eligibility.

**Pass:** no editable-after-acceptance terms, no mismatched checkout/webhook, no duplicate session charge or payout, and correct held release.

## Stop and escalation conditions

Stop the remaining cases and preserve evidence if any case produces an unexpected amount/currency/fee, unallowlisted seller, over-cap order, duplicate provider object, missing transfer/reversal/refund evidence, external dashboard refund, chargeback, premature release, or `reconciliation_required` state. Do not manually “fix” ledger rows, retry a provider mutation, delete test data, or widen pilot configuration; escalate for an explicitly approved reconciliation plan.
