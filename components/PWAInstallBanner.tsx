'use client'
import { useEffect, useState } from 'react'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'

// Minimal BeforeInstallPromptEvent shape — not in the standard DOM lib yet.
type BIP = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

export default function PWAInstallBanner() {
  const pathname = usePathname()
  const t = useTranslations('common')
  const [prompt, setPrompt] = useState<BIP | null>(null)
  const [show, setShow] = useState(false)
  const isAdmin = pathname === '/admin' || pathname.startsWith('/admin/')
  const hasMobileServiceCheckoutBar = /^\/services\/[^/]+/.test(pathname)

  useEffect(() => {
    const handler = (e: Event) => {
      if (isAdmin) return
      e.preventDefault()
      setPrompt(e as BIP)
      setShow(true)
    }
    window.addEventListener('beforeinstallprompt', handler)
    return () => window.removeEventListener('beforeinstallprompt', handler)
  }, [isAdmin])

  const handleInstall = async () => {
    if (!prompt) return
    await prompt.prompt()
    const result = await prompt.userChoice
    if (result.outcome === 'accepted') setShow(false)
  }

  if (!show || isAdmin) return null

  return (
    <div
      style={{
        position: 'fixed',
        bottom: hasMobileServiceCheckoutBar ? '160px' : '80px',
        left: '50%',
        transform: 'translateX(-50%)',
        background: '#00b4d8',
        color: '#fff',
        padding: '12px 24px',
        borderRadius: '999px',
        zIndex: 9999,
        display: 'flex',
        gap: '12px',
        alignItems: 'center',
        boxShadow: '0 4px 20px rgba(0,0,0,0.4)',
      }}
    >
      <span style={{ fontWeight: 600 }}>{t('installApp')}</span>
      <button
        type="button"
        onClick={handleInstall}
        style={{
          background: '#fff',
          color: '#00b4d8',
          border: 'none',
          borderRadius: '999px',
          padding: '6px 16px',
          fontWeight: 700,
          cursor: 'pointer',
        }}
      >
        {t('install')}
      </button>
      <button
        type="button"
        onClick={() => setShow(false)}
        style={{
          background: 'none',
          border: 'none',
          color: '#fff',
          fontSize: '18px',
          cursor: 'pointer',
          padding: '0 4px',
        }}
        aria-label={t('dismiss')}
      >
        ✕
      </button>
    </div>
  )
}
