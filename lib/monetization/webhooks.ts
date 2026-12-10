import Stripe from 'stripe'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid } from '@/lib/monetization/access'
import { expectedExistingSubscriptionOwnerContext } from '@/lib/monetization/subscriptionOwnerContext'
import {
  isOwnerType,
  isPlanAllowedForOwner,
  isMonetizationPlan,
  isBillingInterval,
  resolvePlanForStripePrice,
  type MonetizationOwnerType,
} from '@/lib/monetization/plans'
import {
  assertStripeEventLivemode,
  chargePaymentLookupKeys,
  closedDisputeOutcome,
  eventTimestamp,
  invoicePaidEventAction,
  invoicePaymentLinkFields,
  invoiceSubscriptionPaymentState,
  latestChargeIdFromPaymentIntent,
  refundedChargeOutcome,
  shouldApplyStripeEventState as shouldApplyEventState,
  type InvoicePaymentStatus,
  type MonetizationPaymentState,
} from '@/lib/monetization/stripeEventState'

const SUBSCRIPTION_TYPE = 'freetrust_account_subscription'

const PAYMENT_STATE_PRIORITY: Record<MonetizationPaymentState, number> = {
  paid: 0,
  unpaid: 1,
  past_due: 2,
  requires_action: 3,
  refunded: 4,
  disputed: 5,
  revoked: 6,
}

const INVOICE_STATUS_PRIORITY: Record<InvoicePaymentStatus, number> = {
  paid: 0,
  failed: 1,
  refunded: 2,
  disputed: 3,
  uncollectible: 4,
}

type AdminClient = ReturnType<typeof createAdminClient>
type ExpectedOwner = { ownerType: MonetizationOwnerType; ownerId: string }
type OwnerMetadata = {
  ownerType: MonetizationOwnerType
  ownerId: string
  createdBy: string | null
  intentId: string | null
}

function objectId(value: string | { id: string } | null | undefined): string | null {
  if (typeof value === 'string') return value
  return value && typeof value.id === 'string' ? value.id : null
}

function isoFromUnix(value: number | null | undefined): string | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value * 1000).toISOString()
    : null
}

function assertSubscriptionOwnerContext(
  row: Record<string, unknown> | null | undefined,
  livemode: boolean,
  context: string,
  expectedOwner?: ExpectedOwner,
  expectedCustomerId?: string,
): { ownerType: MonetizationOwnerType; ownerId: string; customerId: string } {
  const ownerType = row?.owner_type
  const ownerId = row?.owner_id
  const plan = row?.plan_key
  const customerId = row?.stripe_customer_id
  if (
    !row
    || !isOwnerType(ownerType)
    || !isUuid(ownerId)
    || !isMonetizationPlan(plan)
    || !isPlanAllowedForOwner(plan, ownerType)
    || typeof customerId !== 'string'
  ) {
    throw new Error(`${context} has invalid FreeTrust subscription ownership`)
  }
  if (ownerType === 'personal' && row.created_by !== ownerId) {
    throw new Error(`${context} personal owner does not match its authenticated creator`)
  }
  if (row.livemode !== livemode) {
    throw new Error(`${context} Stripe livemode does not match the stored subscription`)
  }
  if (expectedOwner && (ownerType !== expectedOwner.ownerType || ownerId !== expectedOwner.ownerId)) {
    throw new Error(`${context} owner does not match the stored subscription`)
  }
  if (expectedCustomerId && customerId !== expectedCustomerId) {
    throw new Error(`${context} customer does not match the stored subscription`)
  }
  return { ownerType, ownerId, customerId }
}

async function updateSubscriptionPaymentState(
  admin: AdminClient,
  subscriptionId: string,
  paymentState: MonetizationPaymentState,
  eventCreated: number,
  livemode: boolean,
  extra: Record<string, unknown> = {},
  expectedOwner?: ExpectedOwner,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: current, error: lookupError } = await admin
      .from('monetization_subscriptions')
      .select('id, owner_type, owner_id, plan_key, stripe_customer_id, livemode, payment_state, last_payment_event_created_at')
      .eq('stripe_subscription_id', subscriptionId)
      .eq('livemode', livemode)
      .maybeSingle()
    if (lookupError) throw lookupError
    if (!current) throw new Error(`FreeTrust subscription ${subscriptionId} is missing while applying payment state`)
    assertSubscriptionOwnerContext(current, livemode, `FreeTrust subscription ${subscriptionId}`, expectedOwner)

    if (!shouldApplyEventState(
      current.last_payment_event_created_at,
      eventCreated,
      current.payment_state,
      paymentState,
      PAYMENT_STATE_PRIORITY,
    )) return true

    let update = admin
      .from('monetization_subscriptions')
      .update({
        payment_state: paymentState,
        last_payment_event_created_at: eventCreated,
        livemode,
        ...extra,
        updated_at: new Date().toISOString(),
      })
      .eq('id', current.id)
      .eq('livemode', livemode)
    const previousTimestamp = eventTimestamp(current.last_payment_event_created_at)
    update = previousTimestamp === null
      ? update.is('last_payment_event_created_at', null)
      : update.eq('last_payment_event_created_at', previousTimestamp)
    const { data, error } = await update.select('id').maybeSingle()
    if (error) throw error
    if (data) return true
    // A concurrent event won the compare-and-set. Re-read and re-evaluate its
    // timestamp/state instead of silently dropping a more restrictive event.
  }
  throw new Error(`Concurrent payment-state updates for FreeTrust subscription ${subscriptionId}; retry Stripe event`)
}

