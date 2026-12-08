import TransactionDetailClient from './TransactionDetailClient'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default async function AdminTransactionDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <TransactionDetailClient transactionId={id} />
}
