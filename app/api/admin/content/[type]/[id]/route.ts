export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { sendContentRemovalEmail } from '@/lib/resend'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type ContentType = 'post' | 'product' | 'service'

function isContentType(value: string): value is ContentType {
  return value === 'post' || value === 'product' || value === 'service'
}

// DELETE /api/admin/content/{post|product|service}/{uuid}
// Auth and the exact allowlisted email are revalidated server-side. The UI is
// never trusted for moderation authorization.
export async function DELETE(
  _request: Request,
  { params }: { params: { type: string; id: string } },
) {
  try {
    const auth = await requireFreeTrustAdmin()
    if (!auth.ok) return auth.response
    if (!isContentType(params.type)) {
      return NextResponse.json({ error: 'Unsupported content type' }, { status: 400 })
    }
    if (!UUID_RE.test(params.id)) {
      return NextResponse.json({ error: 'Invalid content id' }, { status: 400 })
    }

    const admin = createAdminClient()
    let ownerId = ''
    let title = ''
    let postType: string | null = null

    if (params.type === 'post') {
      const { data, error } = await admin
        .from('feed_posts')
        .select('id, title, content, type, user_id')
        .eq('id', params.id)
        .maybeSingle()
      if (error) {
        console.error('[DELETE /api/admin/content/post] lookup failed:', error.message)
        return NextResponse.json({ error: 'Could not verify post' }, { status: 500 })
      }
      if (!data) return NextResponse.json({ error: 'Post not found' }, { status: 404 })
      ownerId = data.user_id
      title = data.title?.trim() || data.content?.replace(/\s+/g, ' ').trim().slice(0, 180) || 'Untitled post'
      postType = data.type
    } else {
      // Do not let a forged `product`/`service` route delete the other kind.
      const { data, error } = await admin
        .from('listings')
        .select('id, title, product_type, seller_id')
        .eq('id', params.id)
        .maybeSingle()
      if (error) {
        console.error('[DELETE /api/admin/content/listing] lookup failed:', error.message)
        return NextResponse.json({ error: 'Could not verify listing' }, { status: 500 })
      }
      const isExpectedListingType = params.type === 'service'
        ? data?.product_type === 'service'
        : ['physical', 'digital', 'product'].includes(data?.product_type ?? '')
      if (!data || !isExpectedListingType) {
        return NextResponse.json({ error: 'Listing not found' }, { status: 404 })
      }
      ownerId = data.seller_id
      title = data.title?.trim() || 'Untitled listing'

      // Fail closed until the migration's verified database guard confirms
      // that nullable snapshot columns, SET NULL FKs, and active triggers are
      // all present. Column-only checks could falsely pass a partial rollout.
      const { data: historyPreservationReady, error: historyPreservationError } =
        await admin.rpc('listing_history_preservation_enabled')
      if (historyPreservationError || historyPreservationReady !== true) {
        console.error('[DELETE /api/admin/content/listing] history-preservation guard is unavailable', {
          message: historyPreservationError?.message ?? 'guard returned false',
        })
        return NextResponse.json(
          { error: 'Listing removal is temporarily unavailable until history-preservation is enabled.' },
          { status: 503 },
        )
      }
    }

    if (!ownerId) {
      return NextResponse.json({ error: 'This content has no member owner to notify; removal was cancelled.' }, { status: 409 })
    }
    const { data: owner, error: ownerError } = await admin
      .from('profiles')
      .select('id, email, full_name')
      .eq('id', ownerId)
      .maybeSingle()
    if (ownerError || !owner?.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner.email)) {
      console.error('[DELETE /api/admin/content] member email unavailable:', ownerError?.message ?? 'no valid email')
      return NextResponse.json({ error: 'A valid member email is required before content can be removed.' }, { status: 409 })
    }

    const table = params.type === 'post' ? 'feed_posts' : 'listings'
    const { data: deletedRow, error: deleteError } = await admin
      .from(table)
      .delete()
      .eq('id', params.id)
      .select('id')
      .maybeSingle()
    if (deleteError) {
      console.error('[DELETE /api/admin/content] delete failed:', { type: params.type, id: params.id, message: deleteError.message })
      return NextResponse.json({ error: 'Content could not be removed. No notice was sent.' }, { status: 500 })
    }
    if (!deletedRow) return NextResponse.json({ error: 'Content was already removed' }, { status: 404 })

    // Feed post media files are intentionally not deleted: public URLs may be
    // shared by other content. Listing-dependent conversation/review snapshots
    // are written atomically by the database BEFORE DELETE trigger.
    try {
      await sendContentRemovalEmail(owner.email, owner.full_name ?? 'there', params.type, title)
      return NextResponse.json({ success: true, emailSent: true, title, contentType: params.type })
    } catch (emailError) {
      console.error('[DELETE /api/admin/content] content was removed but notice delivery failed:', {
        type: params.type,
        id: params.id,
        message: emailError instanceof Error ? emailError.message : String(emailError),
      })
      return NextResponse.json({
        success: true,
        emailSent: false,
        title,
        contentType: params.type,
        warning: 'Content was removed, but the notice email could not be delivered. Please contact the member directly.',
      })
    }
  } catch (error) {
    console.error('[DELETE /api/admin/content]', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
