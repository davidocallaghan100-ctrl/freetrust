export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createAdminClient } from '@/lib/supabase/admin'
import { claimStripeEvent, completeStripeEvent } from '@/lib/settlement/stripe-events'
import { failPaidPayout, confirmPaidPayout, isHeldPayoutEventAllowed, writeSettlementAudit } from '@/lib/settlement/held-payout'
import { handleStripeAccountUpdated } from '@/lib/stripe/account-updated'

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

export async function POST(req: NextRequest) {
  if (!stripe) return NextResponse.json({ error: 'Payments not configured' }, { status: 503 })
  const secret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET
  if (!secret) return NextResponse.json({ error: 'Stripe Connect webhook is not configured' }, { status: 503 })
  const body = await req.text()
  const signature = req.headers.get('stripe-signature')
  if (!signature) return NextResponse.json({ error: 'Missing stripe-signature header' }, { status: 400 })

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, signature, secret)
  } catch (error) {
    return NextResponse.json({ error: `Webhook signature verification failed: ${error instanceof Error ? error.message : 'invalid signature'}` }, { status: 400 })
  }

  if (!['account.updated', 'payout.paid', 'payout.failed', 'transfer.reversed'].includes(event.type)) {
    return NextResponse.json({ received: true, ignored: true })
  }
  if (!event.account) {
    return NextResponse.json({ error: 'Connect settlement event is missing its connected account' }, { status: 503 })
  }
  try {
    const accountId = event.account
    if (event.type === 'account.updated') {
      await handleStripeAccountUpdated(createAdminClient(), event.data.object as Stripe.Account)
      return NextResponse.json({ received: true })
    }
    const db = createAdminClient()
    const identities = await resolveConnectEventPilotIdentities(db, event, accountId)
    if (!isHeldPayoutEventAllowed(event.livemode, identities)) {
      if (identities.length > 0 && event.livemode === true) {
        return NextResponse.json({ error: 'Live Connect settlement event is not authorized for this seller or pilot cap' }, { status: 503 })
      }
      return NextResponse.json({ received: true, ignored: true })
    }
    const claimed = await claimStripeEvent(event)
    if (!claimed) return NextResponse.json({ received: true, duplicate: true })

    switch (event.type) {
      case 'payout.paid': {
        if (!accountId) throw new Error('payout.paid event is missing connected account')
        const payout = event.data.object as Stripe.Payout
        await confirmPaidPayout(db, payout.id, accountId)
        break
      }
      case 'payout.failed': {
        if (!accountId) throw new Error('payout.failed event is missing connected account')
        const payout = event.data.object as Stripe.Payout
        await failPaidPayout(db, payout.id, accountId, payout.failure_code ?? null)
        break
      }
      case 'transfer.reversed': {
        const transfer = event.data.object as Stripe.Transfer
        const destinationId = typeof transfer.destination === 'string' ? transfer.destination : transfer.destination?.id
        if (destinationId !== accountId) throw new Error('Connect reversal transfer destination does not match its event account')
        const reversals = await listAllTransferReversals(stripe, transfer.id)
        for (const reversal of reversals.data) {
          await handleTransferReversal(db, accountId, transfer.id, reversal)
        }
        break
      }
      default:
        break
    }

    await completeStripeEvent(event.id, 'processed')
    return NextResponse.json({ received: true })
  } catch (error) {
    console.error(`[Stripe Connect Webhook] ${event.type} failed:`, error)
    return NextResponse.json({ error: 'Connect webhook handler failed' }, { status: 500 })
  }
}

