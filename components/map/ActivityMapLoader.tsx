'use client'

import dynamic from 'next/dynamic'

// Mapbox GL requires browser APIs; keep the client-only import in a Client Component.
const ActivityMap = dynamic(() => import('./ActivityMap'), {
  ssr: false,
  loading: () => (
    <div style={{
      flex: 1,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'var(--ft-bg)',
      minHeight: '60vh',
    }}>
      <div style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12,
      }}>
        <div style={{
          width: 44, height: 44, borderRadius: '50%',
          border: '3px solid var(--ft-surface)',
          borderTop: '3px solid #00d4aa',
          animation: 'ft-spin 0.8s linear infinite',
        }} />
        <p style={{ color: 'var(--ft-text-tertiary)', fontSize: 13 }}>Loading map…</p>
        <style>{`@keyframes ft-spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    </div>
  ),
})

export default function ActivityMapLoader() {
  return <ActivityMap />
}
