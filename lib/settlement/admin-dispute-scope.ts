export type AdminAppDispute = {
  id: string
  order_id: string
  order_item_id: string | null
  status: string
  resolved_in_favour_of: string | null
  resolved_at: string | null
  closed_at: string | null
  created_at?: string | null
}

export type SettlementLineScope = {
  order_id: string
  order_line_id: string | null
}

function newestFirst(disputes: AdminAppDispute[]): AdminAppDispute | null {
  return [...disputes].sort((a, b) => {
    const aCreated = a.created_at ? Date.parse(a.created_at) : 0
    const bCreated = b.created_at ? Date.parse(b.created_at) : 0
    return bCreated - aCreated
  })[0] ?? null
}

/**
 * Attach an app dispute only to its matching settlement line. Legacy disputes
 * without an item id remain order-wide and therefore visible on every line.
 */
export function selectAppDisputeForSettlementLine(
  line: SettlementLineScope,
  disputes: AdminAppDispute[],
): AdminAppDispute | null {
  const forOrder = disputes.filter(dispute => dispute.order_id === line.order_id)
  const orderWide = forOrder.filter(dispute => dispute.order_item_id === null)
  const lineScoped = line.order_line_id
    ? forOrder.filter(dispute => dispute.order_item_id === line.order_line_id)
    : []
  const isOpen = (dispute: AdminAppDispute) => dispute.closed_at === null

  // An active legacy order-wide case blocks all lines, so show it ahead of
  // any narrower case. Otherwise prefer the matching line's case.
  return newestFirst(orderWide.filter(isOpen))
    ?? newestFirst(lineScoped.filter(isOpen))
    ?? newestFirst(lineScoped)
    ?? newestFirst(orderWide)
}
