export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { awardTrust } from '@/lib/trust/award'
import { insertNotification } from '@/lib/notifications/insert'
import { TRUST_REWARDS, TRUST_LEDGER_TYPES } from '@/lib/trust/rewards'

interface RouteParams {
  params: Promise<{ id: string }>
}

export async function POST(_request: NextRequest, props: RouteParams) {
  const params = await props.params;
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const eventId = params.id

    // Fetch event
    const { data: event, error: eventError } = await supabase
      .from('events')
      .select('*')
      .eq('id', eventId)
      .single()

    if (eventError || !event) {
      return NextResponse.json({ error: 'Event not found' }, { status: 404 })
    }

    // Paid ticket purchases and paid RSVPs stay disabled until the event checkout flow is ready.
    if (event.is_paid) {
      return NextResponse.json(
        { error: 'Paid tickets coming soon', code: 'PAID_TICKETS_COMING_SOON' },
        { status: 409 },
      )
    }

    // Check already RSVPed
    const { data: existing } = await supabase
      .from('event_attendees')
      .select('id')
      .eq('event_id', eventId)
      .eq('user_id', user.id)
      .single()

    if (existing) {
      return NextResponse.json({ error: 'Already RSVPed' }, { status: 409 })
    }

    // Free event — insert attendee directly
    const { error: insertError } = await supabase
      .from('event_attendees')
      .insert({ event_id: eventId, user_id: user.id })

    if (insertError) {
      return NextResponse.json({ error: insertError.message }, { status: 500 })
    }

    // Increment attendee count
    await supabase
      .from('events')
      .update({ attendee_count: (event.attendee_count || 0) + 1 })
      .eq('id', eventId)

    // Notify the event creator — fire-and-forget so it never blocks the response
    if (event.creator_id && event.creator_id !== user.id) {
      void (async () => {
        try {
          const { data: rsvper } = await supabase.from('profiles').select('full_name').eq('id', user.id).maybeSingle()
          await insertNotification({
            userId: event.creator_id as string,
            type: 'event_rsvp',
            title: `${(rsvper?.full_name as string | null) ?? 'Someone'} is attending ${event.title ?? 'your event'}`,
            body: 'Tap to see the full attendee list.',
            link: `/events/${eventId}`,
          })
        } catch (e) {
          console.error('[events/rsvp] notification failed:', e)
        }
      })()
    }

    // Award ₮ for RSVPing — fire-and-forget, don't block the response
    // Paid event RSVPs go through Stripe checkout which awards after payment confirmation.
    void awardTrust({
      userId: user.id,
      amount: TRUST_REWARDS.RSVP_EVENT,
      type:   TRUST_LEDGER_TYPES.RSVP_EVENT,
      ref:    eventId,
      desc:   `RSVPed to: ${event.title ?? 'an event'}`,
    }).catch(e => console.error('[events/rsvp] awardTrust failed:', e))

    // Use a fixed trust amount for the response since awardTrust is now non-blocking
    const trustResult = { ok: true, amount: TRUST_REWARDS.RSVP_EVENT }

    // Fire RSVP confirmation notification (non-blocking)
    insertNotification({
      userId: user.id,
      type: 'event',
      title: `RSVP confirmed: ${event.title ?? 'Event'}`,
      body: `You're going! We'll remind you 24 hours before the event starts.`,
      link: `/events/${eventId}`,
    }).catch(err => console.error('[RSVP] notification error:', err))

    return NextResponse.json({
      success: true,
      trustAwarded: trustResult.ok ? trustResult.amount : 0,
    })
  } catch (err) {
    console.error('[POST /api/events/[id]/rsvp]', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest, props: RouteParams) {
  const params = await props.params;
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const eventId = params.id

    const { error } = await supabase
      .from('event_attendees')
      .delete()
      .eq('event_id', eventId)
      .eq('user_id', user.id)

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    // Decrement attendee count
    const { data: event } = await supabase.from('events').select('attendee_count').eq('id', eventId).single()
    if (event) {
      await supabase.from('events').update({ attendee_count: Math.max(0, (event.attendee_count || 1) - 1) }).eq('id', eventId)
    }

    return NextResponse.json({ success: true })
  } catch (err) {
    console.error('[DELETE /api/events/[id]/rsvp]', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
