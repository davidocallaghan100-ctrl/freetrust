export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createAdminClient } from '@/lib/supabase/admin'
import { confirmPaidPayout, failPaidPayout, heldPayoutsEnabled, isHeldPayoutFlowEnabled, releaseHeldOrder } from '@/lib/settlement/held-payout'
import { FREETRUST_ADMIN_EMAILS } from '@/lib/admin/emails'
import { insertNotification } from '@/lib/notifications/insert'

const MAX_ORDERS_PER_RUN = 100
const MAX_PAYOUTS_PER_RUN = 200
const MAX_OVERDUE_ALERTS_PER_RUN = 100
const MAX_RELEASE_RETRIES_PER_RUN = 100

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

export async function GET(request: NextRequest) {
  const secret = request.headers.get('x-internal-secret')
    || request.headers.get('authorization')?.replace('Bearer ', '')
  if (!secret || secret !== process.env.INTERNAL_API_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!heldPayoutsEnabled()) return NextResponse.json({ skipped: true, reason: 'feature_disabled' })
  if (!stripe || !isHeldPayoutFlowEnabled()) {
    return NextResponse.json({ error: 'Marketplace settlement automation is unavailable for the configured Stripe environment or held-payout pilot' }, { status: 503 })
  }

  const db = createAdminClient()
  const now = new Date().toISOString()
  const results: Array<{ id: string; action: string; ok: boolean; detail?: string }> = []

  const { data: dueOrders, error: ordersError } = await db.from('orders')
    .select('id, status')
    .eq('status', 'delivered')
    .neq('type', 'product_basket')
    .lte('review_deadline_at', now)
    .limit(MAX_ORDERS_PER_RUN)
  if (ordersError) return NextResponse.json({ error: 'Could not load due marketplace orders' }, { status: 500 })

  for (const order of dueOrders ?? []) {
    try {
      const release = await releaseHeldOrder({
        stripe, db, orderId: order.id, actor: 'system', reason: 'Review deadline elapsed',
      })
      results.push({ id: order.id, action: 'auto_release', ok: true, detail: release.status })
    } catch (error) {
      console.error(`[marketplace-settlements] order ${order.id} auto-release failed`, error)
      results.push({ id: order.id, action: 'auto_release', ok: false, detail: error instanceof Error ? error.message : 'Unknown error' })
    }
  }

  const { data: dueBasketItems, error: basketItemsError } = await db.from('order_items')
    .select('id, order_id, settlement_ledger!inner(id, state, payout_id)')
    .in('delivery_status', ['delivered', 'completed'])
    .lte('review_deadline_at', now)
    .in('settlement_ledger.state', ['held', 'release_pending'])
    .is('settlement_ledger.payout_id', null)
    .order('review_deadline_at', { ascending: true })
    .limit(MAX_ORDERS_PER_RUN)
  if (basketItemsError) return NextResponse.json({ error: 'Could not load due basket items for payout release', results }, { status: 500 })
  const actionableBasketItems = Array.from(new Map((dueBasketItems ?? []).map(item => [
    item.id as string,
    { id: item.id as string, order_id: item.order_id as string },
  ])).values())
  const basketOrderIds = Array.from(new Set(actionableBasketItems.map(item => item.order_id)))
  const { data: basketOrders, error: basketOrdersError } = basketOrderIds.length
    ? await db.from('orders').select('id, type, status').in('id', basketOrderIds)
    : { data: [], error: null }
  if (basketOrdersError) return NextResponse.json({ error: 'Could not load due basket order states', results }, { status: 500 })
  const eligibleBasketOrders = new Map((basketOrders ?? [])
    .filter(order => order.type === 'product_basket' && ['paid_held', 'release_pending', 'payout_failed'].includes(order.status))
    .map(order => [order.id as string, order]))
  for (const item of actionableBasketItems) {
    const order = eligibleBasketOrders.get(item.order_id as string)
    if (!order) continue
    try {
      const release = await releaseHeldOrder({
        stripe, db, orderId: item.order_id as string, orderLineId: item.id as string,
        actor: 'system', reason: 'Basket item review deadline elapsed',
      })
      results.push({ id: item.id as string, action: 'auto_release_basket_item', ok: true, detail: release.status })
    } catch (error) {
      console.error(`[marketplace-settlements] basket item ${item.id} auto-release failed`, error)
      results.push({ id: item.id as string, action: 'auto_release_basket_item', ok: false, detail: error instanceof Error ? error.message : 'Unknown error' })
    }
  }

  const { data: stalledReleases, error: stalledError } = await db.from('settlement_ledger')
    .select('id, order_id, order_line_id')
    .eq('state', 'release_pending')
    .is('payout_id', null)
    .limit(MAX_RELEASE_RETRIES_PER_RUN)
  if (stalledError) return NextResponse.json({ error: 'Could not load payout releases awaiting provider creation', results }, { status: 500 })

  const releaseKeys = Array.from(new Map((stalledReleases ?? []).map(row => [
    `${row.order_id}:${row.order_line_id ?? ''}`,
    { orderId: row.order_id as string, orderLineId: row.order_line_id as string | null },
  ])).values())
  for (const target of releaseKeys) {
    try {
      const release = await releaseHeldOrder({
        stripe, db, orderId: target.orderId, orderLineId: target.orderLineId ?? undefined,
        actor: 'system', reason: 'Retry payout creation after interrupted settlement run',
      })
      results.push({ id: target.orderId, action: 'retry_release_creation', ok: true, detail: release.status })
    } catch (error) {
      console.error(`[marketplace-settlements] payout creation retry failed for order ${target.orderId}`, error)
      results.push({ id: target.orderId, action: 'retry_release_creation', ok: false, detail: error instanceof Error ? error.message : 'Unknown error' })
    }
  }

  const { data: pendingPayouts, error: payoutRowsError } = await db.from('settlement_ledger')
    .select('payout_id, stripe_account_id')
    .eq('state', 'release_pending')
    .not('payout_id', 'is', null)
    .limit(MAX_PAYOUTS_PER_RUN)
  if (payoutRowsError) return NextResponse.json({ error: 'Could not load pending seller payouts', results }, { status: 500 })

  const payoutPairs = Array.from(new Map((pendingPayouts ?? []).map(row => [
    `${row.stripe_account_id}:${row.payout_id}`,
    { accountId: row.stripe_account_id, payoutId: row.payout_id as string },
  ])).values())
  for (const { accountId, payoutId } of payoutPairs) {
    try {
      const payout = await stripe.payouts.retrieve(payoutId, {}, { stripeAccount: accountId })
      if (payout.status === 'paid') await confirmPaidPayout(db, payout.id, accountId)
      else if (payout.status === 'failed' || payout.status === 'canceled') {
        await failPaidPayout(db, payout.id, accountId, payout.failure_code ?? payout.status)
      }
      results.push({ id: payoutId, action: 'reconcile_payout', ok: true, detail: payout.status })
    } catch (error) {
      console.error(`[marketplace-settlements] payout ${payoutId} reconciliation failed`, error)
      results.push({ id: payoutId, action: 'reconcile_payout', ok: false, detail: error instanceof Error ? error.message : 'Unknown error' })
    }
  }

  const overdueBefore = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
  const { data: overdueRows, error: overdueError } = await db.from('settlement_ledger')
    .select('id, order_id, amount_cents, currency, created_at')
    .in('state', ['held', 'release_pending', 'payout_failed'])
    .lte('created_at', overdueBefore)
    .is('overdue_alerted_at', null)
    .limit(MAX_OVERDUE_ALERTS_PER_RUN)
  if (overdueError) return NextResponse.json({ error: 'Could not load overdue held settlement rows', results }, { status: 500 })

  if (overdueRows?.length) {
    const { data: adminProfiles, error: adminsError } = await db.from('profiles')
      .select('id, email')
      .in('email', [...FREETRUST_ADMIN_EMAILS])
    if (adminsError) return NextResponse.json({ error: 'Could not load settlement administrators', results }, { status: 500 })
    const adminIds = (adminProfiles ?? []).map(profile => profile.id as string).filter(Boolean)

    for (const row of overdueRows) {
      const alertAt = new Date().toISOString()
      const { data: claimed, error: claimError } = await db.from('settlement_ledger')
        .update({ overdue_alerted_at: alertAt, updated_at: alertAt })
        .eq('id', row.id)
        .is('overdue_alerted_at', null)
        .select('id')
        .maybeSingle()
      if (claimError) {
        console.error(`[marketplace-settlements] overdue alert claim failed for ${row.id}`, claimError)
        continue
      }
      if (!claimed) continue

      const ageDays = Math.floor((Date.now() - new Date(row.created_at).getTime()) / (24 * 60 * 60 * 1000))
      let delivered = false
      for (const adminId of adminIds) {
        const notification = await insertNotification({
          userId: adminId,
          type: 'settlement',
          title: 'Marketplace funds held over 60 days',
          body: `Settlement row ${row.id} for order ${row.order_id} remains unresolved after ${ageDays} days (${row.currency.toUpperCase()} ${(Number(row.amount_cents) / 100).toFixed(2)}).`,
          link: '/admin/settlements',
        })
        delivered = delivered || notification.inserted
      }

      if (!delivered) {
        await db.from('settlement_ledger').update({ overdue_alerted_at: null, updated_at: new Date().toISOString() })
          .eq('id', row.id).eq('overdue_alerted_at', alertAt)
        console.error(`[marketplace-settlements] no admin notification delivered for overdue row ${row.id}`)
      } else {
        results.push({ id: row.id, action: 'overdue_alert', ok: true, detail: 'Admin notification sent' })
      }
    }
  }

  return NextResponse.json({ processed: results.length, results })
}
