'use client'

import { BUILD_SECTIONS, ON_DEMAND_SECTION_COST, type SectionKey } from '@/lib/build/spec'
import BuildLoadingDots from './LoadingDots'

export interface SectionRecord {
  section_key: string
  content: string
  cost_spent?: number
  generated_at?: string
}

interface BuildSectionsProps {
  sections: SectionRecord[]
  activeKey: SectionKey
  onSelect: (key: SectionKey) => void
  onGenerate: (key: SectionKey) => void
  generatingKey: SectionKey | null
  disabled: boolean
}

export default function BuildSections({ sections, activeKey, onSelect, onGenerate, generatingKey, disabled }: BuildSectionsProps) {
  const byKey = new Map(sections.map(s => [s.section_key, s]))
  const active = BUILD_SECTIONS.find(s => s.key === activeKey)
  const activeRecord = byKey.get(activeKey)

  return (
    <div style={{ borderTop: '1px solid var(--build-border)', background: 'var(--build-bg)' }}>
      <div style={{ display: 'flex', gap: 6, overflowX: 'auto', padding: '10px 14px', borderBottom: '1px solid var(--build-border)' }}>
        {BUILD_SECTIONS.map(s => {
          const hasContent = !!byKey.get(s.key)?.content
          const isActive = s.key === activeKey
          return (
            <button
              key={s.key}
              onClick={() => onSelect(s.key)}
              style={{
                flexShrink: 0, fontSize: 11, padding: '6px 11px', borderRadius: 999, whiteSpace: 'nowrap',
                border: `1px solid ${isActive ? 'var(--build-accent)' : 'var(--build-border)'}`,
                color: isActive ? 'var(--build-accent)' : (hasContent ? 'var(--build-text)' : 'var(--build-muted)'),
                background: isActive ? 'var(--build-accent-soft)' : 'var(--build-surface)',
                cursor: 'pointer',
              }}
            >
              {s.icon} {s.label}{!s.core && !hasContent ? ` · ${ON_DEMAND_SECTION_COST} TC` : ''}
            </button>
          )
        })}
      </div>

      <div style={{ padding: '14px 16px', minHeight: 90, maxHeight: 260, overflowY: 'auto' }}>
        {!active ? null : activeRecord?.content ? (
          <div>
            <div style={{ fontSize: 12, color: 'var(--build-accent)', fontWeight: 600, marginBottom: 6 }}>{active.icon} {active.label}</div>
            <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--build-text)', whiteSpace: 'pre-wrap' }}>{activeRecord.content}</div>
            {!active.core && (
              <button
                onClick={() => onGenerate(active.key)}
                disabled={disabled || generatingKey === active.key}
                style={{
                  marginTop: 10, fontSize: 11, fontWeight: 600, borderRadius: 8, padding: '6px 11px',
                  border: '1px solid var(--build-border)', background: 'var(--build-surface)', color: 'var(--build-muted)',
                  cursor: disabled ? 'default' : 'pointer',
                  display: 'inline-flex', alignItems: 'center', gap: 7,
                }}
              >
                {generatingKey === active.key ? (<><BuildLoadingDots color="var(--build-muted)" size={4} /> Regenerating…</>) : `↻ Regenerate — ${ON_DEMAND_SECTION_COST} TC`}
              </button>
            )}
          </div>
        ) : active.core ? (
          <div style={{ fontSize: 12.5, color: 'var(--build-muted)' }}>
            This section fills in automatically the first time you generate a design above.
          </div>
        ) : (
          <div>
            <div style={{ fontSize: 12.5, color: 'var(--build-muted)', marginBottom: 10 }}>{active.description}</div>
            <button
              onClick={() => onGenerate(active.key)}
              disabled={disabled || generatingKey === active.key}
              style={{
                fontSize: 12, fontWeight: 600, borderRadius: 10, padding: '9px 14px',
                border: '1px solid var(--build-credit-border)', background: 'var(--build-credit-soft)', color: 'var(--build-credit)',
                cursor: disabled ? 'default' : 'pointer',
                display: 'inline-flex', alignItems: 'center', gap: 8,
              }}
            >
              {generatingKey === active.key ? (<><BuildLoadingDots color="var(--build-credit)" size={4} /> Generating…</>) : `✨ Generate — ${ON_DEMAND_SECTION_COST} TC`}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
