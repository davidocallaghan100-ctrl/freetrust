'use client'
import React, { useEffect } from 'react'
import { useRouter } from 'next/navigation'

export default function ConnectRefreshPage() {
  const router = useRouter()
  useEffect(() => {
    // Automatically re-trigger onboarding when Stripe redirects here due to expiry
    const restart = async () => {
      try {
        const res = await fetch('/api/stripe/connect')
        const data = await res.json()
        if (data.url) window.location.href = data.url
        else if (!res.ok || data.code === 'country_required') router.replace('/seller/connect')
      } catch {
        router.replace('/seller/connect')
      }
    }
    restart()
  }, [router])

  return (
    <div style={{ minHeight: 'calc(100vh - 58px)', background: 'var(--ft-bg)', color: 'var(--ft-text)', fontFamily: 'system-ui', paddingTop: 64, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ color: 'var(--ft-text-tertiary)' }}>Refreshing your onboarding link…</div>
    </div>
  )
}
