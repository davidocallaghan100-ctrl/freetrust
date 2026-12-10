import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getPublicCjProduct, validPublicCjProductId } from '@/lib/fulfillment/cj-catalogue'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const noStore = { headers: { 'Cache-Control': 'no-store, private' } }

export async function GET(_request: NextRequest, context: { params: { id: string } }) {
  const id = context.params.id
  if (!validPublicCjProductId(id)) return NextResponse.json({ error: 'Product not found' }, { status: 404, ...noStore })
  try {
    const product = await getPublicCjProduct(createAdminClient(), id)
    if (!product) return NextResponse.json({ error: 'Product not found' }, { status: 404, ...noStore })
    return NextResponse.json({ product }, noStore)
  } catch {
    return NextResponse.json({ error: 'CJ product is temporarily unavailable' }, { status: 503, ...noStore })
  }
}
