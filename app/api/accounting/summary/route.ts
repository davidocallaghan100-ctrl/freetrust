export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { buildSellerAccountingEntries } from '@/lib/orders/accounting'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

export async function GET(req: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { searchParams } = new URL(req.url)
    const year = parseInt(searchParams.get('year') ?? String(new Date().getFullYear()), 10)

    const admin = createAdminClient()

    // Fetch completed/delivered orders for this seller in the given year
    const startOfYear = `${year}-01-01T00:00:00.000Z`
    const endOfYear   = `${year + 1}-01-01T00:00:00.000Z`

    const [{ data: sellerOrders, error }, { data: basketOrders, error: basketOrdersError }] = await Promise.all([
      admin
      .from('orders')
      .select('*')
      .eq('seller_id', user.id)
      .in('status', ['completed', 'delivered', 'paid'])
      .gte('created_at', startOfYear)
      .lt('created_at', endOfYear)
      .order('created_at', { ascending: true }),
      admin.from('orders').select('*')
        .eq('type', 'product_basket')
        .in('status', ['completed', 'delivered', 'paid'])
        .gte('created_at', startOfYear)
        .lt('created_at', endOfYear)
        .order('created_at', { ascending: true }),
    ])

    if (error || basketOrdersError) {
      console.error('[accounting/summary]', error)
      return NextResponse.json({ error: 'Failed to fetch orders' }, { status: 500 })
    }

    const orders = [...(sellerOrders ?? []), ...(basketOrders ?? [])]
    const basketOrderIds = (basketOrders ?? []).map(order => order.id as string)
    const { data: basketLines, error: basketLinesError } = basketOrderIds.length
      ? await admin.from('order_items').select('*').in('order_id', basketOrderIds).eq('seller_id', user.id)
      : { data: [], error: null }
    if (basketLinesError) {
      console.error('[accounting/summary] basket lines query failed:', basketLinesError)
      return NextResponse.json({ error: 'Failed to fetch basket sales' }, { status: 500 })
    }
    const entries = buildSellerAccountingEntries(orders as Array<Record<string, unknown>>, (basketLines ?? []) as Array<Record<string, unknown>>, user.id)
    if (!entries) return NextResponse.json({ error: 'Some order amounts cannot be reconciled; accounting summary is unavailable.' }, { status: 409 })

    // Fetch buyer names for the recent invoices list
    const buyerIds = Array.from(new Set(entries.map(entry => entry.buyerId).filter((id): id is string => Boolean(id))))
    const buyerMap: Record<string, string> = {}
    if (buyerIds.length > 0) {
      const { data: profiles } = await admin
        .from('profiles')
        .select('id, full_name')
        .in('id', buyerIds)
      for (const p of profiles ?? []) {
        buyerMap[p.id as string] = (p.full_name as string) || 'Unknown'
      }
    }

    // Build monthly breakdown
    const monthly: Array<{
      month: number
      monthName: string
      orders: number
      grossCents: number
      feeCents: number
      netCents: number
    }> = Array.from({ length: 12 }, (_, i) => ({
      month: i + 1,
      monthName: MONTH_NAMES[i],
      orders: 0,
      grossCents: 0,
      feeCents: 0,
      netCents: 0,
    }))

    for (const entry of entries) {
      const month = new Date(entry.date).getUTCMonth() // Keep grouping aligned with the UTC year/date-range filter.

      monthly[month].orders    += 1
      monthly[month].grossCents += entry.earnings.grossCents
      monthly[month].feeCents   += entry.earnings.sellerFeeCents
      monthly[month].netCents   += entry.earnings.sellerPayoutCents
    }

    // Yearly totals
    const totals = monthly.reduce(
      (acc, m) => ({
        orders: acc.orders + m.orders,
        grossCents: acc.grossCents + m.grossCents,
        feeCents:   acc.feeCents   + m.feeCents,
        netCents:   acc.netCents   + m.netCents,
      }),
      { orders: 0, grossCents: 0, feeCents: 0, netCents: 0 }
    )

    // Recent invoices (last 10 completed orders)
    const recentInvoices = entries
      .slice(-10)
      .reverse()
      .map((entry) => {
        return {
          id:            entry.id,
          invoiceNumber: entry.invoiceNumber,
          date:          entry.date,
          itemTitle:     entry.itemTitle,
          buyerName:     buyerMap[entry.buyerId ?? ''] ?? 'Unknown',
          grossCents:    entry.earnings.grossCents,
          feeCents:      entry.earnings.sellerFeeCents,
          netCents:      entry.earnings.sellerPayoutCents,
          status:        entry.status,
        }
      })

    return NextResponse.json({
      year,
      monthly,
      totals,
      recentInvoices,
    })
  } catch (err) {
    console.error('[accounting/summary]', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
