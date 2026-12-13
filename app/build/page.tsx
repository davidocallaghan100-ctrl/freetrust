'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { formatDistanceToNow } from 'date-fns'
import type { DesignSpec, SectionKey } from '@/lib/build/spec'
import { GENERATE_COST, PDF_COST, DISCLAIMER_TEXT } from '@/lib/build/spec'
import { createClient } from '@/lib/supabase/client'
import { useNativePlatform } from '@/lib/nativeApp'
import NativeIOSRestriction from '@/components/NativeIOSRestriction'
import { uploadBuildImages, validateBuildImageFiles, MAX_BUILD_IMAGES_PER_MESSAGE } from '@/lib/build/attachments'
import BuildChat, { type ChatMessage, type PendingImage, type SendStage } from '@/components/build/BuildChat'
import BuildSections, { type SectionRecord } from '@/components/build/BuildSections'
import BuildLoadingDots from '@/components/build/LoadingDots'

const BuildViewer = dynamic(() => import('@/components/build/BuildViewer'), { ssr: false })

interface ConversationSummary {
  id: string
  title: string
  created_at: string
  updated_at: string
  preview: { footprint_m: string; roof: string; swatch: string | null } | null
}

interface InsufficientFundsInfo {
  balance: number
  required: number
  action: string
}

