'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { adCtaLabel, type AdCtaAction } from '@/lib/ads/policy'

export type PaidAdDelivery = {
  campaignId: string
  campaignName: string
  objective: string
  ctaAction: AdCtaAction
  headline: string
  description: string
  mediaUrl: string | null
  mediaType: 'image' | 'video' | null
  deliveryToken: string
}

type ClickResponse = {
  accepted?: boolean
  destinationUrl?: string
}

export default function PaidAdSponsoredCard({ delivery }: { delivery: PaidAdDelivery }) {
  const cardRef = useRef<HTMLElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const impressionSentRef = useRef(false)
  const impressionPromiseRef = useRef<Promise<boolean> | null>(null)
  const [opening, setOpening] = useState(false)
  const [clickError, setClickError] = useState('')

  const recordImpression = useCallback((): Promise<boolean> => {
    if (impressionSentRef.current) return Promise.resolve(true)
    if (impressionPromiseRef.current) return impressionPromiseRef.current

    const request = fetch('/api/ads/impressions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ deliveryToken: delivery.deliveryToken }),
    })
      .then(async response => {
        if (!response.ok) return false
        const result = await response.json().catch(() => ({})) as { recorded?: unknown }
        return result.recorded === true
      })
      .catch(() => false)

    const pending = request.then(recorded => {
      if (recorded) impressionSentRef.current = true
      impressionPromiseRef.current = null
      return recorded
    })
    impressionPromiseRef.current = pending
    return pending
  }, [delivery.deliveryToken])

  useEffect(() => {
    const card = cardRef.current
    if (!card || typeof IntersectionObserver === 'undefined') return

    const observer = new IntersectionObserver(entries => {
      const entry = entries[0]
      if (entry?.isIntersecting && entry.intersectionRatio >= 0.25) {
        observer.unobserve(card)
        void recordImpression()
      }
    }, { threshold: [0.25] })

    observer.observe(card)
    return () => observer.disconnect()
  }, [recordImpression])

  useEffect(() => {
    const card = cardRef.current
    const video = videoRef.current
    if (!card || !video) return

    const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (motionQuery?.matches) return

    if (typeof IntersectionObserver === 'undefined') {
      if (document.visibilityState === 'visible') void video.play().catch(() => {})
      return () => video.pause()
    }

    let isVisible = false
    const updatePlayback = () => {
      if (isVisible && document.visibilityState === 'visible' && !motionQuery?.matches) {
        void video.play().catch(() => {})
      } else {
        video.pause()
      }
    }
    const observer = new IntersectionObserver(entries => {
      const entry = entries[0]
      isVisible = Boolean(entry?.isIntersecting && entry.intersectionRatio >= 0.25)
      updatePlayback()
    }, { threshold: [0, 0.25] })

    document.addEventListener('visibilitychange', updatePlayback)
    motionQuery?.addEventListener('change', updatePlayback)
    observer.observe(card)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', updatePlayback)
      motionQuery?.removeEventListener('change', updatePlayback)
      video.pause()
    }
  }, [delivery.deliveryToken, delivery.mediaType])

  const handleClick = async () => {
    if (opening) return
    // Open a blank tab synchronously inside the user gesture. The destination
    // is assigned only after the server accepts the click; clearing opener
    // immediately prevents the destination from controlling FreeTrust.
    const destinationWindow = window.open('about:blank', '_blank')
    if (destinationWindow) destinationWindow.opener = null
    setOpening(true)
    setClickError('')

    try {
      // Reuse the visibility impression request when one is in flight. The
      // server-side click RPC remains the authority on whether an impression
      // exists for this token.
      const impressionReady = await recordImpression()
      if (!impressionReady) throw new Error('Impression could not be recorded')

      const response = await fetch('/api/ads/clicks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ deliveryToken: delivery.deliveryToken }),
      })
      const result = await response.json().catch(() => ({})) as ClickResponse
      if (!response.ok || result.accepted !== true || typeof result.destinationUrl !== 'string') {
        throw new Error('Sponsored destination was not accepted')
      }

      // The destination comes from the server after token validation and
      // click checks; never navigate to a client-supplied URL.
      if (destinationWindow && !destinationWindow.closed) {
        destinationWindow.location.replace(result.destinationUrl)
      } else {
        window.location.assign(result.destinationUrl)
      }
    } catch {
      destinationWindow?.close()
      setClickError('This sponsored link could not be opened right now. Please try again.')
      setOpening(false)
    }
  }

  return (
    <article
      ref={cardRef}
      data-testid="paid-sponsored-campaign"
      aria-label={`Sponsored campaign: ${delivery.campaignName}`}
      style={{
        overflow: 'hidden',
        margin: '0 0 0.7rem',
        borderRadius: 12,
        border: '1px solid var(--ft-border-strong)',
        background: 'var(--ft-surface)',
        color: 'var(--ft-text)',
        boxShadow: '0 8px 22px rgba(2,6,23,.10)',
      }}
    >
      <div style={{ padding: '0.75rem 0.85rem 0.55rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--ft-accent)', fontSize: 10, fontWeight: 900, letterSpacing: '.12em', textTransform: 'uppercase' }}>
            <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: 999, background: '#34d399' }} />
            Sponsored
          </span>
          <span style={{ color: 'var(--ft-text-tertiary)', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {delivery.campaignName}
          </span>
        </div>
        <h2 style={{ margin: '0.45rem 0 0.3rem', color: 'var(--ft-text)', fontSize: 'clamp(1rem, 3.5vw, 1.2rem)', lineHeight: 1.2, letterSpacing: '-.025em' }}>
          {delivery.headline}
        </h2>
        <p style={{ margin: 0, color: 'var(--ft-text-secondary)', fontSize: '0.82rem', lineHeight: 1.45, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {delivery.description}
        </p>
      </div>

      {delivery.mediaUrl && delivery.mediaType ? (
        <div style={{ width: '100%', aspectRatio: '16 / 8', maxHeight: 250, background: 'var(--ft-bg)', overflow: 'hidden' }}>
          {delivery.mediaType === 'video' ? (
            <video
              ref={videoRef}
              src={delivery.mediaUrl}
              aria-label={delivery.headline}
              controls
              muted
              playsInline
              preload="metadata"
              style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
            />
          ) : (
            // Campaign creative URLs are validated HTTPS but are not limited to
            // a preconfigured host list, so keep this remote media unoptimized.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={delivery.mediaUrl}
              alt={delivery.headline}
              loading="lazy"
              style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
            />
          )}
        </div>
      ) : null}

      <div style={{ padding: '0.6rem 0.85rem 0.75rem' }}>
        <button
          type="button"
          onClick={handleClick}
          disabled={opening}
          aria-label={`${adCtaLabel(delivery.ctaAction)}: ${delivery.headline}`}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: 44,
            width: '100%',
            border: 'none',
            borderRadius: 10,
            padding: '0.65rem 1rem',
            background: 'var(--ft-accent)',
            color: 'var(--ft-bg)',
            font: 'inherit',
            fontSize: 13,
            fontWeight: 850,
            cursor: opening ? 'wait' : 'pointer',
            opacity: opening ? 0.72 : 1,
          }}
        >
          {opening ? 'Opening…' : adCtaLabel(delivery.ctaAction)}
        </button>
        {clickError ? (
          <p role="alert" style={{ margin: '0.65rem 0 0', color: 'var(--ft-danger)', fontSize: 12, lineHeight: 1.45 }}>
            {clickError}
          </p>
        ) : null}
        <details style={{ marginTop: 5, color: 'var(--ft-text-tertiary)', fontSize: 11 }}>
          <summary style={{ cursor: 'pointer', minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>Why am I seeing this?</summary>
          <p style={{ margin: '4px 0 0', lineHeight: 1.45 }}>
            This campaign was approved for sponsored placement on FreeTrust. Performance is measured using aggregate impressions and eligible clicks.
          </p>
        </details>
      </div>
    </article>
  )
}
