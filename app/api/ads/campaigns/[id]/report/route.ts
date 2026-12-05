export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextRequest } from 'next/server'
import { submitAdCampaignReport } from '@/lib/ads/reports'

export async function POST(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  return submitAdCampaignReport(request, params.id)
}
