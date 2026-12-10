import { NextRequest, NextResponse } from 'next/server'
import { CjDropshippingClient } from '@/lib/fulfillment/cj-client'
import { syncCjCatalogueEntry } from '@/lib/fulfillment/cj-catalogue-sync'
import { isCjCatalogueSyncEnabled, type CjCatalogueRow } from '@/lib/fulfillment/cj-catalogue'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const noStore = { headers: { 'Cache-Control': 'no-store, private' } }

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, ...noStore })
  }
  if (!isCjCatalogueSyncEnabled()) {
    return NextResponse.json({ skipped: true, reason: 'cj_catalogue_sync_disabled' }, noStore)
  }
  if (!process.env.CJ_API_KEY) {
    return NextResponse.json({ skipped: true, reason: 'cj_supplier_api_not_configured' }, noStore)
  }

  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('cj_supplier_catalogue')
      .select('*')
      .neq('status', 'archived')
      .order('updated_at', { ascending: true })
      .limit(1)
      .maybeSingle()
    if (error) {
      console.error('[CJ Catalogue Sync] Catalogue read failed')
      return NextResponse.json({ error: 'CJ catalogue sync could not read the catalogue' }, { status: 503, ...noStore })
    }
    if (!data) return NextResponse.json({ synced: 0, reason: 'no_saved_cj_products' }, noStore)

    const result = await syncCjCatalogueEntry(data as CjCatalogueRow, new CjDropshippingClient(), async (update) => {
      const { error: updateError } = await admin
        .from('cj_supplier_catalogue')
        .update(update)
        .eq('id', data.id)
      if (updateError) throw new Error('CJ catalogue sync update failed')
    })

    return NextResponse.json({ synced: 1, result }, noStore)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown_error'
    console.error('[CJ Catalogue Sync] Update failed:', reason.slice(0, 120))
    return NextResponse.json({ error: 'CJ catalogue sync failed' }, { status: 500, ...noStore })
  }
}
