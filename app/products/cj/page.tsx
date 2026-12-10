import { createAdminClient } from '@/lib/supabase/admin'
import { listPublicCjProducts } from '@/lib/fulfillment/cj-catalogue'
import CjProductsCatalog from '@/components/marketplace/CjProductsCatalog'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default async function CjProductsPage() {
  let products = [] as Awaited<ReturnType<typeof listPublicCjProducts>>
  try {
    products = await listPublicCjProducts(createAdminClient())
  } catch {
    products = []
  }

  return <CjProductsCatalog products={products} />
}