function subscriptionPeriods(subscription: Stripe.Subscription, item?: Stripe.SubscriptionItem) {
  // Older pinned Stripe API versions expose period fields on Subscription;
  // current SDK types place them on each SubscriptionItem.
  const legacy = subscription as Stripe.Subscription & {
    current_period_start?: number | null
    current_period_end?: number | null
  }
  const currentItem = item ?? subscription.items.data[0]
  return {
    start: currentItem?.current_period_start ?? legacy.current_period_start ?? null,
    end: currentItem?.current_period_end ?? legacy.current_period_end ?? null,
  }
}

function parseOwnerMetadata(metadata: Stripe.Metadata | null | undefined): OwnerMetadata | null {
  if (!metadata || metadata.type !== SUBSCRIPTION_TYPE) return null
  const ownerType = metadata.owner_type
  const ownerId = metadata.owner_id
  if (!isOwnerType(ownerType) || !isUuid(ownerId)) return null
  const createdBy = metadata.created_by || null
  if (createdBy && !isUuid(createdBy)) return null
  if (ownerType === 'personal' && createdBy && createdBy !== ownerId) return null
  return {
    ownerType,
    ownerId,
    createdBy,
    intentId: metadata.subscription_intent_id || null,
  }
}

async function getIntentOwner(admin: AdminClient, intentId: string | null, livemode: boolean): Promise<{
  owner: OwnerMetadata
  customerId: string
  priceId: string
  plan: 'professional' | 'business'
  billingInterval: 'month' | 'year'
} | null> {
  if (!intentId) return null
  const { data: intent, error } = await admin
    .from('monetization_checkout_intents')
    .select('id, owner_type, owner_id, created_by, stripe_customer_id, stripe_price_id, plan_key, billing_interval, status, livemode')
    .eq('id', intentId)
    .eq('livemode', livemode)
    .maybeSingle()
  if (error) throw error
  if (
    !intent
    || !isOwnerType(intent.owner_type)
    || !isUuid(intent.owner_id)
    || !isMonetizationPlan(intent.plan_key)
    || !isBillingInterval(intent.billing_interval)
    || !isPlanAllowedForOwner(intent.plan_key, intent.owner_type)
    || !isUuid(intent.created_by)
    || (intent.owner_type === 'personal' && intent.created_by !== intent.owner_id)
    || intent.livemode !== livemode
    || typeof intent.stripe_customer_id !== 'string'
    || typeof intent.stripe_price_id !== 'string'
  ) {
    return null
  }
  return {
    owner: {
      ownerType: intent.owner_type,
      ownerId: intent.owner_id,
      createdBy: intent.created_by,
      intentId: intent.id,
    },
    customerId: intent.stripe_customer_id,
    priceId: intent.stripe_price_id,
    plan: intent.plan_key,
    billingInterval: intent.billing_interval,
  }
}

