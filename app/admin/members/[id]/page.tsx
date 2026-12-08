import MemberDetailClient from './MemberDetailClient'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default async function AdminMemberDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <MemberDetailClient memberId={id} />
}
