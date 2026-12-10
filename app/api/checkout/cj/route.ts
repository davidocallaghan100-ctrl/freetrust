import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { CjDropshippingClient, verifiedStockByVariant, verifiedWarehouseQuantity } from '@/lib/fulfillment/cj-client'
import { isCjLiveOrderProcessingEnabled, isPublicCjProduct, selectedFreightTotalUsdCents, validPublicCjProductId, type CjCatalogueRow } from '@/lib/fulfillment/cj-catalogue'
import { verifyCjSellerIdentity } from '@/lib/fulfillment/cj-seller-identity'
import { meetsCjMinimumMargin } from '@/lib/fulfillment/cj-pricing'
import {
  buildCjStripeCheckoutDisclosure,
  CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE,
  CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE,
  CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE,
  CJ_NO_IOSS_DISCLOSURE,
  CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE,
  formatCjReturnAddress,
  parseCjProductReturnsArrangementEvidence,
} from '@/lib/fulfillment/cj-compliance'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null

const noStore = { headers: { 'Cache-Control': 'no-store, private' } }

async function pauseProduct(
  admin: ReturnType<typeof createAdminClient>,
  id: string,
  errorCode: string,
  verifiedStock?: number,
  restoreAfterFreshStock = false,
) {
  await admin.from('cj_supplier_catalogue').update({
    status: 'paused',
    is_public: false,
    stock_auto_restore_eligible: restoreAfterFreshStock,
    ...(verifiedStock === undefined ? {} : { verified_stock: verifiedStock }),
    inventory_checked_at: new Date().toISOString(),
    last_sync_error_code: errorCode,
    updated_at: new Date().toISOString(),
  }).eq('id', id)
}