async function loadOrCreateSubscriptionRow(
  admin: AdminClient,
  subscription: Stripe.Subscription,
  eventCreated: number,
  livemode: boolean,
): Promise<{ row: Record<string, unknown>; plan: 'professional' | 'business'; billingInterval: 'month' | 'year' } | null> {
  assertStripeEventLivemode(subscription, livemode, `Stripe subscription ${subscription.id}`)

  const firstItem = subscription.items.data[0]
  if (!firstItem || subscription.items.data.length !== 1) {
    throw new Error(`Unsupported subscription item count for ${subscription.id}`)
  }
  const priceId = objectId(firstItem.price)
  if (!priceId) throw new Error(`Subscription ${subscription.id} has no current Stripe Price ID`)

  const configuredPlan = resolvePlanForStripePrice(priceId)
  const { data: existing, error: existingError } = await admin
    .from('monetization_subscriptions')
    .select('id, owner_type, owner_id, created_by, plan_key, stripe_customer_id, stripe_price_id, livemode, last_stripe_event_created_at, scheduled_price_id')
    .eq('stripe_subscription_id', subscription.id)
    .eq('livemode', livemode)
    .maybeSingle()
  if (existingError) throw existingError

  const parsedMetadataOwner = parseOwnerMetadata(subscription.metadata)
  if (!parsedMetadataOwner && !existing) return null
  if (!parsedMetadataOwner && existing && (!isOwnerType(existing.owner_type) || !isUuid(existing.owner_id))) {
    throw new Error(`Stored FreeTrust subscription ${subscription.id} has invalid ownership`)
  }
  const ownerFromMetadata: OwnerMetadata = parsedMetadataOwner ?? {
    ownerType: existing!.owner_type as MonetizationOwnerType,
    ownerId: existing!.owner_id as string,
    createdBy: typeof existing!.created_by === 'string' ? existing!.created_by : null,
    intentId: null,
  }
  const customerId = objectId(subscription.customer)
  if (!customerId) throw new Error(`FreeTrust subscription ${subscription.id} has no Stripe customer`)
  if (!configuredPlan || !isPlanAllowedForOwner(configuredPlan.plan, ownerFromMetadata.ownerType)) {
    throw new Error(`Subscription ${subscription.id} uses an unconfigured or disallowed FreeTrust Price`)
  }

  const intent = await getIntentOwner(admin, ownerFromMetadata.intentId, livemode)
  let owner: OwnerMetadata
  if (existing) {
    const ownerContext = expectedExistingSubscriptionOwnerContext(ownerFromMetadata, customerId, intent)
    const storedOwner = assertSubscriptionOwnerContext(
      existing,
      livemode,
      `FreeTrust subscription ${subscription.id}`,
      ownerContext.expectedOwner,
      ownerContext.expectedCustomerId,
    )
    if (intent && (
      intent.owner.ownerType !== ownerFromMetadata.ownerType
      || intent.owner.ownerId !== ownerFromMetadata.ownerId
      || intent.customerId !== customerId
      || storedOwner.ownerType !== intent.owner.ownerType
      || storedOwner.ownerId !== intent.owner.ownerId
    )) {
      throw new Error(`FreeTrust subscription ${subscription.id} does not match its checkout intent`)
    }
    if (ownerFromMetadata.createdBy && existing.created_by !== ownerFromMetadata.createdBy) {
      throw new Error(`FreeTrust subscription ${subscription.id} creator does not match Stripe metadata`)
    }
    if (existing.stripe_price_id !== priceId && existing.scheduled_price_id !== priceId) {
      throw new Error(`FreeTrust subscription ${subscription.id} changed price without a stored scheduled change`)
    }
    owner = {
      ownerType: storedOwner.ownerType,
      ownerId: storedOwner.ownerId,
      createdBy: typeof existing.created_by === 'string' ? existing.created_by : null,
      intentId: intent?.owner.intentId ?? null,
    }
  } else {
    if (!intent) throw new Error(`FreeTrust subscription ${subscription.id} has no valid checkout intent`)
    if (
      intent.owner.ownerType !== ownerFromMetadata.ownerType
      || intent.owner.ownerId !== ownerFromMetadata.ownerId
      || intent.customerId !== customerId
      || intent.priceId !== priceId
      || intent.plan !== configuredPlan.plan
      || intent.billingInterval !== configuredPlan.billingInterval
    ) {
      throw new Error(`New FreeTrust subscription ${subscription.id} does not match its checkout intent price`)
    }
    owner = intent.owner
  }
  if (owner.ownerType === 'personal' && owner.createdBy !== owner.ownerId) {
    throw new Error(`FreeTrust subscription ${subscription.id} personal owner does not match its creator`)
  }

  const plan = configuredPlan.plan
  const billingInterval = configuredPlan.billingInterval
  const invoiceId = objectId(subscription.latest_invoice as string | Stripe.Invoice | null)
  const periods = subscriptionPeriods(subscription, firstItem)
  const baseValues = {
    owner_type: owner.ownerType,
    owner_id: owner.ownerId,
    created_by: owner.createdBy,
    plan_key: plan,
    billing_interval: billingInterval,
    status: subscription.status,
    currency: 'eur',
    stripe_customer_id: customerId,
    stripe_subscription_id: subscription.id,
    stripe_price_id: priceId,
    stripe_latest_invoice_id: invoiceId,
    current_period_start: isoFromUnix(periods.start),
    current_period_end: isoFromUnix(periods.end),
    cancel_at_period_end: subscription.cancel_at_period_end,
    canceled_at: isoFromUnix(subscription.canceled_at),
    ended_at: isoFromUnix(subscription.ended_at),
    last_stripe_event_created_at: eventCreated,
    livemode,
    updated_at: new Date().toISOString(),
  }

  if (existing) {
    if (
      existing.owner_type !== owner.ownerType
      || existing.owner_id !== owner.ownerId
      || existing.stripe_customer_id !== customerId
    ) {
      throw new Error(`FreeTrust subscription ${subscription.id} ownership changed unexpectedly`)
    }
    // New subscription rows must be exactly backed by the originating
    // checkout intent. Existing subscriptions may later use an approved new
    // Price after an authenticated plan change.
  }

  const activatedScheduledChange = existing?.scheduled_price_id === priceId
  const values = {
    ...baseValues,
    ...(activatedScheduledChange ? {
      scheduled_plan_key: null,
      scheduled_billing_interval: null,
      scheduled_price_id: null,
      scheduled_change_at: null,
      stripe_schedule_id: null,
    } : {}),
  }

  if (existing) {
    const currentEventCreated = eventTimestamp(existing.last_stripe_event_created_at)
    if (currentEventCreated !== null && currentEventCreated >= eventCreated) {
      return { row: existing, plan, billingInterval }
    }
    let update = admin
      .from('monetization_subscriptions')
      .update(values)
      .eq('id', existing.id)
      .eq('livemode', livemode)
    update = existing.last_stripe_event_created_at == null
      ? update.is('last_stripe_event_created_at', null)
      : update.lt('last_stripe_event_created_at', eventCreated)
    const { data: updated, error } = await update.select('*').maybeSingle()
    if (error) throw error
    return { row: updated ?? existing, plan, billingInterval }
  }

  const { data: inserted, error: insertError } = await admin
    .from('monetization_subscriptions')
    .insert(values)
    .select('*')
    .single()
  if (insertError) {
    // A second Stripe event for this same subscription may have inserted the
    // row between the read and insert. Re-read and apply only if this event is
    // newer; all other constraints remain fail-closed for Stripe retry.
    if (insertError.code === '23505') {
      const { data: raced, error: racedError } = await admin
        .from('monetization_subscriptions')
        .select('id, owner_type, owner_id, created_by, plan_key, stripe_customer_id, stripe_price_id, livemode, last_stripe_event_created_at, scheduled_price_id')
        .eq('stripe_subscription_id', subscription.id)
        .eq('livemode', livemode)
        .maybeSingle()
      if (racedError) throw racedError
      if (raced) return await loadOrCreateSubscriptionRow(admin, subscription, eventCreated, livemode)
    }
    throw insertError
  }
  return { row: inserted, plan, billingInterval }
}

