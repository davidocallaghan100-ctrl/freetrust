import type Stripe from 'stripe'
import { createAdminClient } from '@/lib/supabase/admin'

export async function claimStripeEvent(event: Stripe.Event): Promise<boolean> {
  const db = createAdminClient()
  const { data: inserted, error: insertError } = await db.from('stripe_webhook_events').insert({
    event_id: event.id, type: event.type, account_id: event.account ?? null, result: 'processing',
  }).select('event_id').maybeSingle()
  if (!insertError && inserted) return true
  if (insertError?.code !== '23505') throw new Error(`Could not claim Stripe event ${event.id}: ${insertError?.message ?? 'no row returned'}`)

  const { data: previous, error: lookupError } = await db.from('stripe_webhook_events')
    .select('processed_at, received_at').eq('event_id', event.id).maybeSingle()
  if (lookupError) throw lookupError
  if (previous?.processed_at) return false
  const staleBefore = new Date(Date.now() - 5 * 60 * 1000).toISOString()
  const { data: reclaimed, error: reclaimError } = await db.from('stripe_webhook_events').update({
    received_at: new Date().toISOString(), result: 'retrying',
  }).eq('event_id', event.id).is('processed_at', null).lt('received_at', staleBefore).select('event_id').maybeSingle()
  if (reclaimError) throw reclaimError
  if (reclaimed) return true
  throw new Error(`Stripe event ${event.id} is already being processed; request retry`)
}

export async function completeStripeEvent(eventId: string, result: string) {
  const { error } = await createAdminClient().from('stripe_webhook_events')
    .update({ processed_at: new Date().toISOString(), result }).eq('event_id', eventId)
  if (error) throw error
}
