import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { sendEmail } from '@/lib/email/send'
import {
  processClaimedCjRefundNotice,
  processClaimedCjSupplierRefund,
  type ClaimedCjRefundNoticeOrder,
  type ClaimedCjRefundOrder,
} from '@/lib/fulfillment/cj-refund-worker'
import {
  createOrReconcileCjRefund,
  type CjRefundStripeClient,
  type CjRefundStripeSummary,
} from '@/lib/fulfillment/cj-refunds'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const noStore = { headers: { 'Cache-Control': 'no-store, private' } }
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

function makeStripeRefundClient(client: Stripe): CjRefundStripeClient {
  return {
    refunds: {
      retrieve: async (refundId) => await client.refunds.retrieve(refundId) as unknown as CjRefundStripeSummary,
      list: async (params) => {
        const response = await client.refunds.list(params)
        return { data: response.data as unknown as CjRefundStripeSummary[], has_more: response.has_more }
      },
      create: async (params, options) => await client.refunds.create(params, options) as unknown as CjRefundStripeSummary,
    },
  }
}

async function claimOne(admin: ReturnType<typeof createAdminClient>, rpcName: string) {
  return admin.rpc(rpcName, { p_limit: 1, p_lease_seconds: 600 })
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, ...noStore })
  }

  if (process.env.CJ_REFUND_AUTOMATION_ENABLED !== 'true') {
    return NextResponse.json({ skipped: true, reason: 'cj_refund_automation_disabled' }, noStore)
  }

  const canRefund = Boolean(stripe)
  const canNotify = Boolean(process.env.RESEND_API_KEY?.trim())
  if (!canRefund && !canNotify) {
    return NextResponse.json({ error: 'CJ refund processor is not configured' }, { status: 503, ...noStore })
  }

  try {
    const admin = createAdminClient()
    let refund = { claimed: 0, outcome: 'skipped' as string }
    let notice = { claimed: 0, outcome: 'skipped' as string }

    // Process only rows returned by the service-role CJ-table claim RPC. No
    // generic marketplace order table or CJ supplier API is touched here.
    if (stripe) {
      const { data, error } = await claimOne(admin, 'claim_cj_supplier_refunds')
      if (error) {
        console.error('[CJ Refund Cron] Refund claim RPC failed')
        return NextResponse.json({ error: 'CJ refund claim failed' }, { status: 503, ...noStore })
      }
      const claimed = Array.isArray(data) ? data[0] as ClaimedCjRefundOrder | undefined : undefined
      if (claimed) {
        const result = await processClaimedCjSupplierRefund(claimed, {
          refund: (order) => createOrReconcileCjRefund(order, makeStripeRefundClient(stripe)),
          updateOrder: async (orderId, claimToken, update) => {
            const { data: updated, error: updateError } = await admin
              .from('cj_supplier_orders')
              .update(update)
              .eq('id', orderId)
              .eq('status', 'refund_processing')
              .eq('refund_claim_token', claimToken)
              .select('id')
              .maybeSingle()
            if (updateError || !updated) throw new Error('CJ refund claim could not be persisted')
          },
        })
        refund = { claimed: 1, outcome: result.outcome }
      }
    }

    if (canNotify) {
      const { data, error } = await claimOne(admin, 'claim_cj_supplier_refund_notices')
      if (error) {
        console.error('[CJ Refund Cron] Notice claim RPC failed')
        return NextResponse.json({ error: 'CJ refund notice claim failed' }, { status: 503, ...noStore })
      }
      const claimed = Array.isArray(data) ? data[0] as ClaimedCjRefundNoticeOrder | undefined : undefined
      if (claimed) {
        const result = await processClaimedCjRefundNotice(claimed, {
          sendNotice: async (input) => sendEmail({
            type: 'cj_refund_notice',
            userId: input.buyerId,
            payload: {
              orderTitle: input.orderTitle,
              amountCents: input.amountCents,
              orderId: input.orderId,
            },
          }),
          updateNotice: async (orderId, claimToken, update) => {
            const { data: updated, error: updateError } = await admin
              .from('cj_supplier_orders')
              .update(update)
              .eq('id', orderId)
              .eq('status', 'refunded')
              .eq('refund_notice_status', 'sending')
              .eq('refund_notice_claim_token', claimToken)
              .select('id')
              .maybeSingle()
            if (updateError || !updated) throw new Error('CJ refund notice claim could not be persisted')
          },
        })
        notice = { claimed: 1, outcome: result.outcome }
      }
    }

    return NextResponse.json({ refund, notice }, noStore)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown_error'
    console.error('[CJ Refund Cron] Processing failed:', reason.slice(0, 120))
    return NextResponse.json({ error: 'CJ refund processing failed' }, { status: 500, ...noStore })
  }
}
