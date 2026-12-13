'use client'
import { useState, useMemo, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { withDashFreeCopyTranslator } from '@/lib/landingCopy'

// ── Animated counter ──────────────────────────────────────────────────────────
function AnimatedNum({ value, prefix = '', suffix = '' }: { value: number; prefix?: string; suffix?: string }) {
  const [displayed, setDisplayed] = useState(value)
  const prev = useRef(value)

  useEffect(() => {
    if (value === prev.current) return
    const from = prev.current
    prev.current = value
    const dur = 600
    const t0 = performance.now()
    const tick = (now: number) => {
      const p = Math.min((now - t0) / dur, 1)
      const e = 1 - Math.pow(1 - p, 3)
      setDisplayed(Math.round(from + (value - from) * e))
      if (p < 1) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }, [value])

  return <>{prefix}{displayed.toLocaleString()}{suffix}</>
}

// ── Slider ────────────────────────────────────────────────────────────────────
function Slider({
  label, value, min, max, step = 1, format, onChange,
}: {
  label: string; value: number; min: number; max: number; step?: number
  format?: (v: number) => string; onChange: (v: number) => void
}) {
  const pct = ((value - min) / (max - min)) * 100
  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
        <span style={{ fontSize: 13, color: 'var(--roi-muted)' }}>{label}</span>
        <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--roi-text)' }}>
          {format ? format(value) : value}
        </span>
      </div>
      <div style={{ position: 'relative', height: 20, display: 'flex', alignItems: 'center' }}>
        {/* Track */}
        <div style={{
          position: 'absolute', left: 0, right: 0, height: 4,
          borderRadius: 2, background: 'var(--roi-track)',
        }} />
        {/* Fill */}
        <div style={{
          position: 'absolute', left: 0, width: `${pct}%`, height: 4,
          borderRadius: 2, background: 'linear-gradient(90deg,#10b981,#34d399)',
          transition: 'width 0.1s',
        }} />
        <input
          type="range" min={min} max={max} step={step} value={value}
          onChange={e => onChange(Number(e.target.value))}
          style={{
            position: 'absolute', inset: 0, width: '100%', opacity: 0,
            cursor: 'pointer', height: '100%', margin: 0,
          }}
        />
        {/* Thumb */}
        <div style={{
          position: 'absolute', left: `${pct}%`, transform: 'translateX(-50%)',
          width: 16, height: 16, borderRadius: '50%',
          background: '#10b981', border: '2px solid var(--roi-thumb-border)',
          boxShadow: '0 0 8px rgba(16,185,129,0.5)',
          pointerEvents: 'none', transition: 'left 0.1s',
        }} />
      </div>
    </div>
  )
}

// ── Tier computation ──────────────────────────────────────────────────────────
type TierTone = 'platinum' | 'gold' | 'silver' | 'member'

function getTier(annual: number, labels: Record<string, string>): { label: string; color: string; emoji: string; tone: TierTone } {
  if (annual >= 10000) return { label: labels.platinum, color: 'var(--ft-accent)', emoji: '💎', tone: 'platinum' }
  if (annual >= 5000) return { label: labels.gold, color: '#f59e0b', emoji: '🥇', tone: 'gold' }
  if (annual >= 1000) return { label: labels.silver, color: '#94a3b8', emoji: '🥈', tone: 'silver' }
  return { label: labels.member, color: '#64748b', emoji: '🌱', tone: 'member' }
}