async function syncCheckoutSession(
  admin: AdminClient,
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  eventCreated: number,
  livemode: boolean,
) {
  if (session.metadata?.type !== SUBSCRIPTION_TYPE) return false
  assertStripeEventLivemode(session, livemode, `Stripe checkout session ${session.id}`)
  const intentId = session.metadata.subscription_intent_id
  const intent = await getIntentOwner(admin, intentId, livemode)
  if (!intent || intent.customerId !== objectId(session.customer)) {
    throw new Error(`Subscription checkout ${session.id} is not backed by a valid FreeTrust intent`)
  }
  const sessionOwner = parseOwnerMetadata(session.metadata)
  if (!sessionOwner || sessionOwner.ownerType !== intent.owner.ownerType || sessionOwner.ownerId !== intent.owner.ownerId) {
    throw new Error(`Subscription checkout ${session.id} metadata does not match its intent`)
  }
  if (
    session.client_reference_id !== intent.owner.intentId
    || session.metadata.plan !== intent.plan
    || session.metadata.billing_interval !== intent.billingInterval
  ) {
    throw new Error(`Subscription checkout ${session.id} does not match its intent plan`)
  }
  if (session.mode !== 'subscription' || !session.subscription) {
    throw new Error(`Subscription checkout ${session.id} has no Stripe subscription`)
  }

  const stripeSubscriptionId = objectId(session.subscription as string | Stripe.Subscription)
  if (!stripeSubscriptionId) throw new Error(`Subscription checkout ${session.id} has an invalid subscription reference`)
  const subscription = await stripe.subscriptions.retrieve(stripeSubscriptionId)
  const synced = await loadOrCreateSubscriptionRow(admin, subscription, eventCreated, livemode)
  if (!synced) throw new Error(`Stripe subscription ${stripeSubscriptionId} is missing FreeTrust metadata`)

  const { error: intentError } = await admin
    .from('monetization_checkout_intents')
    .update({ status: 'completed', updated_at: new Date().toISOString() })
    .eq('id', intent.owner.intentId)
    .eq('livemode', livemode)
  if (intentError) throw intentError
  return true
}

async function syncSubscription(admin: AdminClient, subscription: Stripe.Subscription, eventCreated: number, livemode: boolean) {
  const metadataOwner = parseOwnerMetadata(subscription.metadata)
  const { data: existing, error } = await admin
    .from('monetization_subscriptions')
    .select('id')
    .eq('stripe_subscription_id', subscription.id)
    .eq('livemode', livemode)
    .maybeSingle()
  if (error) throw error
  if (!metadataOwner && !existing) return false

  const synced = await loadOrCreateSubscriptionRow(admin, subscription, eventCreated, livemode)
  if (!synced) return false
  return true
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const legacy = (invoice as Stripe.Invoice & { subscription?: string | Stripe.Subscription | null }).subscription
  if (legacy) return objectId(legacy)
  const parent = (invoice as unknown as { parent?: { subscription_details?: { subscription?: string | Stripe.Subscription | null } } | null }).parent
  return objectId(parent?.subscription_details?.subscription)
}

async function getSubscriptionForInvoice(
  admin: AdminClient,
  stripe: Stripe,
  subscriptionId: string,
  eventCreated: number,
  livemode: boolean,
  invoiceCustomerId: string,
): Promise<Record<string, unknown> | null> {
  const select = 'id, owner_type, owner_id, plan_key, stripe_customer_id, livemode'
  let { data: row, error } = await admin
    .from('monetization_subscriptions')
    .select(select)
    .eq('stripe_subscription_id', subscriptionId)
    .eq('livemode', livemode)
    .maybeSingle()
  if (error) throw error
  if (!row) {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId)
    assertStripeEventLivemode(subscription, livemode, `Stripe subscription ${subscriptionId}`)
    const synced = await syncSubscription(admin, subscription, eventCreated, livemode)
    if (!synced) return null
    const refreshed = await admin
        .from('monetization_subscriptions')
        .select(select)
        .eq('stripe_subscription_id', subscriptionId)
        .eq('livemode', livemode)
        .maybeSingle()
    if (refreshed.error) throw refreshed.error
    row = refreshed.data
  }
  if (!row) return null
  assertSubscriptionOwnerContext(row, livemode, `Invoice for subscription ${subscriptionId}`, undefined, invoiceCustomerId)
  return row as Record<string, unknown>
}

