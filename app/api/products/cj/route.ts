import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { listPublicCjProducts } from '@/lib/fulfillment/cj-catalogue'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const noStore = { headers: { 'Cache-Control': 'no-store, private' } }

export async function GET() {
  try {
    const products = await listPublicCjProducts(createAdminClient())
    return NextResponse.json({ products }, noStore)
  } catch {
    return NextResponse.json({ error: 'CJ supplier products are temporarily unavailable' }, { status: 503, ...noStore })
  }
}