// ── Main component ────────────────────────────────────────────────────────────
export default function ROICalculator() {
  const translate = useTranslations('landing.roi')
  const t = useMemo(() => withDashFreeCopyTranslator(translate), [translate])
  const [mode, setMode] = useState<'seller' | 'buyer'>('seller')

  // Seller inputs
  const [listings, setListings] = useState(5)
  const [orderValue, setOrderValue] = useState(50)
  const [orders, setOrders]   = useState(10)
  const [onTime, setOnTime]   = useState(true)

  // Buyer inputs
  const [purchases, setPurchases] = useState(3)
  const [reviews, setReviews]     = useState(2)

  const result = useMemo(() => {
    if (mode === 'seller') {
      const fromListings   = listings * 100
      const fromOrders     = orders * (onTime ? 150 : 50)
      const fromReviews    = Math.round(orders * 0.7 * 50)
      const monthly        = fromListings + fromOrders + fromReviews
      const annual         = monthly * 12
      const feeReduction   = annual >= 10000 ? 3 : annual >= 5000 ? 2 : annual >= 1000 ? 1 : 0
      // Real EUR earnings: gross revenue minus platform fee (5% standard, reduced by tier)
      const platformFeePct = Math.max(5 - feeReduction, 2)
      const monthlyGross   = orders * orderValue
      const monthlyNet     = Math.round(monthlyGross * (1 - platformFeePct / 100))
      const annualGross    = monthlyGross * 12
      const annualNet      = monthlyNet * 12
      const moneySaved     = Math.round(annualGross * (feeReduction / 100))
      return { monthly, annual, feeReduction, moneySaved, monthlyGross, monthlyNet, annualGross, annualNet, platformFeePct }
    } else {
      const fromConfirming = purchases * 25
      const fromReviewing  = reviews * 55
      const monthly        = fromConfirming + fromReviewing
      const annual         = monthly * 12
      const feeReduction   = annual >= 1000 ? 1 : 0
      return { monthly, annual, feeReduction, moneySaved: 0, monthlyGross: 0, monthlyNet: 0, annualGross: 0, annualNet: 0, platformFeePct: 5 }
    }
  }, [mode, listings, orderValue, orders, onTime, purchases, reviews])

  const tier = getTier(result.annual, t.raw('tiers') as Record<string, string>)

  return (
    <div className="ft-roi-calculator" style={{
      background: 'linear-gradient(135deg, var(--roi-bg-start) 0%, var(--roi-bg-end) 100%)',
      border: '1px solid var(--roi-border)',
      borderRadius: 20,
      overflow: 'hidden',
      boxShadow: '0 4px 40px rgba(16,185,129,0.08)',
    }}>
      {/* Mode tabs */}
      <div className="roi-tabs" style={{
        display: 'flex', borderBottom: '1px solid var(--roi-divider)',
        background: 'var(--roi-tabs-bg)',
      }}>
        {(['seller', 'buyer'] as const).map(m => (
          <button
            className={`roi-mode-tab${mode === m ? ' is-active' : ''}`}
            key={m}
            onClick={() => setMode(m)}
            style={{
              flex: 1, padding: '14px 20px', border: 'none', cursor: 'pointer',
              fontSize: 14, fontWeight: 700, transition: 'all 0.2s',
              background: mode === m
                ? m === 'seller' ? 'rgba(16,185,129,0.12)' : 'rgba(59,130,246,0.12)'
                : 'transparent',
              color: mode === m
                ? m === 'seller' ? '#34d399' : '#60a5fa'
                : '#64748b',
              borderBottom: mode === m
                ? `2px solid ${m === 'seller' ? '#10b981' : '#3b82f6'}`
                : '2px solid transparent',
            }}
          >
            {m === 'seller' ? t('sellerTab') : t('buyerTab')}
          </button>
        ))}
      </div>

      <div className="roi-grid" style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)',
        gap: 0,
      }}>
        {/* ── Left: Inputs ── */}
        <div className="roi-left" style={{
          padding: '24px 16px',
          borderRight: '1px solid var(--roi-divider)',
          display: 'flex',
          flexDirection: 'column',
        }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--roi-muted-strong)', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: 20 }}>
            {t('activity')}
          </div>

          {mode === 'seller' ? (
            <>
              {/* Sliders group */}
              <div>
                <Slider
                  label={t('listingsPerMonth')}
                  value={listings} min={1} max={20}
                  onChange={setListings}
                />
                <Slider
                  label={t('avgOrderValue')}
                  value={orderValue} min={10} max={500} step={5}
                  format={v => `€${v}`}
                  onChange={setOrderValue}
                />
                <Slider
                  label={t('ordersPerMonth')}
                  value={orders} min={1} max={30}
                  onChange={setOrders}
                />
                {/* On-time toggle */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
                  <span style={{ fontSize: 13, color: 'var(--roi-muted)' }}>{t('deliverOnTime')}</span>
                  <button
                    onClick={() => setOnTime(v => !v)}
                    style={{
                      width: 44, height: 24, borderRadius: 12, border: 'none', cursor: 'pointer',
                      position: 'relative', transition: 'background 0.2s',
                      background: onTime ? '#10b981' : 'var(--roi-toggle-off)',
                    }}
                  >
                    <div style={{
                      position: 'absolute', top: 3, width: 18, height: 18,
                      borderRadius: '50%', background: '#fff', transition: 'left 0.2s',
                      left: onTime ? 23 : 3,
                    }} />
                  </button>
                </div>
              </div>
              {/* Tip card pinned to bottom */}
              <div style={{ marginTop: 'auto', paddingTop: 16 }}>
                <div style={{ padding: '12px 14px', background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.15)', borderRadius: 10, fontSize: 12, color: 'var(--roi-success-text)', lineHeight: 1.6 }}>
                  {onTime
                    ? <>⚡ {t('onTimeTip')} <strong>+150₮</strong> {t('perOrder')}</>
                    : <>📦 {t('lateTip')} <strong>+50₮</strong> {t('perOrder')}</>
                  }
                </div>
              </div>
            </>
          ) : (
            <>
              {/* Sliders group */}
              <div>
                <Slider
                  label={t('purchasesPerMonth')}
                  value={purchases} min={1} max={10}
                  onChange={setPurchases}
                />
                <Slider
                  label={t('reviewsPerMonth')}
                  value={reviews} min={0} max={10}
                  onChange={setReviews}
                />
              </div>
              {/* Tip card pinned to bottom */}
              <div style={{ marginTop: 'auto', paddingTop: 16 }}>
                <div style={{ padding: '12px 14px', background: 'rgba(59,130,246,0.08)', border: '1px solid rgba(59,130,246,0.15)', borderRadius: 10, fontSize: 12, color: 'var(--roi-info-text)', lineHeight: 1.6 }}>
                  💡 {t('reviewTipLead')} <strong>+55₮</strong> {t('reviewTipTail')}
                </div>
              </div>
            </>
          )}
        </div>

        {/* ── Right: Output ── */}
        <div className="roi-right" style={{ padding: '24px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--roi-muted-strong)', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: 6 }}>
            {t('earnings')}
          </div>

          {/* ── Real EUR earnings (seller only) ── */}
          {mode === 'seller' && (
            <>
              {/* Monthly real money */}
              <div style={{
                background: 'linear-gradient(135deg, rgba(16,185,129,0.12), rgba(56,189,248,0.08))',
                border: '1px solid rgba(16,185,129,0.3)',
                borderRadius: 12, padding: '14px 16px',
              }}>
                <div style={{ fontSize: 11, color: 'var(--roi-success-text)', marginBottom: 4, fontWeight: 600 }}>{t('monthlyRevenue')}</div>
                <div style={{ fontSize: 32, fontWeight: 900, color: 'var(--roi-text)', lineHeight: 1 }}>
                  €<AnimatedNum value={result.monthlyNet} />
                </div>
                <div style={{ fontSize: 11, color: 'var(--roi-muted-strong)', marginTop: 4 }}>
                  €<AnimatedNum value={result.monthlyGross} /> {t('gross')} · {t('feeDeducted', {fee: result.platformFeePct})}
                </div>
              </div>

              {/* Annual real money */}
              <div style={{
                background: 'var(--roi-subcard-bg)', border: '1px solid var(--roi-positive-border)',
                borderRadius: 12, padding: '12px 14px',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                gap: 8, minWidth: 0,
              }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 11, color: 'var(--roi-muted-strong)', marginBottom: 3 }}>{t('annualRevenue')}</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: 'var(--roi-success)', whiteSpace: 'nowrap' }}>
                    €<AnimatedNum value={result.annualNet} />
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--roi-faint)', marginTop: 2 }}>
                    €<AnimatedNum value={result.annualGross} /> {t('gross')}
                  </div>
                </div>
                {/* Tier badge */}
                <div className={`roi-tier roi-tier-${tier.tone}`} style={{
                  background: `color-mix(in srgb, ${tier.color} 10%, transparent)`, border: `1px solid color-mix(in srgb, ${tier.color} 25%, transparent)`,
                  borderRadius: 8, padding: '5px 8px', textAlign: 'center', flexShrink: 0,
                }}>
                  <div style={{ fontSize: 16, lineHeight: 1 }}>{tier.emoji}</div>
                  <div className="roi-tier-label" style={{ fontSize: 10, fontWeight: 700, color: tier.color, letterSpacing: '0.04em', marginTop: 2, whiteSpace: 'nowrap' }}>
                    {tier.label}
                  </div>
                </div>
              </div>
            </>
          )}

          {/* Monthly TrustCoins */}
          <div style={{
            background: 'var(--roi-trust-bg)', border: '1px solid var(--roi-positive-border)',
            borderRadius: 12, padding: '12px 16px',
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          }}>
            <div>
              <div style={{ fontSize: 11, color: 'var(--roi-muted-strong)', marginBottom: 3 }}>{t('monthlyTrustCoins')}</div>
              <div style={{ fontSize: 24, fontWeight: 900, color: 'var(--roi-success)', lineHeight: 1 }}>
                <AnimatedNum value={result.monthly} suffix="₮" />
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: 11, color: 'var(--roi-muted-strong)', marginBottom: 3 }}>{t('annual')}</div>
              <div style={{ fontSize: 16, fontWeight: 800, color: 'var(--roi-success)' }}>
                <AnimatedNum value={result.annual} suffix="₮" />
              </div>
            </div>
          </div>

          {/* Fee saving */}
          <div style={{
            background: result.feeReduction > 0 ? 'rgba(245,158,11,0.08)' : 'var(--roi-subcard-bg)',
            border: `1px solid ${result.feeReduction > 0 ? 'rgba(245,158,11,0.2)' : 'var(--roi-subcard-border)'}`,
            borderRadius: 12, padding: '12px 16px',
          }}>
            <div style={{ fontSize: 11, color: 'var(--roi-muted-strong)', marginBottom: 3 }}>{t('feeReduction')}</div>
            <div style={{ fontSize: 18, fontWeight: 800, color: result.feeReduction > 0 ? 'var(--roi-warning)' : 'var(--roi-faint)' }}>
              {result.feeReduction > 0
                ? <><AnimatedNum value={result.feeReduction} suffix="%" /> {t('offPlatformFees')}</>
                : t('unlockSavings')
              }
            </div>
            {result.moneySaved > 0 && (
              <div style={{ fontSize: 12, color: 'var(--roi-muted-strong)', marginTop: 4 }}>
                ≈ <strong style={{ color: 'var(--roi-warning-bright)' }}>€<AnimatedNum value={result.moneySaved} /></strong> {t('extraKept')}
              </div>
            )}
          </div>

          {/* CTA */}
          <Link
            href="/register"
            className="roi-cta"
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              background: 'linear-gradient(135deg,var(--roi-cta-start),var(--roi-cta-end))',
              color: '#fff', padding: '12px 20px', borderRadius: 10,
              fontWeight: 700, fontSize: 14, textDecoration: 'none',
              boxShadow: '0 4px 16px rgba(16,185,129,0.3)',
              transition: 'opacity 0.2s', marginTop: 2,
            }}
          >
            {t('cta')}
          </Link>
        </div>
      </div>

      {/* Earning breakdown footer */}
      <div style={{
        borderTop: '1px solid var(--roi-divider)',
        padding: '14px 28px',
        background: 'var(--roi-footer-bg)',
        display: 'flex', gap: 20, flexWrap: 'wrap',
      }}>
        {mode === 'seller' ? (
          <>
            <span style={{ fontSize: 11, color: 'var(--roi-faint)' }}>🏪 <strong style={{ color: 'var(--roi-muted-strong)' }}>+100₮</strong> {t('perListing')}</span>
            <span style={{ fontSize: 11, color: 'var(--roi-faint)' }}>⚡ <strong style={{ color: 'var(--roi-muted-strong)' }}>+150₮</strong> {t('onTimeDelivery')}</span>
            <span style={{ fontSize: 11, color: 'var(--roi-faint)' }}>⭐ <strong style={{ color: 'var(--roi-muted-strong)' }}>+50₮</strong> {t('perReview')}</span>
            <span style={{ fontSize: 11, color: 'var(--roi-faint)' }}>🗺️ <strong style={{ color: 'var(--roi-muted-strong)' }}>+10₮</strong> {t('liveTracking')}</span>
          </>
        ) : (
          <>
            <span style={{ fontSize: 11, color: 'var(--roi-faint)' }}>✅ <strong style={{ color: 'var(--roi-muted-strong)' }}>+25₮</strong> {t('perPurchase')}</span>
            <span style={{ fontSize: 11, color: 'var(--roi-faint)' }}>⭐ <strong style={{ color: 'var(--roi-muted-strong)' }}>+55₮</strong> {t('fiveStarReview')}</span>
            <span style={{ fontSize: 11, color: 'var(--roi-faint)' }}>🎁 <strong style={{ color: 'var(--roi-muted-strong)' }}>+200₮</strong> {t('signupBonus')}</span>
          </>
        )}
      </div>

      {/* Mobile responsive override */}
      <style>{`
        .ft-roi-calculator {
          --roi-bg-start: rgba(15,23,42,0.95);
          --roi-bg-end: rgba(30,41,59,0.8);
          --roi-border: rgba(16,185,129,0.2);
          --roi-divider: rgba(255,255,255,0.06);
          --roi-text: #f1f5f9;
          --roi-muted: #94a3b8;
          --roi-muted-strong: #64748b;
          --roi-faint: #475569;
          --roi-track: rgba(255,255,255,0.08);
          --roi-thumb-border: #0f172a;
          --roi-toggle-off: rgba(255,255,255,0.1);
          --roi-tabs-bg: rgba(255,255,255,0.02);
          --roi-footer-bg: rgba(255,255,255,0.015);
          --roi-subcard-bg: rgba(255,255,255,0.03);
          --roi-subcard-border: rgba(255,255,255,0.06);
          --roi-positive-border: rgba(16,185,129,0.15);
          --roi-trust-bg: rgba(16,185,129,0.06);
          --roi-success: #34d399;
          --roi-success-text: #6ee7b7;
          --roi-info-text: #93c5fd;
          --roi-warning: #f59e0b;
          --roi-warning-bright: #fbbf24;
          --roi-cta-start: #10b981;
          --roi-cta-end: #059669;
        }
        [data-theme="light"] .ft-roi-calculator {
          --roi-bg-start: #ffffff;
          --roi-bg-end: #f8fafc;
          --roi-border: #bfdbfe;
          --roi-divider: #e2e8f0;
          --roi-text: #0f172a;
          --roi-muted: #475569;
          --roi-muted-strong: #475569;
          --roi-faint: #475569;
          --roi-track: #e2e8f0;
          --roi-thumb-border: #ffffff;
          --roi-toggle-off: #cbd5e1;
          --roi-tabs-bg: #f8fafc;
          --roi-footer-bg: #f8fafc;
          --roi-subcard-bg: #ffffff;
          --roi-subcard-border: #e2e8f0;
          --roi-positive-border: rgba(4,120,87,0.25);
          --roi-trust-bg: #f0fdf4;
          --roi-success: #047857;
          --roi-success-text: #047857;
          --roi-info-text: #1d4ed8;
          --roi-warning: #b45309;
          --roi-warning-bright: #b45309;
          --roi-cta-start: #2563eb;
          --roi-cta-end: #0284c7;
        }
        [data-theme="light"] .ft-roi-calculator .roi-mode-tab.is-active {
          background: rgba(37,99,235,0.12) !important;
          color: #1d4ed8 !important;
          border-bottom-color: #2563eb !important;
        }
        [data-theme="light"] .ft-roi-calculator .roi-mode-tab:not(.is-active) {
          color: #475569 !important;
        }
        [data-theme="light"] .ft-roi-calculator .roi-tier-platinum .roi-tier-label { color: #0369a1 !important; }
        [data-theme="light"] .ft-roi-calculator .roi-tier-gold .roi-tier-label { color: #b45309 !important; }
        [data-theme="light"] .ft-roi-calculator .roi-tier-silver .roi-tier-label,
        [data-theme="light"] .ft-roi-calculator .roi-tier-member .roi-tier-label { color: #475569 !important; }
        [data-theme="light"] .ft-roi-calculator .roi-cta {
          box-shadow: 0 4px 16px rgba(37,99,235,0.22) !important;
        }
        @media (min-width: 561px) {
          .roi-left { padding: 24px 24px !important; }
          .roi-right { padding: 24px 24px !important; }
        }
        @media (max-width: 560px) {
          .roi-grid { grid-template-columns: 1fr !important; }
          .roi-left { border-right: none !important; border-bottom: 1px solid var(--roi-divider) !important; }
        }
      `}</style>
    </div>
  )
}