function invoicePeriod(invoice: Stripe.Invoice): { start: string | null; end: string | null } {
  const firstLine = invoice.lines.data[0] as Stripe.InvoiceLineItem & {
    period?: { start?: number; end?: number } | null
  }
  const parentDetails = (firstLine as unknown as { parent?: { subscription_item_details?: { period?: { start?: number; end?: number } } } }).parent
  const period = firstLine?.period ?? parentDetails?.subscription_item_details?.period
  return {
    start: isoFromUnix(period?.start ?? invoice.period_start),
    end: isoFromUnix(period?.end ?? invoice.period_end),
  }
}

type InvoicePaymentDetails = {
  paymentIntent: Stripe.PaymentIntent | null
  paymentIntentId: string | null
  chargeId: string | null
}

function invoicePaymentIntent(invoice: Stripe.Invoice): string | Stripe.PaymentIntent | null {
  const legacy = (invoice as Stripe.Invoice & {
    payment_intent?: string | Stripe.PaymentIntent | null
  }).payment_intent
  if (legacy) return legacy

  // Newer Stripe API versions represent invoice payments in a nested list.
  const payments = (invoice as unknown as {
    payments?: { data?: Array<{ payment?: { payment_intent?: string | Stripe.PaymentIntent | null } | null }> }
  }).payments?.data ?? []
  for (const entry of payments) {
    const paymentIntent = entry.payment?.payment_intent
    if (paymentIntent) return paymentIntent
  }
  return null
}

async function getInvoicePaymentDetails(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  livemode: boolean,
): Promise<InvoicePaymentDetails> {
  const rawPaymentIntent = invoicePaymentIntent(invoice)
  if (!rawPaymentIntent) return { paymentIntent: null, paymentIntentId: null, chargeId: null }

  let paymentIntent: Stripe.PaymentIntent
  if (typeof rawPaymentIntent === 'string' || typeof rawPaymentIntent.livemode !== 'boolean') {
    const paymentIntentId = typeof rawPaymentIntent === 'string' ? rawPaymentIntent : rawPaymentIntent.id
    paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] })
  } else {
    paymentIntent = rawPaymentIntent
  }
  assertStripeEventLivemode(paymentIntent, livemode, `Invoice PaymentIntent ${paymentIntent.id}`)

  const chargeId = latestChargeIdFromPaymentIntent(paymentIntent)
  if (!chargeId) return { paymentIntent, paymentIntentId: paymentIntent.id, chargeId: null }

  const latestCharge = (paymentIntent as Stripe.PaymentIntent & {
    latest_charge?: string | Stripe.Charge | null
  }).latest_charge
  const charge = typeof latestCharge === 'object' && latestCharge
    ? latestCharge
    : await stripe.charges.retrieve(chargeId)
  assertStripeEventLivemode(charge, livemode, `Invoice charge ${charge.id}`)
  if (objectId(charge.payment_intent as string | Stripe.PaymentIntent | null) !== paymentIntent.id) {
    throw new Error(`Invoice charge ${charge.id} does not match PaymentIntent ${paymentIntent.id}`)
  }
  return { paymentIntent, paymentIntentId: paymentIntent.id, chargeId: charge.id }
}

