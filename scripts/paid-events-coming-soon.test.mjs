import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const eventPage = readFileSync(new URL('../app/events/[id]/page.tsx', import.meta.url), 'utf8')
const rsvpRoute = readFileSync(new URL('../app/api/events/[id]/rsvp/route.ts', import.meta.url), 'utf8')
const paymentIntentRoute = readFileSync(new URL('../app/api/stripe/payment-intent/route.ts', import.meta.url), 'utf8')

test('internal paid event CTAs show the coming-soon state instead of starting wallet checkout', () => {
  assert.match(eventPage, /Paid tickets coming soon/)
  assert.doesNotMatch(eventPage, /AppleGooglePayButton|type: 'event_ticket'/)
  assert.match(eventPage, /event\.is_paid \? \(/)
})

test('free RSVPs and external event ticket links remain available', () => {
  assert.match(eventPage, /event\.is_platform_curated \? \(/)
  assert.match(eventPage, /outboundUrl \? \(/)
  assert.match(eventPage, /🎟 Get Tickets →/)
  assert.match(eventPage, /Learn More &amp; Get Tickets/)
  assert.match(eventPage, /✅ RSVP Free/)
})

test('paid event RSVP requests fail closed before attendee writes or checkout calls', () => {
  const paidGuard = rsvpRoute.indexOf("if (event.is_paid)")
  const attendeeInsert = rsvpRoute.indexOf(".insert({ event_id: eventId, user_id: user.id })")

  assert.ok(paidGuard >= 0, 'paid-event guard exists')
  assert.ok(attendeeInsert > paidGuard, 'paid guard runs before free-RSVP write')
  assert.match(rsvpRoute, /Paid tickets coming soon/)
  assert.doesNotMatch(rsvpRoute, /\/api\/checkout/)
})

test('event-ticket PaymentIntent requests are rejected before Stripe creates an intent', () => {
  const paidGuard = paymentIntentRoute.indexOf("metadata.type === 'event_ticket'")
  const stripeCreate = paymentIntentRoute.indexOf('stripe.paymentIntents.create')

  assert.ok(paidGuard >= 0, 'event-ticket guard exists')
  assert.ok(stripeCreate > paidGuard, 'event-ticket guard runs before Stripe creation')
  assert.match(paymentIntentRoute, /PAID_TICKETS_COMING_SOON/)
})
