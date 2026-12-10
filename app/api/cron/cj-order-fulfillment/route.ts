import { NextRequest, NextResponse } from 'next/server'
import { CjDropshippingClient } from '@/lib/fulfillment/cj-client'
import { isCjLiveOrderProcessingEnabled } from '@/lib/fulfillment/cj-catalogue'
import { decryptCjRecipient } from '@/lib/fulfillment/cj-recipient-crypto'
import { processClaimedCjSupplierOrder, type ClaimedCjSupplierOrder } from '@/lib/fulfillment/cj-order-processor'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const noStore = { headers: { 'Cache-Control': 'no-store, private' } }

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, ...noStore })
  }

  // This route is intentionally inert until every live order/payment gate and
  // server-only credential is explicitly configured. No CJ call occurs here.
  if (!isCjLiveOrderProcessingEnabled()) {
    return NextResponse.json({ skipped: true, reason: 'cj_live_processing_disabled' }, noStore)
  }

  try {
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('claim_cj_supplier_orders', {
      p_limit: 1,
      p_lease_seconds: 600,
    })
    if (error) {
      console.error('[CJ Fulfillment Cron] Claim RPC failed')
      return NextResponse.json({ error: 'CJ order claim failed' }, { status: 503, ...noStore })
    }

    const order = Array.isArray(data) ? data[0] as ClaimedCjSupplierOrder | undefined : undefined
    if (!order) return NextResponse.json({ claimed: 0, processed: 0 }, noStore)

    const result = await processClaimedCjSupplierOrder(order, {
      client: new CjDropshippingClient(),
      decryptRecipient: decryptCjRecipient,
      updateOrder: async (orderId, claimToken, update) => {
        const { data: updated, error: updateError } = await admin
          .from('cj_supplier_orders')
          .update(update)
          .eq('id', orderId)
          .eq('status', 'processing')
          .eq('cj_claim_token', claimToken)
          .select('id')
          .maybeSingle()
        if (updateError) throw new Error('CJ order state could not be persisted')
        if (!updated) throw new Error('CJ order processing lease was lost')
      },
    })

    return NextResponse.json({ claimed: 1, processed: 1, result }, noStore)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown_error'
    console.error('[CJ Fulfillment Cron] Processing failed:', reason.slice(0, 120))
    return NextResponse.json({ error: 'CJ order processing failed' }, { status: 500, ...noStore })
  }
}