async function upsertInvoicePayment(
  admin: AdminClient,
  stripe: Stripe,
  invoice: Stripe.Invoice,
  status: 'paid' | 'failed' | 'uncollectible',
  eventCreated: number,
  livemode: boolean,
  failureOverride?: 'requires_action' | 'revoked',
) {
  assertStripeEventLivemode(invoice, livemode, `Stripe invoice ${invoice.id}`)
  const subscriptionId = invoiceSubscriptionId(invoice)
  if (!subscriptionId) return false
  const invoiceCustomerId = objectId(invoice.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null)
  if (!invoiceCustomerId) throw new Error(`FreeTrust subscription invoice ${invoice.id} has no customer`)
  const subscriptionRow = await getSubscriptionForInvoice(
    admin,
    stripe,
    subscriptionId,
    eventCreated,
    livemode,
    invoiceCustomerId,
  )
  if (!subscriptionRow) return false
  if (invoice.currency.toLowerCase() !== 'eur') {
    throw new Error(`FreeTrust subscription invoice ${invoice.id} is not in EUR`)
  }

  const owner = assertSubscriptionOwnerContext(
    subscriptionRow,
    livemode,
    `Invoice for subscription ${subscriptionId}`,
    undefined,
    invoiceCustomerId,
  )
  const paymentDetails = await getInvoicePaymentDetails(stripe, invoice, livemode)
  const paymentIntent = paymentDetails.paymentIntentId
  const paymentState = invoiceSubscriptionPaymentState(status, paymentDetails.paymentIntent?.status, failureOverride)
  const period = invoicePeriod(invoice)
  const payload = {
    owner_type: owner.ownerType,
    owner_id: owner.ownerId,
    stripe_subscription_id: subscriptionId,
    stripe_invoice_id: invoice.id,
    amount_paid_cents: Math.max(0, invoice.amount_paid ?? 0),
    amount_due_cents: Math.max(0, invoice.amount_due ?? 0),
    currency: 'eur',
    status,
    livemode,
    period_start: period.start,
    period_end: period.end,
    ...invoicePaymentLinkFields(paymentIntent, paymentDetails.chargeId),
    ...(status === 'paid' ? { paid_at: isoFromUnix(invoice.status_transitions?.paid_at ?? eventCreated) } : {}),
    last_stripe_event_created_at: eventCreated,
    updated_at: new Date().toISOString(),
  }

  let wrotePayment = false
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: existingPayment, error: paymentLookupError } = await admin
      .from('monetization_payments')
      .select('id, owner_type, owner_id, stripe_subscription_id, stripe_payment_intent_id, livemode, status, last_stripe_event_created_at')
      .eq('stripe_invoice_id', invoice.id)
      .eq('livemode', livemode)
      .maybeSingle()
    if (paymentLookupError) throw paymentLookupError

    if (existingPayment) {
      if (
        existingPayment.owner_type !== owner.ownerType
        || existingPayment.owner_id !== owner.ownerId
        || existingPayment.stripe_subscription_id !== subscriptionId
        || existingPayment.livemode !== livemode
        || (existingPayment.stripe_payment_intent_id && paymentIntent && existingPayment.stripe_payment_intent_id !== paymentIntent)
      ) {
        throw new Error(`Invoice payment ${invoice.id} does not match its stored owner, subscription, PaymentIntent, or livemode`)
      }
      if (!shouldApplyEventState(
        existingPayment.last_stripe_event_created_at,
        eventCreated,
        String(existingPayment.status),
        status,
        INVOICE_STATUS_PRIORITY,
      )) return true

      let update = admin
        .from('monetization_payments')
        .update(payload)
        .eq('id', existingPayment.id)
        .eq('livemode', livemode)
      const previousTimestamp = eventTimestamp(existingPayment.last_stripe_event_created_at)
      update = previousTimestamp === null
        ? update.is('last_stripe_event_created_at', null)
        : update.eq('last_stripe_event_created_at', previousTimestamp)
      const { data: updated, error: updateError } = await update.select('id').maybeSingle()
      if (updateError) throw updateError
      if (!updated) continue
      wrotePayment = true
      break
    }

    const { error: insertError } = await admin.from('monetization_payments').insert(payload)
    if (insertError?.code === '23505') continue
    if (insertError) throw insertError
    wrotePayment = true
    break
  }

  if (!wrotePayment) throw new Error(`Concurrent invoice payment writes for ${invoice.id}; retry Stripe event`)

  await updateSubscriptionPaymentState(admin, subscriptionId, paymentState, eventCreated, livemode, {
    stripe_latest_invoice_id: invoice.id,
    ...(paymentIntent ? { stripe_last_payment_intent_id: paymentIntent } : {}),
  }, { ownerType: owner.ownerType, ownerId: owner.ownerId })
  return true
}

type StoredPaymentOutcome = {
  id: string
  owner_type: string
  owner_id: string
  stripe_subscription_id: string
  stripe_payment_intent_id: string | null
  stripe_charge_id: string | null
  livemode: boolean
  status: string
  last_stripe_event_created_at: number | string | null
  amount_paid_cents: number
  amount_refunded_cents: number
}

async function findPaymentForCharge(
  admin: AdminClient,
  charge: Stripe.Charge,
  livemode: boolean,
): Promise<StoredPaymentOutcome | null> {
  const { chargeId, paymentIntentId } = chargePaymentLookupKeys(charge)
  if (!chargeId) return null
  const selection = 'id, owner_type, owner_id, stripe_subscription_id, stripe_payment_intent_id, stripe_charge_id, livemode, status, last_stripe_event_created_at, amount_paid_cents, amount_refunded_cents'
  const { data: byCharge, error: chargeError } = await admin
    .from('monetization_payments')
    .select(selection)
    .eq('stripe_charge_id', chargeId)
    .eq('livemode', livemode)
    .maybeSingle()
  if (chargeError) throw chargeError
  if (byCharge) return byCharge as StoredPaymentOutcome

  if (!paymentIntentId) return null
  const { data: byPaymentIntent, error: paymentIntentError } = await admin
    .from('monetization_payments')
    .select(selection)
    .eq('stripe_payment_intent_id', paymentIntentId)
    .eq('livemode', livemode)
    .maybeSingle()
  if (paymentIntentError) throw paymentIntentError
  return (byPaymentIntent as StoredPaymentOutcome | null) ?? null
}

type PaymentOutcome = {
  status: InvoicePaymentStatus
  paymentState: MonetizationPaymentState
  values?: Record<string, unknown>
  subscriptionValues?: Record<string, unknown>
}

type PaymentOutcomeFactory = (payment: StoredPaymentOutcome) => PaymentOutcome

