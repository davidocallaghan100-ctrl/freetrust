import type { ServicePackageOption } from '@/lib/service-packages'

function hasDescriptionBullets(description: string): boolean {
  return description.split(/\r?\n/).some(line => /^\s*(?:[-•]\s+|\*\s*|\d+[.)]\s+)\S/.test(line))
}

function PackageDescription({ description }: { description: string }) {
  const blocks = description.split(/\n\s*\n/).map(block => block.trim()).filter(Boolean)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
      {blocks.map((block, index) => {
        const paragraphs: string[] = []
        const items: string[] = []

        for (const line of block.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
          const bullet = line.match(/^(?:[-•]\s+|\*\s*|\d+[.)]\s+)(.+)$/)
          if (bullet) items.push(bullet[1].trim())
          else paragraphs.push(line)
        }

        return (
          <div key={index}>
            {paragraphs.length > 0 && (
              <p style={{ margin: 0, color: 'var(--ft-text-secondary)', fontSize: 12, lineHeight: 1.55, whiteSpace: 'pre-line' }}>
                {paragraphs.join('\n')}
              </p>
            )}
            {items.length > 0 && (
              <ul style={{ margin: paragraphs.length > 0 ? '7px 0 0' : 0, paddingLeft: 18, color: 'var(--ft-text-secondary)', fontSize: 12, lineHeight: 1.55 }}>
                {items.map((item, itemIndex) => <li key={`${index}-${itemIndex}`} style={{ paddingLeft: 2, marginBottom: 3 }}>{item}</li>)}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}

export default function ServicePackageDetails({ packageOption }: { packageOption: ServicePackageOption }) {
  const description = packageOption.description.trim()
  const useDescriptionFeatures = hasDescriptionBullets(description)
  const showFeatures = packageOption.features.length > 0 && !useDescriptionFeatures

  if (!description && !showFeatures && !packageOption.deliveryTime && !packageOption.revisions) {
    return <p style={{ margin: '10px 0 0', padding: '10px 12px', border: '1px solid var(--ft-border-strong)', borderRadius: 10, color: 'var(--ft-text-tertiary)', fontSize: 12 }}>The seller hasn’t added more details for this package yet.</p>
  }

  return (
    <div style={{ marginTop: 10, padding: '12px', border: '1px solid var(--ft-border-strong)', borderRadius: 10, background: 'rgba(2,6,23,0.18)' }}>
      {description ? <PackageDescription description={description} /> : null}
      {showFeatures && (
        <div style={{ marginTop: description ? 10 : 0 }}>
          <div style={{ color: 'var(--ft-text)', fontSize: 11, fontWeight: 800, marginBottom: 5 }}>Included in this package</div>
          <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--ft-text-secondary)', fontSize: 12, lineHeight: 1.55 }}>
            {packageOption.features.map((feature, index) => <li key={`${packageOption.key}-${index}`} style={{ paddingLeft: 2, marginBottom: 3 }}>{feature}</li>)}
          </ul>
        </div>
      )}
      {(packageOption.deliveryTime || packageOption.revisions) && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10, paddingTop: 9, borderTop: '1px solid var(--ft-border-strong)' }}>
          {packageOption.deliveryTime && (
            <span style={{ fontSize: 11, color: 'var(--ft-text-secondary)' }}><strong style={{ color: 'var(--ft-text)' }}>Delivery:</strong> {packageOption.deliveryTime}</span>
          )}
          {packageOption.revisions && (
            <span style={{ fontSize: 11, color: 'var(--ft-text-secondary)' }}><strong style={{ color: 'var(--ft-text)' }}>Revisions:</strong> {packageOption.revisions}</span>
          )}
        </div>
      )}
    </div>
  )
}