export async function POST(request: NextRequest) {
  if (!stripe || !isCjLiveOrderProcessingEnabled()) {
    return NextResponse.json({ error: 'Supplier checkout is not currently enabled' }, { status: 503, ...noStore })
  }

  try {
    // This is a fresh official-record check for every checkout attempt. The
    // catalogue's seller columns are never used as identity evidence.
    const verifiedSellerIdentity = await verifyCjSellerIdentity()
    if (!verifiedSellerIdentity) {
      return NextResponse.json({ error: 'Seller details could not be verified; checkout is unavailable' }, { status: 503, ...noStore })
    }

    const sessionClient = await createClient()
    const { data: { user }, error: authError } = await sessionClient.auth.getUser()
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, ...noStore })

    const body: unknown = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return NextResponse.json({ error: 'Invalid checkout request' }, { status: 400, ...noStore })
    const productId = (body as Record<string, unknown>).productId
    if (!validPublicCjProductId(productId)) return NextResponse.json({ error: 'Product is not available' }, { status: 404, ...noStore })

    const admin = createAdminClient()
    const { data, error: productError } = await admin
      .from('cj_supplier_catalogue')
      .select('*')
      .eq('id', productId)
      .eq('is_public', true)
      .eq('status', 'active')
      .eq('destination_country_code', 'IE')
      .maybeSingle()
    if (productError || !data) return NextResponse.json({ error: 'Product is not available' }, { status: 404, ...noStore })

    const product = data as CjCatalogueRow
    if (!isPublicCjProduct(product, verifiedSellerIdentity)
      || !product.landed_cost_eur_cents || !product.retail_price_eur_cents
      || !meetsCjMinimumMargin(product.landed_cost_eur_cents, product.retail_price_eur_cents)) {
      return NextResponse.json({ error: 'Product is not ready for checkout' }, { status: 409, ...noStore })
    }

    const returnArrangements = parseCjProductReturnsArrangementEvidence(product.returns_arrangements_evidence)
    const stripeCheckoutDisclosure = returnArrangements
      ? buildCjStripeCheckoutDisclosure(returnArrangements, verifiedSellerIdentity)
      : null
    if (!returnArrangements || !stripeCheckoutDisclosure) {
      return NextResponse.json({ error: 'Product return disclosures are not ready for checkout' }, { status: 409, ...noStore })
    }

    const client = new CjDropshippingClient()
    const [details, inventory] = await Promise.all([
      client.getProductDetails(product.cj_product_id),
      client.getProductInventory(product.cj_product_id),
    ])
    const variant = (Array.isArray(details.variants) ? details.variants : []).find((item) => item?.vid === product.cj_variant_id)
    const productOnSale = details.pid === product.cj_product_id && String(details.saleStatus ?? details.status) === '3'
    if (!productOnSale) {
      await pauseProduct(admin, product.id, 'supplier_product_unavailable', 0)
      return NextResponse.json({ error: 'This product is no longer available' }, { status: 409, ...noStore })
    }
    if (!variant || !variant.variantSku) {
      await pauseProduct(admin, product.id, 'supplier_variant_unavailable', 0)
      return NextResponse.json({ error: 'This product variant is being reviewed' }, { status: 409, ...noStore })
    }
    if (variant.variantSku !== product.cj_variant_sku) {
      await pauseProduct(admin, product.id, 'supplier_variant_changed')
      return NextResponse.json({ error: 'Product details are being reviewed; please try again later' }, { status: 409, ...noStore })
    }
    const stock = verifiedStockByVariant(inventory).find((item) => item.variantId === product.cj_variant_id)
    const warehouse = stock?.warehouses.find((item) => item.countryCode === product.source_country_code)
    if (!warehouse || warehouse.quantity < 1) {
      const quantity = verifiedWarehouseQuantity(inventory, product.cj_variant_id, product.source_country_code ?? '')
      await pauseProduct(admin, product.id, 'stock_unavailable', 0, quantity === 0)
      return NextResponse.json({ error: 'This product is no longer available' }, { status: 409, ...noStore })
    }

    const currentUnitCost = Number(variant.variantSellPrice)
    if (!Number.isFinite(currentUnitCost) || Math.round(currentUnitCost * 100) !== product.supplier_unit_cost_usd_cents) {
      await pauseProduct(admin, product.id, 'supplier_cost_changed', warehouse.quantity)
      return NextResponse.json({ error: 'Product price is being reviewed; please try again later' }, { status: 409, ...noStore })
    }

    const weightGrams = Number(variant.variantWeight)
    const wrapWeightGrams = Number(details.packingWeight)
    const volumeMm3 = Number(variant.variantVolume)
    let properties: string[] = []
    if (Array.isArray(details.productProEnSet)) properties = details.productProEnSet.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    else if (typeof details.productProEnSet === 'string') {
      try {
        const parsed: unknown = JSON.parse(details.productProEnSet)
        properties = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean) : [details.productProEnSet.trim()]
      } catch {
        properties = [details.productProEnSet.trim()]
      }
    }
    if (!Number.isFinite(weightGrams) || weightGrams <= 0 || !Number.isFinite(wrapWeightGrams) || wrapWeightGrams <= 0
      || !Number.isFinite(volumeMm3) || volumeMm3 <= 0 || properties.length === 0) {
      await pauseProduct(admin, product.id, 'shipping_specs_changed', warehouse.quantity)
      return NextResponse.json({ error: 'Product shipping details need review' }, { status: 409, ...noStore })
    }

    const quotes = await client.calculateFreight({
      startCountryCode: product.source_country_code ?? '',
      endCountryCode: 'IE',
      variantId: product.cj_variant_id,
      sku: variant.variantSku,
      quantity: 1,
      weightGrams,
      wrapWeightGrams,
      volumeMm3,
      productProperties: properties,
    })
    const selectedQuote = quotes.find((quote) => (quote.option?.enName ?? quote.channel?.enName) === product.logistics_name)
    const latestShippingCost = selectedQuote && !selectedQuote.errorEn ? selectedFreightTotalUsdCents(selectedQuote) : null
    if (latestShippingCost === null || latestShippingCost !== product.shipping_cost_usd_cents) {
      await pauseProduct(admin, product.id, 'shipping_cost_changed', warehouse.quantity)
      return NextResponse.json({ error: 'Shipping for this product is being reviewed; please try again later' }, { status: 409, ...noStore })
    }

    const checkedAt = new Date().toISOString()
    const { error: refreshError } = await admin.from('cj_supplier_catalogue').update({
      verified_stock: warehouse.quantity,
      inventory_checked_at: checkedAt,
      shipping_checked_at: checkedAt,
      last_sync_error_code: null,
      updated_at: checkedAt,
    }).eq('id', product.id).eq('is_public', true).eq('status', 'active')
    if (refreshError) return NextResponse.json({ error: 'Product availability could not be confirmed' }, { status: 503, ...noStore })

    const orderNumber = `FTCJ${randomUUID().replaceAll('-', '').slice(0, 30)}`
    const sellerDisclosure = `${verifiedSellerIdentity.displayName} (company no. ${verifiedSellerIdentity.companyNumber}), registered office: ${verifiedSellerIdentity.registeredAddress}.`
    const { data: order, error: orderError } = await admin
      .from('cj_supplier_orders')
      .insert({
        buyer_id: user.id,
        catalogue_id: product.id,
        cj_order_number: orderNumber,
        amount_cents: product.retail_price_eur_cents,
        currency: 'eur',
        status: 'checkout_pending',
        cj_step: 'awaiting_payment',
        fx_usd_to_eur_rate: product.fx_usd_to_eur_rate,
        catalogue_snapshot: {
          snapshotVersion: 1,
          title: product.title,
          variantLabel: product.variant_label,
          imageUrl: product.image_url,
          retailPriceEurCents: product.retail_price_eur_cents,
          sellerIdentity: {
            legalName: verifiedSellerIdentity.legalName,
            tradingName: verifiedSellerIdentity.tradingName,
            displayName: verifiedSellerIdentity.displayName,
            companyNumber: verifiedSellerIdentity.companyNumber,
            registeredAddress: verifiedSellerIdentity.registeredAddress,
            source: verifiedSellerIdentity.source,
          },
          buyerDisclosures: {
            productCharacteristics: product.product_characteristics,
            deliveryDisclosure: product.delivery_disclosure,
            priceAndChargesDisclosure: product.price_and_charges_disclosure,
            withdrawalPeriodDays: product.withdrawal_period_days,
            changeOfMindRights: CJ_CHANGE_OF_MIND_RIGHTS_DISCLOSURE,
            changeOfMindReturnCosts: CJ_CHANGE_OF_MIND_RETURN_COST_DISCLOSURE,
            irishConformityRights: CJ_IRISH_CONFORMITY_RIGHTS_DISCLOSURE,
            returnNoticeChannel: CJ_RETURN_NOTICE_CHANNEL_DISCLOSURE,
            returnArrangements: {
              address: returnArrangements.returnAddress,
              formattedAddress: formatCjReturnAddress(returnArrangements.returnAddress),
              method: returnArrangements.returnMethod,
              normallyReturnableByPost: returnArrangements.normallyReturnableByPost,
              changeOfMindReturnCostPayer: returnArrangements.changeOfMindReturnCostPayer,
              nonPostalReturnCostEstimate: returnArrangements.nonPostalReturnCostEstimate,
            },
            noIossDisclosure: CJ_NO_IOSS_DISCLOSURE,
            stripeCheckoutDisclosure,
          },
          logisticsName: product.logistics_name,
          shippingEstimate: product.shipping_estimate,
          cjProductId: product.cj_product_id,
          cjVariantId: product.cj_variant_id,
          cjVariantSku: product.cj_variant_sku,
          sourceCountryCode: product.source_country_code,
          supplierUnitCostUsdCents: product.supplier_unit_cost_usd_cents,
          shippingCostUsdCents: product.shipping_cost_usd_cents,
          landedCostEurCents: product.landed_cost_eur_cents,
          fxUsdToEurRate: Number(product.fx_usd_to_eur_rate),
           maxSupplierPaymentUsdCents: product.max_supplier_payment_usd_cents,
           customsPolicy: 'no_ioss_buyer_responsible',
        },
      })
      .select('id')
      .single()
    if (orderError || !order) return NextResponse.json({ error: 'Checkout order could not be created' }, { status: 500, ...noStore })

    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'https://freetrust.co'
    try {
      const checkout = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'],
        customer_email: user.email,
        phone_number_collection: { enabled: true },
        shipping_address_collection: { allowed_countries: ['IE'] },
        custom_text: {
          submit: {
            message: stripeCheckoutDisclosure,
          },
        },
        line_items: [{
          price_data: {
            currency: 'eur',
            unit_amount: product.retail_price_eur_cents,
            product_data: {
              name: product.title.slice(0, 250),
              description: [sellerDisclosure, product.variant_label, CJ_NO_IOSS_DISCLOSURE].filter(Boolean).join(' · ').slice(0, 500),
            },
          },
          quantity: 1,
        }],
        metadata: {
          type: 'cj_supplier_product',
          cj_supplier_order_id: order.id,
          buyer_id: user.id,
          catalogue_id: product.id,
        },
        payment_intent_data: {
          metadata: {
            type: 'cj_supplier_product',
            cj_supplier_order_id: order.id,
            buyer_id: user.id,
            catalogue_id: product.id,
          },
        },
        success_url: `${baseUrl}/orders/cj/${order.id}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/products/cj/${product.id}?checkout=cancelled`,
      }, { idempotencyKey: `cj-checkout-${order.id}` })
      if (!checkout.url) throw new Error('Stripe Checkout did not return a URL')
      const { error: linkError } = await admin.from('cj_supplier_orders').update({
        stripe_session_id: checkout.id,
        updated_at: new Date().toISOString(),
      }).eq('id', order.id).eq('status', 'checkout_pending')
      if (linkError) {
        if (checkout.status === 'open') await stripe.checkout.sessions.expire(checkout.id).catch(() => undefined)
        await admin.from('cj_supplier_orders').update({ status: 'cancelled', last_error_code: 'checkout_link_failed', updated_at: new Date().toISOString() }).eq('id', order.id)
        return NextResponse.json({ error: 'Checkout could not be secured; please try again' }, { status: 500, ...noStore })
      }
      return NextResponse.json({ url: checkout.url }, noStore)
    } catch {
      await admin.from('cj_supplier_orders').update({ status: 'cancelled', last_error_code: 'stripe_checkout_failed', updated_at: new Date().toISOString() }).eq('id', order.id).eq('status', 'checkout_pending')
      return NextResponse.json({ error: 'Secure checkout could not be started' }, { status: 502, ...noStore })
    }
  } catch {
    return NextResponse.json({ error: 'Supplier checkout could not be started' }, { status: 503, ...noStore })
  }
}
