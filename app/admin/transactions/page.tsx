import TransactionsClient from './TransactionsClient'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default function AdminTransactionsPage() {
  return <TransactionsClient />
}
