import type Stripe from 'stripe'
import { createAdminClient } from '@/lib/supabase/admin'

type AdminClient = ReturnType<typeof createAdminClient>
export type StripeWebhookClaim =
  | { status: 'claimed'; leaseToken: string }
  | { status: 'processed' }
  | { status: 'busy' }

export async function claimStripeWebhookEvent(
  admin: AdminClient,
  event: Pick<Stripe.Event, 'id' | 'type'>,
): Promise<StripeWebhookClaim> {
  const { data, error } = await admin.rpc('claim_stripe_webhook_event', {
    p_event_id: event.id,
    p_event_type: event.type,
  })
  if (error) throw new Error(`Could not claim Stripe event receipt: ${error.message}`)
  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== 'object') throw new Error('Stripe event claim returned an invalid response')
  const result = row as { claim_status?: unknown; lease_token?: unknown }
  if (result.claim_status === 'claimed' && typeof result.lease_token === 'string') {
    return { status: 'claimed', leaseToken: result.lease_token }
  }
  if (result.claim_status === 'processed') return { status: 'processed' }
  if (result.claim_status === 'busy') return { status: 'busy' }
  throw new Error('Stripe event claim returned an unknown status')
}

export async function completeStripeWebhookEvent(admin: AdminClient, eventId: string, leaseToken: string): Promise<void> {
  const { data, error } = await admin.rpc('complete_stripe_webhook_event', { p_event_id: eventId, p_lease_token: leaseToken })
  if (error) throw new Error(`Could not complete Stripe event receipt: ${error.message}`)
  if (data !== true) throw new Error('Stripe event receipt was not in a processing state')
}

export async function failStripeWebhookEvent(
  admin: AdminClient,
  eventId: string,
  leaseToken: string,
  error: unknown,
): Promise<void> {
  // Keep receipt rows free of Stripe payloads, customer details, and exception
  // messages which can sometimes contain object identifiers or response data.
  const message = error instanceof Error ? `handler_error:${error.name}` : 'handler_error:unknown'
  const { error: updateError } = await admin.rpc('fail_stripe_webhook_event', {
    p_event_id: eventId,
    p_lease_token: leaseToken,
    p_error: message.slice(0, 1000),
  })
  if (updateError) throw new Error(`Could not release Stripe event receipt: ${updateError.message}`)
}
