export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { writeSettlementAudit } from '@/lib/settlement/held-payout'

// Record the admin's decision only. Provider-confirmed refund or payout events
// are responsible for finalizing settlement/order state and closing the case.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response

  try {
    const { id } = await params
    const body = await request.json().catch(() => null) as { in_favour_of?: unknown; admin_notes?: unknown } | null
    const outcome = body?.in_favour_of
    const notes = typeof body?.admin_notes === 'string' ? body.admin_notes.trim() : ''
    if (!['buyer', 'seller', 'split'].includes(String(outcome))) {
      return NextResponse.json({ error: 'in_favour_of must be buyer, seller, or split' }, { status: 400 })
    }
    if (!notes || notes.length > 2000) {
      return NextResponse.json({ error: 'A decision reason of 1–2000 characters is required' }, { status: 400 })
    }

    const db = createAdminClient()
    const { data: dispute, error: fetchError } = await db.from('disputes')
      .select('id, order_id, order_item_id, status, resolved_in_favour_of, closed_at')
      .eq('id', id).maybeSingle()
    if (fetchError) return NextResponse.json({ error: 'Could not load dispute' }, { status: 500 })
    if (!dispute) return NextResponse.json({ error: 'Dispute not found' }, { status: 404 })
    if (dispute.closed_at || dispute.status === 'resolved') return NextResponse.json({ error: 'Dispute is already closed' }, { status: 409 })

    const now = new Date().toISOString()
    let updateQuery = db.from('disputes').update({
      status: 'reviewing',
      resolved_in_favour_of: outcome,
      admin_notes: notes,
      resolved_by: auth.user.id,
      resolved_at: now,
      updated_at: now,
    }).eq('id', id).eq('order_id', dispute.order_id)
    updateQuery = dispute.order_item_id
      ? updateQuery.eq('order_item_id', dispute.order_item_id)
      : updateQuery.is('order_item_id', null)
    const { data: updated, error: updateError } = await updateQuery.is('closed_at', null)
      .select('id, order_id, order_item_id, status, resolved_in_favour_of, admin_notes, resolved_by, resolved_at')
      .maybeSingle()
    if (updateError || !updated) {
      return NextResponse.json({ error: updateError?.message ?? 'Dispute state changed; refresh and retry' }, { status: 409 })
    }

    await writeSettlementAudit(db, {
      who: auth.user.id,
      what: 'dispute_decision_recorded',
      orderId: dispute.order_id,
      beforeState: dispute.status,
      afterState: 'reviewing',
      metadata: { dispute_id: id, order_item_id: dispute.order_item_id, decision: outcome, reason: notes },
    })

    return NextResponse.json({ dispute: updated, decision_recorded: true, settlement_finalized: false })
  } catch (error) {
    console.error('[POST /api/disputes/[id]/resolve]', error)
    return NextResponse.json({ error: 'Could not record the dispute decision' }, { status: 500 })
  }
}