async function writePaymentOutcome(
  admin: AdminClient,
  payment: StoredPaymentOutcome,
  charge: Stripe.Charge,
  eventCreated: number,
  livemode: boolean,
  makeOutcome: PaymentOutcomeFactory,
): Promise<boolean> {
  assertStripeEventLivemode(charge, livemode, `Stripe charge ${charge.id}`)
  const expandedPaymentIntent = charge.payment_intent as Stripe.PaymentIntent | null
  if (expandedPaymentIntent && typeof expandedPaymentIntent === 'object') {
    assertStripeEventLivemode(expandedPaymentIntent, livemode, `Charge PaymentIntent ${expandedPaymentIntent.id}`)
  }
  const chargeKeys = chargePaymentLookupKeys(charge)
  const chargeCustomerId = objectId(charge.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null)
  if (!chargeKeys.chargeId || !chargeCustomerId) {
    throw new Error(`Stripe charge ${charge.id} is missing its ID or customer`)
  }

  const paymentSelect = 'id, owner_type, owner_id, stripe_subscription_id, stripe_payment_intent_id, stripe_charge_id, livemode, status, last_stripe_event_created_at, amount_paid_cents, amount_refunded_cents'
  const subscriptionSelect = 'owner_type, owner_id, plan_key, stripe_customer_id, livemode'
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: latestPayment, error: paymentError } = await admin
      .from('monetization_payments')
      .select(paymentSelect)
      .eq('id', payment.id)
      .eq('livemode', livemode)
      .maybeSingle()
    if (paymentError) throw paymentError
    if (!latestPayment) throw new Error(`FreeTrust payment ${payment.id} disappeared during Stripe event processing`)
    const current = latestPayment as StoredPaymentOutcome
    if (current.livemode !== livemode) {
      throw new Error(`FreeTrust payment ${current.id} livemode does not match the Stripe event`)
    }
    if (chargeKeys.paymentIntentId && current.stripe_payment_intent_id && chargeKeys.paymentIntentId !== current.stripe_payment_intent_id) {
      throw new Error(`Stripe charge ${charge.id} does not match the stored PaymentIntent`)
    }

    const { data: subscription, error: subscriptionError } = await admin
      .from('monetization_subscriptions')
      .select(subscriptionSelect)
      .eq('stripe_subscription_id', current.stripe_subscription_id)
      .eq('livemode', livemode)
      .maybeSingle()
    if (subscriptionError) throw subscriptionError
    const owner = assertSubscriptionOwnerContext(
      subscription,
      livemode,
      `Payment ${current.id}`,
      { ownerType: current.owner_type as MonetizationOwnerType, ownerId: current.owner_id },
      chargeCustomerId,
    )
    if (
      !isOwnerType(current.owner_type)
      || !isUuid(current.owner_id)
      || current.owner_type !== owner.ownerType
      || current.owner_id !== owner.ownerId
    ) {
      throw new Error(`FreeTrust payment ${current.id} has invalid owner attribution`)
    }

    const outcome = makeOutcome(current)
    if (!shouldApplyEventState(
      current.last_stripe_event_created_at,
      eventCreated,
      current.status,
      outcome.status,
      INVOICE_STATUS_PRIORITY,
    )) return true

    let update = admin
      .from('monetization_payments')
      .update({
        ...outcome.values,
        stripe_charge_id: chargeKeys.chargeId,
        ...(chargeKeys.paymentIntentId ? { stripe_payment_intent_id: chargeKeys.paymentIntentId } : {}),
        status: outcome.status,
        livemode,
        last_stripe_event_created_at: eventCreated,
        updated_at: new Date().toISOString(),
      })
      .eq('id', current.id)
      .eq('livemode', livemode)
    const previousTimestamp = eventTimestamp(current.last_stripe_event_created_at)
    update = previousTimestamp === null
      ? update.is('last_stripe_event_created_at', null)
      : update.eq('last_stripe_event_created_at', previousTimestamp)
    const { data, error } = await update.select('id').maybeSingle()
    if (error) throw error
    if (!data) continue

    await updateSubscriptionPaymentState(
      admin,
      current.stripe_subscription_id,
      outcome.paymentState,
      eventCreated,
      livemode,
      outcome.subscriptionValues,
      { ownerType: owner.ownerType, ownerId: owner.ownerId },
    )
    return true
  }
  throw new Error(`Concurrent charge-state updates for FreeTrust payment ${payment.id}; retry Stripe event`)
}

async function chargeForDispute(stripe: Stripe, dispute: Stripe.Dispute, livemode: boolean): Promise<Stripe.Charge | null> {
  assertStripeEventLivemode(dispute, livemode, `Stripe dispute ${dispute.id}`)
  const chargeId = objectId(dispute.charge as string | Stripe.Charge | null)
  if (!chargeId) return null
  const charge = typeof dispute.charge === 'object' && dispute.charge
    ? dispute.charge as Stripe.Charge
    : await stripe.charges.retrieve(chargeId)
  assertStripeEventLivemode(charge, livemode, `Dispute charge ${charge.id}`)
  return charge
}

