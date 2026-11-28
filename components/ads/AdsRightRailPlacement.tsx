'use client'

import { useEffect, useRef, useState } from 'react'
import PaidAdSponsoredCard, { type PaidAdDelivery } from '@/components/ads/PaidAdSponsoredCard'

const DESKTOP_QUERY = '(min-width: 801px)'

function isPaidAdDelivery(value: unknown): value is PaidAdDelivery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const delivery = value as Record<string, unknown>
  return typeof delivery.campaignId === 'string'
    && typeof delivery.campaignName === 'string'
    && typeof delivery.objective === 'string'
    && typeof delivery.headline === 'string'
    && typeof delivery.description === 'string'
    && typeof delivery.deliveryToken === 'string'
    && (delivery.mediaUrl === null || typeof delivery.mediaUrl === 'string')
    && (delivery.mediaType === null || delivery.mediaType === 'image' || delivery.mediaType === 'video')
}

export default function AdsRightRailPlacement({ refreshKey }: { refreshKey: number }) {
  const [isDesktop, setIsDesktop] = useState(false)
  const [delivery, setDelivery] = useState<PaidAdDelivery | null>(null)
  const requestGenerationRef = useRef(0)

  useEffect(() => {
    const mediaQuery = window.matchMedia(DESKTOP_QUERY)
    const syncViewport = () => setIsDesktop(mediaQuery.matches)

    syncViewport()
    mediaQuery.addEventListener('change', syncViewport)
    return () => mediaQuery.removeEventListener('change', syncViewport)
  }, [])

  useEffect(() => {
    if (!isDesktop) {
      setDelivery(null)
      return
    }

    const controller = new AbortController()
    const generation = ++requestGenerationRef.current
    setDelivery(null)

    const loadPlacement = async () => {
      try {
        // This is a separate public placement request from the inline feed
        // cadence, so it receives its own random token and separate metrics.
        const response = await fetch('/api/ads/deliveries', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({}),
          signal: controller.signal,
        })
        if (!response.ok) return

        const rawPayload = await response.json().catch(() => null)
        const payload = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
          ? rawPayload as Record<string, unknown>
          : null
        if (controller.signal.aborted || requestGenerationRef.current !== generation) return

        setDelivery(isPaidAdDelivery(payload?.delivery) ? payload.delivery : null)
      } catch {
        if (!controller.signal.aborted && requestGenerationRef.current === generation) {
          setDelivery(null)
        }
      }
    }

    void loadPlacement()
    return () => {
      controller.abort()
      requestGenerationRef.current += 1
    }
  }, [isDesktop, refreshKey])

  if (!isDesktop || !delivery) return null

  return (
    <div className="feed-rail-ad" data-testid="paid-ad-right-rail">
      <PaidAdSponsoredCard key={delivery.deliveryToken} delivery={delivery} />
    </div>
  )
}
