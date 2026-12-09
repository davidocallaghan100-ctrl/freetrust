export type FinanceMetric = {
  label: string
  symbol: string
  note: string
  status: 'Awaiting verified source' | 'Source not connected' | 'Owner-entered' | 'No owner entries yet' | 'Separate liability' | 'Needs reconciliation' | 'Not calculated'
}

export const FINANCE_METRICS: readonly FinanceMetric[] = [
  { label: 'GMV', symbol: '€', note: 'No verified order lifecycle and currency aggregate is connected.', status: 'Source not connected' },
  { label: 'Recognised platform revenue', symbol: '▥', note: 'No verified production revenue aggregate is connected.', status: 'Source not connected' },
  { label: 'Commission revenue', symbol: '%', note: 'Fee snapshots are not recognised revenue; no verified aggregate is connected.', status: 'Source not connected' },
  { label: 'Subscription revenue', symbol: '♛', note: 'Owner-entered subscription costs are not subscription revenue.', status: 'Source not connected' },
  { label: 'Advertising revenue', symbol: '↗', note: 'Paid-ad spend and prepaid advertiser funds are reported separately, not as revenue.', status: 'Source not connected' },
  { label: 'Refunds & chargebacks', symbol: '↩', note: 'Provider outcomes are not verified in this financial overview.', status: 'Source not connected' },
  { label: 'Escrow & seller liabilities', symbol: '⬡', note: 'Held funds remain separate from platform revenue.', status: 'Separate liability' },
  { label: 'Operating costs', symbol: '⚙', note: 'Owner-entered recurring subscription run-rate is displayed separately; it is not audited operating spend.', status: 'No owner entries yet' },
  { label: 'Net profit', symbol: '∑', note: 'Not calculated without verified revenue and reconciled operating expenses.', status: 'Not calculated' },
]
