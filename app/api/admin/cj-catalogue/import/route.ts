import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { CjDropshippingClient } from '@/lib/fulfillment/cj-client'
import {
  CjCatalogueVariantConflictError,
  importCjProductAsDraft,
  type CjDraftImportInput,
} from '@/lib/fulfillment/cj-catalogue'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const noStore = { headers: { 'Cache-Control': 'no-store, private' } }

function parseInput(value: unknown): CjDraftImportInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (typeof input.productId !== 'string' || typeof input.variantId !== 'string'
    || typeof input.originCountryCode !== 'string' || typeof input.logisticsName !== 'string') return null
  return {
    productId: input.productId,
    variantId: input.variantId,
    originCountryCode: input.originCountryCode,
    logisticsName: input.logisticsName,
    ...(typeof input.zip === 'string' ? { zip: input.zip } : {}),
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) return auth.response
  if (!process.env.CJ_API_KEY) return NextResponse.json({ error: 'CJ supplier API is not configured' }, { status: 503, ...noStore })

  const body: unknown = await request.json().catch(() => null)
  const input = parseInput(body)
  if (!input) return NextResponse.json({ error: 'Invalid CJ draft import request' }, { status: 400, ...noStore })

  try {
    const draft = await importCjProductAsDraft(createAdminClient(), new CjDropshippingClient(), input)
    return NextResponse.json({
      draft,
      note: 'Saved as a private draft only. Pricing, tax, compliance and returns approvals remain false; nothing was published or ordered.',
    }, noStore)
  } catch (error) {
    if (error instanceof CjCatalogueVariantConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409, ...noStore })
    }
    return NextResponse.json({ error: 'CJ product could not be saved as a private draft' }, { status: 422, ...noStore })
  }
}
