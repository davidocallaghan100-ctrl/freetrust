import { calculateFeeCentsAtRate, MARKETPLACE_FEE_POLICY } from '../fees/config.ts'
import { sellerEarningsCents, type SellerEarningsCents } from './amounts.ts'

type Row = Record<string, unknown>

export type SellerAccountingEntry = {
  id: string
  sellerId: string
  invoiceNumber: string | null
  date: string
  buyerId: string | null
  itemTitle: string
  type: string
  status: string
  lineCount: number
  earnings: SellerEarningsCents
}

function integerCents(value: unknown): number | null {
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

/** Resolve the seller's immutable earnings from one persisted basket line. */
export function basketLineEarningsCents(line: Row): SellerEarningsCents | null {
  const grossCents = integerCents(line.subtotal_cents)
  if (grossCents === null || grossCents < 0) return null

  const fee = integerCents(line.seller_fee_cents)
  const payout = integerCents(line.seller_payout_cents)
  const platformFee = integerCents(line.platform_fee_cents)
  const buyerFee = integerCents(line.buyer_fee_cents)
  const buyerRate = integerCents(line.buyer_fee_rate_bps)
  const rate = integerCents(line.seller_fee_rate_bps)
  const version = typeof line.fee_policy_version === 'string' ? line.fee_policy_version : null
  const hasVersionedSnapshot = version !== null || rate !== null || buyerRate !== null || fee !== null

  if (hasVersionedSnapshot) {
    const expectedFee = calculateFeeCentsAtRate(grossCents, MARKETPLACE_FEE_POLICY.sellerRateBps)
    if (version !== MARKETPLACE_FEE_POLICY.version
      || rate !== MARKETPLACE_FEE_POLICY.sellerRateBps
      || buyerRate !== MARKETPLACE_FEE_POLICY.buyerRateBps
      || fee === null || payout === null || buyerFee === null || buyerFee < 0 || expectedFee === null
      || fee !== expectedFee || payout !== grossCents - fee
      || (platformFee !== null && platformFee !== fee)) return null
    return { grossCents, sellerFeeCents: fee, sellerPayoutCents: payout }
  }

  // Historical basket rows used platform_fee_cents as the seller-fee alias.
  const savedFee = fee ?? platformFee
  if (savedFee !== null) {
    const savedPayout = payout ?? (grossCents - savedFee)
    if (!Number.isSafeInteger(savedPayout) || savedFee < 0 || savedFee > grossCents
      || savedPayout < 0 || savedFee + savedPayout !== grossCents) return null
    return { grossCents, sellerFeeCents: savedFee, sellerPayoutCents: savedPayout }
  }

  // Rows with no fee fields predate durable basket snapshots; retain the same
  // legacy product rule used by single-item seller accounting.
  return sellerEarningsCents({ type: 'product', amount: grossCents })
}

/**
 * Produce one accounting row per seller transaction. A basket can contain
 * multiple lines for the same seller, so its line-level snapshots are summed
 * only after each line independently reconciles.
 */
export function buildSellerAccountingEntries(
  orders: Row[],
  basketLines: Row[],
  sellerId: string,
): SellerAccountingEntry[] | null {
  const parents = new Map(orders.map(order => [String(order.id), order]))
  const entries: SellerAccountingEntry[] = []

  for (const order of orders) {
    if (order.type === 'product_basket' || String(order.seller_id ?? '') !== sellerId) continue
    const earnings = sellerEarningsCents(order)
    if (!earnings) return null
    entries.push({
      id: String(order.id),
      sellerId,
      invoiceNumber: typeof order.invoice_number === 'string' ? order.invoice_number : null,
      date: String(order.created_at ?? ''),
      buyerId: typeof order.buyer_id === 'string' ? order.buyer_id : null,
      itemTitle: typeof order.title === 'string' && order.title ? order.title : 'Order',
      type: String(order.type ?? 'service'),
      status: String(order.status ?? ''),
      lineCount: 1,
      earnings,
    })
  }

  const basketGroups = new Map<string, Row[]>()
  for (const line of basketLines) {
    const parentId = String(line.order_id ?? '')
    const parent = parents.get(parentId)
    if (!parent || parent.type !== 'product_basket' || String(line.seller_id ?? '') !== sellerId) continue
    const group = basketGroups.get(parentId) ?? []
    group.push(line)
    basketGroups.set(parentId, group)
  }

  for (const [parentId, lines] of basketGroups) {
    let grossCents = 0
    let sellerFeeCents = 0
    let sellerPayoutCents = 0
    for (const line of lines) {
      const earnings = basketLineEarningsCents(line)
      if (!earnings) return null
      grossCents += earnings.grossCents
      sellerFeeCents += earnings.sellerFeeCents
      sellerPayoutCents += earnings.sellerPayoutCents
    }
    if (![grossCents, sellerFeeCents, sellerPayoutCents].every(Number.isSafeInteger)
      || sellerFeeCents + sellerPayoutCents !== grossCents) return null

    const parent = parents.get(parentId)!
    entries.push({
      id: parentId,
      sellerId,
      invoiceNumber: typeof parent.invoice_number === 'string' ? parent.invoice_number : null,
      date: String(parent.created_at ?? ''),
      buyerId: typeof parent.buyer_id === 'string' ? parent.buyer_id : null,
      itemTitle: lines.length === 1
        ? String(lines[0].title ?? 'Product')
        : `Basket items (${lines.length} lines)`,
      type: 'product_basket',
      status: String(parent.status ?? ''),
      lineCount: lines.length,
      earnings: { grossCents, sellerFeeCents, sellerPayoutCents },
    })
  }

  return entries.sort((left, right) => new Date(left.date).getTime() - new Date(right.date).getTime())
}
