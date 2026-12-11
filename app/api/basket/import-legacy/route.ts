export const dynamic = 'force-dynamic'

import { createHash } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { normalizeLegacyCartItems, serializeLegacyCartItems } from '@/lib/checkout/legacy-cart'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type ListingAvailability = { id: string; status: string | null; product_type: string | null }

export async function POST(req: NextRequest) {
  const authClient = await createClient()
  const { data: { user }, error: authError } = await authClient.auth.getUser()
  if (authError || !user) return NextResponse.json({ error: 'Please sign in to move your saved cart.' }, { status: 401 })

  const body = await req.json().catch(() => null) as { import_id?: unknown; items?: unknown } | null
  if (typeof body?.import_id !== 'string' || !UUID_PATTERN.test(body.import_id)) {
    return NextResponse.json({ error: 'Missing or invalid cart import id' }, { status: 400 })
  }

  const normalizedItems = normalizeLegacyCartItems(body.items)
  if (!normalizedItems) return NextResponse.json({ error: 'The saved cart contains invalid items.' }, { status: 400 })
  if (normalizedItems.length === 0) {
    return NextResponse.json({ imported: false, migratedCount: 0, unavailableCount: 0 })
  }

  try {
    const admin = createAdminClient()
    const listingIds = normalizedItems.map(item => item.listingId)
    const { data: listingRows, error: listingError } = await admin
      .from('listings')
      .select('id,status,product_type')
      .in('id', listingIds)

    if (listingError) {
      console.error('[Legacy cart import] listing validation failed:', listingError)
      return NextResponse.json({ error: 'Could not verify saved products. Please retry.' }, { status: 500 })
    }

    const listings = new Map(((listingRows ?? []) as ListingAvailability[]).map(row => [row.id.toLowerCase(), row]))
    const availableItems = normalizedItems.filter(item => {
      const listing = listings.get(item.listingId)
      return listing?.status === 'active' && (listing.product_type === 'physical' || listing.product_type === 'digital')
    })
    const unavailableCount = normalizedItems.length - availableItems.length

    if (availableItems.length === 0) {
      return NextResponse.json({ imported: false, migratedCount: 0, unavailableCount })
    }

    const payloadHash = createHash('sha256').update(serializeLegacyCartItems(normalizedItems)).digest('hex')
    const { data: importResult, error: importError } = await admin.rpc('import_legacy_product_basket', {
      p_user_id: user.id,
      p_import_id: body.import_id.toLowerCase(),
      p_payload_hash: payloadHash,
      p_items: availableItems.map(item => ({ listing_id: item.listingId, quantity: item.quantity })),
    })

    if (importError) {
      console.error('[Legacy cart import] atomic basket merge failed:', importError)
      return NextResponse.json({ error: 'Could not safely move the saved cart. Please retry.' }, { status: 500 })
    }

    const result = importResult as { imported?: boolean; already_imported?: boolean } | null
    if (result?.imported !== true && result?.already_imported !== true) {
      console.error('[Legacy cart import] server did not confirm the idempotent basket merge')
      return NextResponse.json({ error: 'Could not confirm the saved-cart transfer. Your browser cart was left unchanged.' }, { status: 503 })
    }

    return NextResponse.json({
      imported: result.imported === true,
      alreadyImported: result.already_imported === true,
      migratedCount: availableItems.length,
      unavailableCount,
    })
  } catch (error) {
    console.error('[Legacy cart import] unexpected error:', error)
    return NextResponse.json({ error: 'Could not safely move the saved cart. Please retry.' }, { status: 500 })
  }
}