async function resolveConnectEventPilotIdentities(
  db: ReturnType<typeof createAdminClient>,
  event: Stripe.Event,
  accountId: string | null,
) {
  if (event.livemode === false) return []

  if (event.type === 'payout.paid' || event.type === 'payout.failed') {
    if (!accountId) return []
    const { data: profile, error: profileError } = await db.from('profiles')
      .select('id').eq('stripe_account_id', accountId).maybeSingle()
    if (profileError) throw profileError
    if (!profile) return []
    const payout = event.data.object as Stripe.Payout
    const { data: ledgerRows, error: ledgerError } = await db.from('settlement_ledger')
      .select('seller_id, gross_amount_cents, original_amount_cents, amount_cents')
      .eq('payout_id', payout.id)
      .eq('stripe_account_id', accountId)
      .eq('seller_id', profile.id)
    if (ledgerError) throw ledgerError
    return (ledgerRows ?? []).map(row => ({
      sellerId: row.seller_id as string | null,
      amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
    }))
  }

  if (event.type === 'transfer.reversed') {
    const transfer = event.data.object as Stripe.Transfer
    let query = db.from('settlement_ledger')
      .select('seller_id, stripe_account_id, gross_amount_cents, original_amount_cents, amount_cents')
      .eq('transfer_id', transfer.id)
      .eq('stripe_account_id', accountId)
    const { data: ledgerRows, error: ledgerError } = await query
    if (ledgerError) throw ledgerError
    return (ledgerRows ?? []).map(row => ({
      sellerId: row.seller_id as string | null,
      amountCents: Number(row.gross_amount_cents ?? row.original_amount_cents ?? row.amount_cents),
    }))
  }

  return []
}