export default function BuildPage() {
  const nativePlatform = useNativePlatform()
  const [balance, setBalance] = useState<number | null>(null)
  const [userId, setUserId] = useState<string | null>(null)
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const activeConversationIdRef = useRef<string | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [designSpec, setDesignSpec] = useState<DesignSpec | null>(null)
  const [renderError, setRenderError] = useState(false)
  const [sections, setSections] = useState<SectionRecord[]>([])
  const [activeSectionKey, setActiveSectionKey] = useState<SectionKey>('brief')
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [sendStage, setSendStage] = useState<SendStage>(null)
  const [generatingSection, setGeneratingSection] = useState<SectionKey | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [insufficientFunds, setInsufficientFunds] = useState<InsufficientFundsInfo | null>(null)
  const [loadingConvo, setLoadingConvo] = useState(false)
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([])
  const [imageError, setImageError] = useState<string | null>(null)

  useEffect(() => {
    if (nativePlatform === null || nativePlatform === 'ios') return
    const supabase = createClient()
    supabase.auth.getUser().then(({ data: { user } }) => setUserId(user?.id ?? null))
  }, [nativePlatform])

  // Kept in sync so the mount-time auto-load effect below can check the
  // LATEST activeConversationId without depending on a stale closure value
  // (the effect only runs once, so a state variable read inside its async
  // .then() would otherwise always see the value from mount time).
  useEffect(() => {
    activeConversationIdRef.current = activeConversationId
  }, [activeConversationId])

  // Monotonically increasing request counter used by loadConversation to
  // guard against out-of-order network responses. Without this, two
  // in-flight loadConversation calls (e.g. the mount-time auto-select
  // firing for the most-recent design, racing against a manual click on a
  // DIFFERENT saved design a moment later) can resolve in an order that
  // does not match the order they were requested in — whichever fetch
  // happens to land LAST silently overwrites the UI, even if the user's
  // manual click was the more recent user intent. Bumped at the start of
  // every loadConversation call; each call's own state-applying branch is
  // gated on "is my id still the latest requested id when I finish".
  const loadRequestIdRef = useRef(0)

  // Revoke blob: preview URLs when they're no longer needed to avoid
  // leaking memory across a long Build session.
  useEffect(() => {
    return () => {
      pendingImages.forEach(img => URL.revokeObjectURL(img.previewUrl))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handlePickImages = (files: FileList | null) => {
    if (!files || files.length === 0) return
    const arr = Array.from(files)
    const validationError = validateBuildImageFiles(arr, pendingImages.length)
    if (validationError) {
      setImageError(validationError)
      return
    }
    setImageError(null)
    setPendingImages(prev => [
      ...prev,
      ...arr.map(file => ({ file, previewUrl: URL.createObjectURL(file) })),
    ])
  }

  const handleRemoveImage = (index: number) => {
    setPendingImages(prev => {
      const target = prev[index]
      if (target) URL.revokeObjectURL(target.previewUrl)
      return prev.filter((_, i) => i !== index)
    })
    setImageError(null)
  }

  const refreshBalance = useCallback(async () => {
    try {
      const res = await fetch('/api/trust')
      if (res.ok) {
        const data = await res.json()
        setBalance(typeof data.balance === 'number' ? data.balance : null)
      }
    } catch { /* non-fatal */ }
  }, [])

  const refreshConversations = useCallback(async () => {
    try {
      const res = await fetch('/api/build/conversations')
      if (res.ok) {
        const data = await res.json()
        const list = data.conversations ?? []
        setConversations(list)
        return list as ConversationSummary[]
      }
    } catch { /* non-fatal */ }
    return [] as ConversationSummary[]
  }, [])

  useEffect(() => {
    if (nativePlatform === null || nativePlatform === 'ios') return
    refreshBalance()
  }, [refreshBalance, nativePlatform])

  const loadConversation = useCallback(async (id: string) => {
    const requestId = ++loadRequestIdRef.current
    setLoadingConvo(true)
    try {
      const res = await fetch(`/api/build/conversations/${id}`)
      // A newer loadConversation call was issued while this fetch was
      // in-flight (e.g. the user clicked a different saved design, or the
      // mount-time auto-select and a manual click raced) — this response
      // is stale. Discard it entirely rather than letting it stomp on
      // whatever the more recent call already applied or is about to
      // apply. Deliberately checked BEFORE the res.ok/json work below so a
      // stale failed response can't clear loadingConvo early either.
      if (requestId !== loadRequestIdRef.current) return
      if (!res.ok) return
      const data = await res.json()
      if (requestId !== loadRequestIdRef.current) return
      setActiveConversationId(id)
      setMessages((data.messages ?? []).map((m: { id: string; role: string; content: string; image_urls?: string[] }) => ({
        id: m.id, role: m.role, content: m.content, imageUrls: m.image_urls,
      })))
      setDesignSpec(data.latestDesignSpec ?? null)
      // Don't show the viewer's "could not be rendered" warning just
      // because a conversation hasn't produced a design yet (e.g. it
      // started with a greeting and is still mid-clarification) — that's
      // not a failure. History doesn't retain enough signal to tell a
      // genuine past parse failure apart from an ordinary conversational
      // turn, so default to no warning on reload; the placeholder model
      // shown when designSpec is null already communicates "nothing here
      // yet" without alarming language.
      setRenderError(false)
      setSections(data.sections ?? [])
      setActiveSectionKey('brief')
    } finally {
      // Only the most recent call should ever clear the loading flag —
      // a stale call finishing (even via its own finally) must not flip
      // loadingConvo back to false while a newer, still-in-flight call is
      // the one the user actually cares about seeing settle.
      if (requestId === loadRequestIdRef.current) setLoadingConvo(false)
    }
  }, [])

  // On first mount, auto-select the most-recently-updated saved design (if
  // any) so the 3D model + 12-section tabs are visible immediately on page
  // load/refresh, instead of requiring an explicit tap into "Saved Designs"
  // every time. /api/build/conversations already returns conversations
  // ordered newest-updated-first, so the first item is the right pick. A
  // brand-new user with zero saved designs still gets the current
  // empty-state experience (blank composer, empty "Saved Designs" list) —
  // nothing to auto-select, no-op.
  useEffect(() => {
    if (nativePlatform === null || nativePlatform === 'ios') return
    let cancelled = false
    refreshConversations().then(list => {
      if (cancelled) return
      if (list.length > 0 && !activeConversationIdRef.current) {
        loadConversation(list[0].id)
      }
    })
    return () => { cancelled = true }
    // Intentionally run once on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativePlatform])

  const startNewConversation = () => {
    setActiveConversationId(null)
    setMessages([])
    setDesignSpec(null)
    setRenderError(false)
    setSections([])
    setActiveSectionKey('brief')
    setInsufficientFunds(null)
    pendingImages.forEach(img => URL.revokeObjectURL(img.previewUrl))
    setPendingImages([])
    setImageError(null)
  }

  const handleSend = async () => {
    const message = input.trim()
    const imagesToSend = pendingImages
    if ((!message && imagesToSend.length === 0) || sending || !userId) return
    setInput('')
    setSending(true)
    // Best-effort, client-side-only stage label for the "thinking"
    // placeholder — no real server progress events, just an honest
    // description of what this client is doing right now (uploading vs.
    // waiting on the AI vs. the brief pause before the viewer updates).
    setSendStage(imagesToSend.length > 0 ? 'uploading' : 'thinking')
    setInsufficientFunds(null)
    setImageError(null)

    const tempUserId = `tmp-${Date.now()}`
    const localPreviewUrls = imagesToSend.map(img => img.previewUrl)
    setMessages(prev => [...prev, { id: tempUserId, role: 'user', content: message, localPreviewUrls }])

    try {
      // Upload images first (free — no Trust Coin cost). Only the
      // subsequent /api/build/generate call charges GENERATE_COST.
      let imagePaths: string[] = []
      if (imagesToSend.length > 0) {
        try {
          imagePaths = await uploadBuildImages(createClient(), imagesToSend.map(i => i.file), { userId })
        } catch (uploadErr) {
          const msg = uploadErr instanceof Error ? uploadErr.message : 'Could not upload reference photos.'
          setImageError(msg)
          setMessages(prev => prev.filter(m => m.id !== tempUserId))
          setInput(message)
          return
        }
      }
      // Clear the composer's pending images only after a successful upload —
      // keeps them visible (and retryable) if the upload step failed above.
      setPendingImages([])
      setSendStage('thinking')

      const res = await fetch('/api/build/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: activeConversationId, message, imageUrls: imagePaths }),
      })
      const data = await res.json()

      if (res.status === 402) {
        setInsufficientFunds({ balance: data.balance ?? 0, required: data.required ?? GENERATE_COST, action: 'generate this design' })
        setMessages(prev => prev.filter(m => m.id !== tempUserId))
        setInput(message)
        return
      }
      if (!res.ok) {
        setMessages(prev => [...prev, { id: `err-${Date.now()}`, role: 'assistant', content: data.error || 'Something went wrong — please try again.' }])
        return
      }

      // Response has landed — hold the placeholder for one more brief beat
      // with a "rendering" label before swapping in the real message and
      // updating the 3D viewer, so the transition doesn't feel abrupt.
      setSendStage('rendering')
      await new Promise(resolve => setTimeout(resolve, 350))

      if (!activeConversationId && data.conversationId) {
        setActiveConversationId(data.conversationId)
        refreshConversations()
      }

      setMessages(prev => [...prev, { id: data.messageId ?? `ai-${Date.now()}`, role: 'assistant', content: data.reply, renderError: data.renderError }])
      if (data.designSpec) {
        setDesignSpec(data.designSpec)
        setRenderError(false)
      } else if (data.renderError) {
        // Genuine parse failure — keep showing the last valid design
        // underneath (designSpec state is untouched), just surface the
        // viewer's warning overlay on top of it.
        setRenderError(true)
      }
      // else: a conversational turn (greeting, clarifying question) with
      // no design produced — leave designSpec/renderError exactly as they
      // were; there's nothing to warn about, Trust Coins were refunded
      // server-side if no design existed yet (data.refunded).
      if (typeof data.newBalance === 'number') setBalance(data.newBalance)

      // Refresh sections (core sections were upserted server-side).
      const convoId = data.conversationId ?? activeConversationId
      if (convoId) {
        const secRes = await fetch(`/api/build/conversations/${convoId}`)
        if (secRes.ok) {
          const secData = await secRes.json()
          setSections(secData.sections ?? [])
        }
      }
    } catch (err) {
      console.error(err)
      setMessages(prev => [...prev, { id: `err-${Date.now()}`, role: 'assistant', content: 'Network error — please try again.' }])
    } finally {
      setSending(false)
      setSendStage(null)
    }
  }

  const handleGenerateSection = async (key: SectionKey) => {
    if (!activeConversationId) return
    setGeneratingSection(key)
    setInsufficientFunds(null)
    try {
      const res = await fetch('/api/build/sections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: activeConversationId, sectionKey: key }),
      })
      const data = await res.json()
      if (res.status === 402) {
        setInsufficientFunds({ balance: data.balance ?? 0, required: data.required ?? 3, action: 'generate this section' })
        return
      }
      if (!res.ok) {
        alert(data.error || 'Could not generate this section.')
        return
      }
      setSections(prev => {
        const filtered = prev.filter(s => s.section_key !== key)
        return [...filtered, data.section]
      })
      if (typeof data.newBalance === 'number') setBalance(data.newBalance)
    } catch (err) {
      console.error(err)
      alert('Network error — please try again.')
    } finally {
      setGeneratingSection(null)
    }
  }

  const handleDownloadPdf = async () => {
    if (!activeConversationId) return
    setDownloading(true)
    setInsufficientFunds(null)
    try {
      const res = await fetch('/api/build/pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: activeConversationId }),
      })
      if (res.status === 402) {
        const data = await res.json()
        setInsufficientFunds({ balance: data.balance ?? 0, required: data.required ?? PDF_COST, action: 'download building steps' })
        return
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        alert(data.error || 'Could not generate the PDF.')
        return
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `freetrust-build-${activeConversationId.slice(0, 8)}.pdf`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      refreshBalance()
    } catch (err) {
      console.error(err)
      alert('Network error — please try again.')
    } finally {
      setDownloading(false)
    }
  }

  if (nativePlatform === 'ios') {
    return <NativeIOSRestriction feature="Trust Coin-powered AI design generation and PDF exports" />
  }

  return (
    <div className="ft-build-studio" style={{ maxWidth: 480, margin: '0 auto', minHeight: '100vh', background: 'var(--build-bg)', color: 'var(--build-text)', display: 'flex', flexDirection: 'column' }}>
      <style>{`
        .ft-build-studio {
          --build-bg: #0a1420;
          --build-panel: #0c1a27;
          --build-viewer-bg: #081420;
          --build-surface: #0e1f2e;
          --build-border: #1c3548;
          --build-text: #e6f1f5;
          --build-muted: #8ca7b5;
          --build-accent: #2dd4bf;
          --build-accent-soft: #134e4a;
          --build-accent-contrast: #04201c;
          --build-accent-disabled-contrast: #04201c;
          --build-user-bg: linear-gradient(135deg, #134e4a, #0f3d3a);
          --build-user-border: #134e4a;
          --build-warning: #f59e0b;
          --build-warning-soft: rgba(245,158,11,0.08);
          --build-warning-border: rgba(245,158,11,0.4);
          --build-credit: #f4c451;
          --build-credit-soft: rgba(244,196,81,0.08);
          --build-credit-border: #f4c451;
          --build-swatch-border: rgba(230,241,245,0.15);
          --build-header-bg: linear-gradient(180deg,#0c1c2a,#0a1420);
          --build-viewer-label-bg: rgba(0,0,0,0.35);
          --build-viewer-label-text: #8ca7b5;
          --build-viewer-label-border: #1c3548;
          --build-viewer-name: #2dd4bf;
          --build-viewer-warning-bg: rgba(0,0,0,0.5);
          --build-close-bg: rgba(15,23,42,0.8);
          --build-close-text: #ffffff;
          --build-close-border: rgba(255,255,255,0.22);
        }
        [data-theme="light"] .ft-build-studio {
          --build-bg: #ffffff;
          --build-panel: #f8fafc;
          --build-viewer-bg: #f8fafc;
          --build-surface: #f1f5f9;
          --build-border: #dbeafe;
          --build-text: #0f172a;
          --build-muted: #475569;
          --build-accent: #0369a1;
          --build-accent-soft: #eff6ff;
          --build-accent-contrast: #ffffff;
          --build-accent-disabled-contrast: #64748b;
          --build-user-bg: linear-gradient(135deg, #dbeafe, #bfdbfe);
          --build-user-border: #93c5fd;
          --build-warning: #92400e;
          --build-warning-soft: rgba(245,158,11,0.12);
          --build-warning-border: rgba(217,119,6,0.42);
          --build-credit: #92400e;
          --build-credit-soft: rgba(245,158,11,0.1);
          --build-credit-border: #fcd34d;
          --build-swatch-border: rgba(15,23,42,0.16);
          --build-header-bg: linear-gradient(180deg,#ffffff,#f8fafc);
          --build-viewer-label-bg: rgba(255,255,255,0.9);
          --build-viewer-label-text: #475569;
          --build-viewer-label-border: #bfdbfe;
          --build-viewer-name: #0369a1;
          --build-viewer-warning-bg: rgba(255,255,255,0.94);
          --build-close-bg: rgba(255,255,255,0.94);
          --build-close-text: #0f172a;
          --build-close-border: rgba(148,163,184,0.55);
        }
      `}</style>
      {/* Header */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px',
        borderBottom: '1px solid var(--build-border)', background: 'var(--build-header-bg)',
        position: 'sticky', top: 0, zIndex: 20,
      }}>
        <div>
          <h1 style={{ fontSize: 17, margin: 0, color: 'var(--build-text)', display: 'flex', alignItems: 'center', gap: 8 }}>🏗️ Build</h1>
          <div style={{ fontSize: 11, color: 'var(--build-muted)', marginTop: 2 }}>AI architecture design studio</div>
        </div>
        <Link href="/wallet" style={{ textDecoration: 'none' }}>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 6, background: 'var(--build-panel)', border: '1px solid var(--build-border)',
            borderRadius: 999, padding: '6px 12px', fontSize: 13, fontWeight: 600, color: 'var(--build-credit)',
          }}>
            💎 {balance ?? '—'} <small style={{ color: 'var(--build-muted)', fontWeight: 400, marginLeft: 2 }}>TC</small>
          </div>
        </Link>
      </div>

      {/* Sticky 3D viewer */}
      <div style={{ position: 'sticky', top: 57, zIndex: 10, background: 'var(--build-viewer-bg)', borderBottom: '1px solid var(--build-border)' }}>
        <div style={{ height: '34vh', minHeight: 230 }}>
          <BuildViewer designSpec={designSpec} renderError={renderError} />
        </div>
      </div>

      {/* Persistent disclaimer */}
      <div style={{
        fontSize: 10.5, lineHeight: 1.4, color: 'var(--build-muted)', padding: '8px 16px', textAlign: 'center',
        borderBottom: '1px solid var(--build-border)', background: 'var(--build-panel)',
      }}>
        <b style={{ color: 'var(--build-warning)' }}>Conceptual only.</b> {DISCLAIMER_TEXT}
      </div>

      {insufficientFunds && (
        <div style={{
          margin: '10px 16px 0', padding: '10px 12px', borderRadius: 10, background: 'var(--build-warning-soft)',
          border: '1px solid var(--build-warning-border)', fontSize: 12.5, color: 'var(--build-warning)',
        }}>
          You need {insufficientFunds.required} TC to {insufficientFunds.action}, but your balance is {insufficientFunds.balance} TC.{' '}
          <Link href="/wallet" style={{ color: 'var(--build-accent)', fontWeight: 600 }}>Top up your Trust Wallet →</Link>
        </div>
      )}

      {/* Conversation list */}
      <div style={{ display: 'flex', gap: 8, padding: '10px 14px', overflowX: 'auto', borderBottom: '1px solid var(--build-border)' }}>
        {conversations.map(c => (
          <button
            key={c.id}
            onClick={() => loadConversation(c.id)}
            style={{
              flexShrink: 0, fontSize: 11, padding: '6px 12px', borderRadius: 999, whiteSpace: 'nowrap',
              border: `1px solid ${c.id === activeConversationId ? 'var(--build-accent)' : 'var(--build-border)'}`,
              color: c.id === activeConversationId ? 'var(--build-accent)' : 'var(--build-muted)',
              background: c.id === activeConversationId ? 'var(--build-accent-soft)' : 'var(--build-surface)',
              cursor: 'pointer',
            }}
          >
            {c.title || 'Untitled design'}
          </button>
        ))}
        <button
          onClick={startNewConversation}
          style={{
            flexShrink: 0, fontSize: 11, fontWeight: 600, padding: '6px 12px', borderRadius: 999,
            border: '1px solid var(--build-credit-border)', color: 'var(--build-credit)', background: 'var(--build-credit-soft)', cursor: 'pointer',
          }}
        >
          + New design
        </button>
      </div>

      {loadingConvo && <div style={{ padding: 14, fontSize: 12, color: 'var(--build-muted)', textAlign: 'center' }}>Loading…</div>}

      {/* Chat */}
      <BuildChat
        messages={messages}
        input={input}
        onInputChange={setInput}
        onSend={handleSend}
        sending={sending}
        sendStage={sendStage}
        generateCost={GENERATE_COST}
        pendingImages={pendingImages}
        onPickImages={handlePickImages}
        onRemoveImage={handleRemoveImage}
        imageError={imageError}
        maxImages={MAX_BUILD_IMAGES_PER_MESSAGE}
      />

      {/* Action row */}
      <div style={{ display: 'flex', gap: 8, padding: '0 16px 12px', flexWrap: 'wrap' }}>
        <div style={{
          fontSize: 12, fontWeight: 600, borderRadius: 10, padding: '8px 12px', border: '1px solid var(--build-accent)',
          color: 'var(--build-accent)', background: 'var(--build-accent-soft)',
        }}>
          ✨ Generate — {GENERATE_COST} TC (type a message above)
        </div>
        <button
          onClick={handleDownloadPdf}
          disabled={!activeConversationId || downloading}
          style={{
            fontSize: 12, fontWeight: 600, borderRadius: 10, padding: '8px 12px', border: '1px solid var(--build-credit-border)',
            color: 'var(--build-credit)', background: 'var(--build-credit-soft)',
            cursor: !activeConversationId || downloading ? 'default' : 'pointer',
            opacity: !activeConversationId ? 0.5 : 1,
            display: 'flex', alignItems: 'center', gap: 8,
          }}
        >
          {downloading ? (<><BuildLoadingDots color="var(--build-credit)" size={4} /> Preparing PDF…</>) : `⬇ Download Steps — ${PDF_COST} TC`}
        </button>
      </div>

      {/* 12-section tabbed system */}
      {activeConversationId && (
        <BuildSections
          sections={sections}
          activeKey={activeSectionKey}
          onSelect={setActiveSectionKey}
          onGenerate={handleGenerateSection}
          generatingKey={generatingSection}
          disabled={!!generatingSection}
        />
      )}

      {/* Saved Designs — full list/gallery of past conversations. The top
          chip row stays as the quick-switch/"+ New design" affordance;
          this section is the more visible, browsable version David asked
          for, reusing the same loadConversation logic (no duplication). */}
      <div style={{ padding: '20px 16px 32px', borderTop: '1px solid var(--build-border)' }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--build-text)', marginBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
          📁 Saved Designs
        </div>
        {conversations.length === 0 ? (
          <div style={{
            fontSize: 12.5, color: 'var(--build-muted)', textAlign: 'center', padding: '18px 12px',
            border: '1px dashed var(--build-border)', borderRadius: 12, background: 'var(--build-panel)',
          }}>
            No saved designs yet — start a conversation above and your designs will show up here.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {conversations.map(c => {
              const isActive = c.id === activeConversationId
              return (
                <button
                  key={c.id}
                  onClick={() => loadConversation(c.id)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left', width: '100%',
                    padding: '10px 12px', borderRadius: 12, cursor: 'pointer',
                    border: `1px solid ${isActive ? 'var(--build-accent)' : 'var(--build-border)'}`,
                    background: isActive ? 'var(--build-accent-soft)' : 'var(--build-surface)',
                  }}
                >
                  <div style={{
                    flexShrink: 0, width: 34, height: 34, borderRadius: 9,
                    background: c.preview?.swatch ?? 'var(--build-border)',
                    border: '1px solid var(--build-swatch-border)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 15,
                  }}>
                    {!c.preview?.swatch && '🏗️'}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{
                      fontSize: 13, fontWeight: 600, color: isActive ? 'var(--build-accent)' : 'var(--build-text)',
                      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                    }}>
                      {c.title || 'Untitled design'}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--build-muted)', marginTop: 2 }}>
                      {(() => {
                        try { return formatDistanceToNow(new Date(c.updated_at), { addSuffix: true }) } catch { return '' }
                      })()}
                      {c.preview?.footprint_m ? ` · ${c.preview.footprint_m}` : ''}
                      {c.preview?.roof ? ` · ${c.preview.roof} roof` : ''}
                    </div>
                  </div>
                  <div style={{ flexShrink: 0, fontSize: 13, color: 'var(--build-muted)' }}>›</div>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
