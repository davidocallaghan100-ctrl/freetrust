export type FinanceMetric = {
  label: string
  symbol: string
  note: string
  status: 'Awaiting verified source' | 'Reconciliation pending'
}

export const FINANCE_METRICS: readonly FinanceMetric[] = [
  { label: 'GMV', symbol: '€', note: 'Order lifecycle and currency basis not reconciled', status: 'Awaiting verified source' },
  { label: 'Recognised platform revenue', symbol: '▥', note: 'No verified production revenue aggregate', status: 'Reconciliation pending' },
  { label: 'Commission revenue', symbol: '%', note: 'Fee snapshots are not recognised revenue', status: 'Reconciliation pending' },
  { label: 'Subscription revenue', symbol: '♛', note: 'No reconciled subscription revenue source', status: 'Awaiting verified source' },
  { label: 'Advertising revenue', symbol: '↗', note: 'Paid-ad spend is reported separately, not as revenue', status: 'Awaiting verified source' },
  { label: 'Refunds & chargebacks', symbol: '↩', note: 'Provider outcomes are not reconciled in this overview', status: 'Reconciliation pending' },
  { label: 'Escrow & seller liabilities', symbol: '⬡', note: 'Held funds remain separate from platform revenue', status: 'Awaiting verified source' },
  { label: 'Operating costs', symbol: '⚙', note: 'No verified operating-cost source', status: 'Reconciliation pending' },
  { label: 'Net profit', symbol: '∑', note: 'Not calculated until revenue and operating costs are reconciled', status: 'Reconciliation pending' },
]
