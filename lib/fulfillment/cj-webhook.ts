import 'server-only'
import type Stripe from 'stripe'
import { encryptCjRecipient } from './cj-recipient-crypto'

export const CJ_CHECKOUT_TYPE = 'cj_supplier_product'

const CJ_ORDER_FIELDS = 'id,buyer_id,catalogue_id,cj_order_number,stripe_session_id,stripe_payment_intent_id,amount_cents,currency,status,cj_step'
const ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type CjOrderRecord = {
  id: string
  buyer_id: string
  catalogue_id: string
  cj_order_number: string
  stripe_session_id: string | null
  stripe_payment_intent_id: string | null
  amount_cents: number
  currency: string
  status: string
  cj_step: string
}

type CjCheckoutShippingDetails = NonNullable<
  NonNullable<Stripe.Checkout.Session['collected_information']>['shipping_details']
>

type CjWebhookResult = 'ignored' | 'paid' | 'already_recorded' | 'cancelled' | 'refund_required'

function paymentIntentId(session: Stripe.Checkout.Session): string | null {
  if (typeof session.payment_intent === 'string') return session.payment_intent || null
  if (session.payment_intent && typeof session.payment_intent === 'object') return session.payment_intent.id || null
  return null
}

function metadataOrderId(session: Stripe.Checkout.Session): string | null {
  const id = session.metadata?.cj_supplier_order_id
  return typeof id === 'string' && ORDER_ID_PATTERN.test(id) ? id : null
}

async function getOrder(admin: any, id: string): Promise<CjOrderRecord> {
  const { data, error } = await admin
    .from('cj_supplier_orders')
    .select(CJ_ORDER_FIELDS)
    .eq('id', id)
    .maybeSingle()
  if (error) throw new Error('CJ supplier order lookup failed')
  if (!data) throw new Error('CJ supplier order was not found for this Stripe session')
  return data as CjOrderRecord
}

async function markPaidWithoutFulfilment(
  admin: any,
  order: CjOrderRecord,
  session: Stripe.Checkout.Session,
  reason: string,
  paymentId: string | null,
  now: Date,
) {
  const update: Record<string, unknown> = {
    status: 'refund_required',
    cj_step: 'reconciliation_required',
    last_error_code: reason,
    paid_at: now.toISOString(),
    updated_at: now.toISOString(),
  }
  if (paymentId && (!order.stripe_payment_intent_id || order.stripe_payment_intent_id === paymentId)) {
    update.stripe_payment_intent_id = paymentId
  }
  const { data, error } = await admin
    .from('cj_supplier_orders')
    .update(update)
    .eq('id', order.id)
    .eq('stripe_session_id', session.id)
    .in('status', ['checkout_pending', 'cancelled'])
    .select('id')
    .maybeSingle()
  if (error) throw new Error('CJ paid order requires refund reconciliation')
  if (!data) throw new Error('CJ paid order state changed during refund reconciliation')
}

function validPaidSession(session: Stripe.Checkout.Session, order: CjOrderRecord, paymentId: string | null): boolean {
  const metadata = session.metadata ?? {}
  return session.mode === 'payment'
    && session.status === 'complete'
    && paymentId !== null
    && session.amount_total === Number(order.amount_cents)
    && session.currency?.toLowerCase() === 'eur'
    && metadata.type === CJ_CHECKOUT_TYPE
    && metadata.cj_supplier_order_id === order.id
    && metadata.buyer_id === order.buyer_id
    && metadata.catalogue_id === order.catalogue_id
    && order.currency.toLowerCase() === 'eur'
}

function recipientInput(session: Stripe.Checkout.Session) {
  // Stripe moved shipping_details under collected_information in newer API
  // versions. Keep the legacy field fallback because CJ Checkout sessions can
  // still emit the explicitly configured 2024-04-10 response shape.
  const legacyShipping = (session as Stripe.Checkout.Session & {
    shipping_details?: CjCheckoutShippingDetails | null
  }).shipping_details
  const shipping = session.collected_information?.shipping_details ?? legacyShipping
  const address = shipping?.address
  return {
    name: shipping?.name,
    address1: address?.line1,
    address2: address?.line2,
    city: address?.city,
    province: '',
    county: address?.state,
    postalCode: address?.postal_code,
    countryCode: address?.country,
    phone: session.customer_details?.phone,
    email: session.customer_details?.email ?? session.customer_email,
  }
}

/**
 * Record an authenticated Stripe Checkout payment for the CJ-only order table.
 * This does not call CJ; the gated cron worker owns supplier submission.
 */