async function handleTransferReversal(
  db: ReturnType<typeof createAdminClient>,
  accountId: string,
  transferId: string,
  reversal: Stripe.TransferReversal,
) {
  if (!reversal.id || reversal.transfer !== transferId || !Number.isSafeInteger(reversal.amount) || reversal.amount <= 0) {
    throw new Error('Stripe Connect transfer reversal identity or amount is invalid')
  }
  const { data: ledger, error } = await db.from('settlement_ledger')
    .select('id, order_id, charge_id, state, transfer_reversal_id, original_amount_cents, amount_cents, stripe_account_id')
    .eq('transfer_id', transferId)
    .eq('stripe_account_id', accountId)
    .maybeSingle()
  if (error) throw error
  if (!ledger) return

  const externalRefundId = reversal.metadata?.external_refund_id
  const externalLedgerId = reversal.metadata?.settlement_ledger_id
  if (externalRefundId || externalLedgerId) {
    if (!externalRefundId || externalLedgerId !== ledger.id) {
      throw new Error('External refund reversal metadata does not match the connected-account settlement row')
    }
    const { data: evidence, error: evidenceError } = await db.from('settlement_unallocated_refunds')
      .select('order_id, charge_id').eq('refund_id', externalRefundId).maybeSingle()
    if (evidenceError) throw evidenceError
    if (!evidence || evidence.order_id !== ledger.order_id || evidence.charge_id !== ledger.charge_id) {
      throw new Error('External refund reversal has no matching quarantined refund evidence')
    }
    const { data: resolution, error: resolutionError } = await db.from('settlement_unallocated_refund_resolutions')
      .select('state, result').eq('refund_id', externalRefundId).eq('order_id', ledger.order_id).maybeSingle()
    if (resolutionError) throw resolutionError
    if (!resolution) throw new Error('External refund reversal has no matching allocation resolution')
    if (resolution.state === 'completed') {
      const results = Array.isArray(resolution.result) ? resolution.result as Array<Record<string, unknown>> : []
      const match = results.find(result => result.ledger_id === ledger.id && result.reversal_id === reversal.id)
      if (!match || Number(match.actual_seller_reversal_cents) !== reversal.amount) {
        throw new Error('Completed external refund allocation does not match its Stripe transfer reversal')
      }
    } else if (!['processing', 'failed'].includes(resolution.state)) {
      throw new Error('External refund reversal allocation has an unknown state')
    }
    // The allocation service reads all Stripe reversal pages and persists the
    // exact result atomically. Never classify this recovery as a chargeback.
    return
  }

  const refundRequestId = reversal.metadata?.settlement_refund_id
  if (refundRequestId) {
    const { data: refundUpdate, error: refundUpdateError } = await db.from('settlement_refunds')
      .select('id, order_id, ledger_id, state, seller_reversal_amount_cents, stripe_transfer_reversal_id')
      .eq('id', refundRequestId)
      .eq('ledger_id', ledger.id)
      .eq('order_id', ledger.order_id)
      .maybeSingle()
    if (refundUpdateError) throw refundUpdateError
    if (!refundUpdate || Number(refundUpdate.seller_reversal_amount_cents) !== reversal.amount
      || (refundUpdate.stripe_transfer_reversal_id && refundUpdate.stripe_transfer_reversal_id !== reversal.id)) {
      throw new Error('Stripe transfer reversal does not match the recorded settlement refund request')
    }
    if (refundUpdate.state === 'succeeded') return
    if (!['pending', 'reversal_succeeded'].includes(refundUpdate.state)) {
      throw new Error('Stripe transfer reversal refund request is not active')
    }
    const { data: updated, error: updateError } = await db.from('settlement_refunds').update({
      stripe_transfer_reversal_id: reversal.id,
      state: 'reversal_succeeded', updated_at: new Date().toISOString(),
    }).eq('id', refundRequestId).eq('ledger_id', ledger.id).eq('order_id', ledger.order_id)
      .in('state', ['pending', 'reversal_succeeded']).select('id').maybeSingle()
    if (updateError) throw updateError
    if (!updated) {
      const { data: current, error: currentError } = await db.from('settlement_refunds')
        .select('state, stripe_transfer_reversal_id').eq('id', refundRequestId).maybeSingle()
      if (currentError || current?.state !== 'succeeded' || current.stripe_transfer_reversal_id !== reversal.id) {
        throw new Error('Settlement refund changed before the Connect reversal could be recorded')
      }
    }
    return
  }

  const disputeId = reversal.metadata?.stripe_dispute_id
  if (!disputeId) {
    throw new Error('Unknown Stripe transfer reversal metadata requires manual reconciliation')
  }
  const { data: disputeSnapshot, error: snapshotError } = await db.from('settlement_dispute_snapshots')
    .select('ledger_id, charge_id').eq('dispute_id', disputeId).eq('charge_id', ledger.charge_id).eq('ledger_id', ledger.id).maybeSingle()
  if (snapshotError) throw snapshotError
  if (!disputeSnapshot) {
    throw new Error('Stripe dispute reversal has no saved dispute snapshot for this settlement line')
  }
  const { data: eventRows, error: disputeEventError } = await db.from('settlement_dispute_events')
    .select('stripe_event_id').eq('dispute_id', disputeId).eq('charge_id', ledger.charge_id).limit(1)
  if (disputeEventError) throw disputeEventError
  if (!eventRows?.length) throw new Error('Stripe dispute reversal has no matching dispute event evidence')

  const { data: ledgerUpdate, error: ledgerUpdateError } = await db.from('settlement_ledger')
    .update({ state: 'chargeback', transfer_reversal_id: reversal.id, updated_at: new Date().toISOString() })
    .eq('id', ledger.id)
    .eq('transfer_id', transferId)
    .eq('stripe_account_id', accountId)
    .in('state', ['held', 'release_pending', 'released', 'payout_failed', 'chargeback'])
    .select('id')
    .maybeSingle()
  if (ledgerUpdateError) throw ledgerUpdateError
  if (!ledgerUpdate) {
    const { data: current, error: currentError } = await db.from('settlement_ledger')
      .select('state, transfer_reversal_id').eq('id', ledger.id).eq('transfer_id', transferId).eq('stripe_account_id', accountId).maybeSingle()
    if (currentError || current?.state !== 'chargeback' || current.transfer_reversal_id !== reversal.id) {
      throw new Error('Settlement row changed before the connected-account dispute reversal could be recorded')
    }
    return
  }
  const { error: orderUpdateError } = await db.from('orders').update({ status: 'chargeback_open', updated_at: new Date().toISOString() }).eq('id', ledger.order_id)
  if (orderUpdateError) throw orderUpdateError
  await writeSettlementAudit(db, {
    who: 'system', what: 'seller_transfer_reversed', orderId: ledger.order_id,
    beforeState: ledger.state, afterState: 'chargeback_open', metadata: { stripe_account_id: accountId, transfer_id: transferId, reversal_id: reversal.id, stripe_dispute_id: disputeId },
  })
}

async function listAllTransferReversals(stripe: Stripe, transferId: string) {
  const data: Stripe.TransferReversal[] = []
  let startingAfter: string | undefined
  do {
    const page = await stripe.transfers.listReversals(transferId, {
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    data.push(...page.data)
    startingAfter = page.has_more ? page.data[page.data.length - 1]?.id : undefined
    if (page.has_more && !startingAfter) throw new Error(`Could not paginate transfer reversals for ${transferId}`)
  } while (startingAfter)
  return { data }
}