/**
 * Handles the FreeTrust account-subscription subset of the shared Stripe
 * webhook. Returns true only when this helper consumed the event. All writes
 * use Stripe IDs as unique keys so event retries are safe; the main webhook
 * should additionally use `stripe_webhook_event_receipts` for durable event
 * claiming across all existing payment paths.
 */
export async function processFreeTrustSubscriptionEvent(
  event: Stripe.Event,
  stripe: Stripe,
  admin: AdminClient = createAdminClient(),
): Promise<boolean> {
  switch (event.type) {
    case 'checkout.session.completed':
      return await syncCheckoutSession(admin, stripe, event.data.object as Stripe.Checkout.Session, event.created, event.livemode)

    case 'checkout.session.expired': {
      const session = event.data.object as Stripe.Checkout.Session
      if (session.metadata?.type !== SUBSCRIPTION_TYPE) return false
      assertStripeEventLivemode(session, event.livemode, `Stripe checkout session ${session.id}`)
      const intentId = session.metadata.subscription_intent_id
      if (!intentId) throw new Error(`FreeTrust checkout ${session.id} is missing its intent ID`)
      const intent = await getIntentOwner(admin, intentId, event.livemode)
      const sessionOwner = parseOwnerMetadata(session.metadata)
      if (
        !intent
        || !sessionOwner
        || sessionOwner.ownerType !== intent.owner.ownerType
        || sessionOwner.ownerId !== intent.owner.ownerId
        || objectId(session.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null) !== intent.customerId
        || session.client_reference_id !== intent.owner.intentId
        || session.mode !== 'subscription'
        || session.metadata.plan !== intent.plan
        || session.metadata.billing_interval !== intent.billingInterval
      ) {
        throw new Error(`Expired checkout ${session.id} does not match its FreeTrust intent`)
      }
      const { error } = await admin
        .from('monetization_checkout_intents')
        .update({ status: 'expired', updated_at: new Date().toISOString() })
        .eq('id', intentId)
        .eq('livemode', event.livemode)
        .eq('status', 'pending')
      if (error) throw error
      return true
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      return await syncSubscription(admin, event.data.object as Stripe.Subscription, event.created, event.livemode)

    case 'invoice.paid':
    case 'invoice.payment_succeeded': {
      if (invoicePaidEventAction(event.type) === 'acknowledge_only') return true
      return await upsertInvoicePayment(admin, stripe, event.data.object as Stripe.Invoice, 'paid', event.created, event.livemode)
    }

    case 'invoice.payment_failed':
      return await upsertInvoicePayment(admin, stripe, event.data.object as Stripe.Invoice, 'failed', event.created, event.livemode)

    case 'invoice.payment_action_required':
      return await upsertInvoicePayment(
        admin,
        stripe,
        event.data.object as Stripe.Invoice,
        'failed',
        event.created,
        event.livemode,
        'requires_action',
      )

    case 'invoice.marked_uncollectible':
      return await upsertInvoicePayment(
        admin,
        stripe,
        event.data.object as Stripe.Invoice,
        'uncollectible',
        event.created,
        event.livemode,
        'revoked',
      )

    case 'charge.refunded': {
      const charge = event.data.object as Stripe.Charge
      assertStripeEventLivemode(charge, event.livemode, `Stripe charge ${charge.id}`)
      const payment = await findPaymentForCharge(admin, charge, event.livemode)
      if (!payment) return false
      const refundOutcome = refundedChargeOutcome()
      return await writePaymentOutcome(admin, payment, charge, event.created, event.livemode, current => ({
        ...refundOutcome,
        values: {
          amount_refunded_cents: Math.max(
            Number(current.amount_refunded_cents ?? 0),
            Number(charge.amount_refunded ?? 0),
          ),
        },
        subscriptionValues: { last_refund_at: new Date().toISOString() },
      }))
    }

    case 'charge.dispute.created': {
      const dispute = event.data.object as Stripe.Dispute
      const charge = await chargeForDispute(stripe, dispute, event.livemode)
      if (!charge) return false
      const payment = await findPaymentForCharge(admin, charge, event.livemode)
      if (!payment) return false
      return await writePaymentOutcome(admin, payment, charge, event.created, event.livemode, () => ({
        status: 'disputed',
        paymentState: 'disputed',
        values: { stripe_dispute_id: dispute.id },
        subscriptionValues: { disputed_at: new Date().toISOString() },
      }))
    }

    case 'charge.dispute.closed': {
      const dispute = event.data.object as Stripe.Dispute
      const charge = await chargeForDispute(stripe, dispute, event.livemode)
      if (!charge) return false
      const payment = await findPaymentForCharge(admin, charge, event.livemode)
      if (!payment) return false
      return await writePaymentOutcome(admin, payment, charge, event.created, event.livemode, current => {
        const outcome = closedDisputeOutcome(dispute.status, Number(current.amount_refunded_cents ?? 0))
        return {
          ...outcome,
          values: { stripe_dispute_id: dispute.id },
          subscriptionValues: {
            disputed_at: dispute.status === 'won' ? null : new Date().toISOString(),
            ...(outcome.paymentState === 'refunded' ? { last_refund_at: new Date().toISOString() } : {}),
          },
        }
      })
    }

    default:
      return false
  }
}