export async function recordCjCheckoutCompleted(
  admin: any,
  session: Stripe.Checkout.Session,
  options: {
    encryptRecipient?: (value: unknown) => string
    now?: () => Date
  } = {},
): Promise<CjWebhookResult> {
  if (session.metadata?.type !== CJ_CHECKOUT_TYPE) return 'ignored'
  if (session.payment_status !== 'paid') return 'ignored'

  const id = metadataOrderId(session)
  if (!id) throw new Error('CJ Checkout Session has no valid supplier order reference')

  const order = await getOrder(admin, id)
  if (order.stripe_session_id !== session.id) throw new Error('CJ Stripe session does not match its stored supplier order')

  const paymentId = paymentIntentId(session)
  const now = (options.now ?? (() => new Date()))()
  const validSession = validPaidSession(session, order, paymentId)

  if (order.status !== 'checkout_pending') {
    if (validSession && order.stripe_payment_intent_id === paymentId && order.status !== 'cancelled') return 'already_recorded'
    if (order.status === 'cancelled') {
      await markPaidWithoutFulfilment(admin, order, session, 'paid_session_order_mismatch', paymentId, now)
      return 'refund_required'
    }
    throw new Error('Paid CJ Checkout Session conflicts with an already-settled supplier order')
  }

  if (!validSession) {
    await markPaidWithoutFulfilment(admin, order, session, 'paid_session_order_mismatch', paymentId, now)
    return 'refund_required'
  }

  let ciphertext: string
  try {
    ciphertext = (options.encryptRecipient ?? encryptCjRecipient)(recipientInput(session))
  } catch {
    await markPaidWithoutFulfilment(admin, order, session, 'recipient_unavailable', paymentId, now)
    return 'refund_required'
  }

  const { data: updated, error: updateError } = await admin
    .from('cj_supplier_orders')
    .update({
      status: 'paid',
      cj_step: 'ready_to_create',
      stripe_payment_intent_id: paymentId,
      recipient_ciphertext: ciphertext,
      paid_at: now.toISOString(),
      last_error_code: null,
      updated_at: now.toISOString(),
    })
    .eq('id', order.id)
    .eq('stripe_session_id', session.id)
    .eq('status', 'checkout_pending')
    .select('id')
    .maybeSingle()

  if (updateError) throw new Error('CJ payment could not be recorded')
  if (updated) return 'paid'

  const latest = await getOrder(admin, id)
  if (latest.stripe_session_id === session.id && latest.stripe_payment_intent_id === paymentId
    && latest.status !== 'checkout_pending' && latest.status !== 'cancelled') {
    return 'already_recorded'
  }
  if (latest.stripe_session_id === session.id && ['checkout_pending', 'cancelled'].includes(latest.status)) {
    await markPaidWithoutFulfilment(admin, latest, session, 'paid_session_race_requires_refund', paymentId, now)
    return 'refund_required'
  }
  throw new Error('CJ payment state changed unexpectedly')
}

/** Mark an unpaid CJ checkout expired without touching seller orders or discounts. */
export async function recordCjCheckoutExpired(
  admin: any,
  session: Stripe.Checkout.Session,
  options: { now?: () => Date } = {},
): Promise<CjWebhookResult> {
  if (session.metadata?.type !== CJ_CHECKOUT_TYPE) return 'ignored'
  const id = metadataOrderId(session)
  if (!id) throw new Error('Expired CJ Checkout Session has no valid supplier order reference')
  const order = await getOrder(admin, id)
  if (order.stripe_session_id !== session.id) throw new Error('Expired CJ Stripe session does not match its stored supplier order')

  const now = (options.now ?? (() => new Date()))()
  if (session.payment_status === 'paid') {
    if (['checkout_pending', 'cancelled'].includes(order.status)) {
      await markPaidWithoutFulfilment(admin, order, session, 'paid_checkout_expired', paymentIntentId(session), now)
      return 'refund_required'
    }
    return 'already_recorded'
  }
  if (order.status !== 'checkout_pending') return order.status === 'cancelled' ? 'cancelled' : 'already_recorded'

  const { data: updated, error } = await admin
    .from('cj_supplier_orders')
    .update({ status: 'cancelled', cj_step: 'awaiting_payment', last_error_code: null, updated_at: now.toISOString() })
    .eq('id', order.id)
    .eq('stripe_session_id', session.id)
    .eq('status', 'checkout_pending')
    .select('id')
    .maybeSingle()
  if (error) throw new Error('Expired CJ checkout could not be recorded')
  return updated ? 'cancelled' : 'already_recorded'
}
