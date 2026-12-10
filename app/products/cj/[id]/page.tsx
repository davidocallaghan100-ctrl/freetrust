import CjProductDetail from '@/components/marketplace/CjProductDetail'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default function CjProductDetailPage({ params }: { params: { id: string } }) {
  return <CjProductDetail productId={params.id} />
}
