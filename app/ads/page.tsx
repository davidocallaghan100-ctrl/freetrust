import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { isFreeTrustAdminEmail } from '@/lib/admin/emails'
import { createClient } from '@/lib/supabase/server'
import AdsManagerClient from './AdsManagerClient'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'My Ads',
  description: 'Manage your FreeTrust advertising campaigns and review their real performance.',
  robots: { index: false, follow: false },
}

export default async function AdsPage() {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  if (error || !user) redirect('/login?redirect=%2Fads')

  return <AdsManagerClient ownerId={user.id} isAdminFreeAdvertiser={isFreeTrustAdminEmail(user.email)} />
}
