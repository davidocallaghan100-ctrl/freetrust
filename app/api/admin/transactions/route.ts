export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest, NextResponse } from 'next/server'
import { requireFreeTrustAdmin } from '@/lib/admin/access'
import {
  dublinStartOfDayUtc,
  escapeIlikeLiteral,
  isUuid,
  nextCalendarDate,
  parseTransactionFilters,
} from '@/lib/admin/transaction-query'
import { createAdminClient } from '@/lib/supabase/admin'

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }
const MAX_OFFSET = 1_000_000

type NameRow = { id: string; full_name: string | null; username: string | null }

export async function GET(request: NextRequest) {
  const auth = await requireFreeTrustAdmin()
  if (!auth.ok) {
    auth.response.headers.set('Cache-Control', NO_STORE['Cache-Control'])
    return auth.response
  }

  const parsed = parseTransactionFilters(request.nextUrl.searchParams)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE })

  const { page, pageSize, status, query: search, from, to } = parsed.filters
  const offset = (page - 1) * pageSize
  if (!Number.isSafeInteger(offset) || offset > MAX_OFFSET) {
    return NextResponse.json({ error: 'Requested page is outside the supported range' }, { status: 400, headers: NO_STORE })
  }

  try {
    const admin = createAdminClient()
    let ordersQuery = admin.from('orders')
      .select('id,buyer_id,seller_id,listing_id,title,amount,currency,type,status,created_at', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(offset, offset + pageSize - 1)

    if (status) ordersQuery = ordersQuery.eq('status', status)
    if (from) ordersQuery = ordersQuery.gte('created_at', dublinStartOfDayUtc(from))
    if (to) ordersQuery = ordersQuery.lt('created_at', dublinStartOfDayUtc(nextCalendarDate(to)))
    if (search) {
      if (isUuid(search)) ordersQuery = ordersQuery.eq('id', search)
      else ordersQuery = ordersQuery.ilike('title', `%${escapeIlikeLiteral(search)}%`)
    }

    const { data: orders, count, error } = await ordersQuery
    if (error) {
      console.error('[admin/transactions] order query failed:', error.message)
      return NextResponse.json({ error: 'Transaction records could not be loaded' }, { status: 503, headers: NO_STORE })
    }

    const rows = orders ?? []
    const ids = rows.map(order => order.id)
    const profileIds = Array.from(new Set(rows.flatMap(order => [order.buyer_id, order.seller_id]).filter((id): id is string => Boolean(id))))
    const listingIds = Array.from(new Set(rows.map(order => order.listing_id).filter((id): id is string => Boolean(id))))
    const [paymentResult, providerResult, profilesResult, listingsResult] = await Promise.all([
      ids.length
        ? admin.from('orders').select('id,payment_gateway,payment_amount_cents').in('id', ids)
        : Promise.resolve({ data: [], error: null }),
      ids.length
        ? admin.from('orders').select('id,stripe_transfer_id,paypal_capture_id,paypal_payout_batch_id,paypal_payout_status').in('id', ids)
        : Promise.resolve({ data: [], error: null }),
      profileIds.length
        ? admin.from('profiles').select('id,full_name,username').in('id', profileIds)
        : Promise.resolve({ data: [] as NameRow[], error: null }),
      listingIds.length
        ? admin.from('listings').select('id,title,product_type').in('id', listingIds)
        : Promise.resolve({ data: [], error: null }),
    ])

    const warnings: string[] = []
    if (paymentResult.error) {
      console.error('[admin/transactions] payment amount fields unavailable:', paymentResult.error.message)
      warnings.push('Payment gateway or explicit payment-cents fields are unavailable for some orders.')
    }
    if (providerResult.error) {
      console.error('[admin/transactions] provider reference fields unavailable:', providerResult.error.message)
      warnings.push('Provider reference fields are unavailable; no payment completion is inferred.')
    }
    if (profilesResult.error) {
      console.error('[admin/transactions] member-name enrichment failed:', profilesResult.error.message)
      warnings.push('Member names are temporarily unavailable; member IDs remain visible.')
    }
    if (listingsResult.error) {
      console.error('[admin/transactions] listing enrichment failed:', listingsResult.error.message)
      warnings.push('Listing titles are temporarily unavailable.')
    }

    const paymentById = new Map((paymentResult.data ?? []).map(row => [row.id, row]))
    const providerById = new Map((providerResult.data ?? []).map(row => [row.id, row]))
    const profileById = new Map((profilesResult.data ?? []).map(profile => [profile.id, profile]))
    const listingById = new Map((listingsResult.data ?? []).map(listing => [listing.id, listing]))

    return NextResponse.json({
      page,
      pageSize,
      total: count ?? 0,
      pageCount: Math.max(1, Math.ceil((count ?? 0) / pageSize)),
      timezone: 'Europe/Dublin',
      basis: 'Recorded order rows only. This endpoint does not calculate GMV, recognised revenue, seller liabilities, fees, or profit.',
      warnings,
      transactions: rows.map(order => {
        const payment = paymentById.get(order.id)
        const provider = providerById.get(order.id)
        const buyer = order.buyer_id ? profileById.get(order.buyer_id) : null
        const seller = order.seller_id ? profileById.get(order.seller_id) : null
        const listing = order.listing_id ? listingById.get(order.listing_id) : null
        return {
          id: order.id,
          buyerId: order.buyer_id,
          buyerName: buyer?.full_name ?? buyer?.username ?? 'Member unavailable',
          sellerId: order.seller_id,
          sellerName: seller?.full_name ?? seller?.username ?? (order.type === 'product_basket' ? 'Multiple sellers' : 'Member unavailable'),
          listingId: order.listing_id,
          listingTitle: listing?.title ?? null,
          listingType: listing?.product_type ?? null,
          title: order.title,
          amount: order.amount,
          paymentAmountCents: payment?.payment_amount_cents == null ? null : Number(payment.payment_amount_cents),
          currency: order.currency,
          type: order.type,
          status: order.status,
          paymentGateway: payment?.payment_gateway ?? null,
          stripeTransferRecorded: Boolean(provider?.stripe_transfer_id),
          paypalCaptureRecorded: Boolean(provider?.paypal_capture_id),
          paypalPayoutBatchRecorded: Boolean(provider?.paypal_payout_batch_id),
          paypalPayoutStatus: provider?.paypal_payout_status ?? null,
          createdAt: order.created_at,
        }
      }),
    }, { headers: NO_STORE })
  } catch (error) {
    console.error('[admin/transactions] unexpected failure:', error)
    return NextResponse.json({ error: 'Transaction records could not be loaded' }, { status: 500, headers: NO_STORE })
  }
}
