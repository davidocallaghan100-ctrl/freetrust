import { isIP } from 'node:net'
import { stripFreetrustReferralParams } from '../skimlinks.ts'
import type { SearchHit } from './searchCore'

type ExternalCatalogType = 'product' | 'service'
type ExternalCatalogRow = Record<string, unknown>

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null

  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
    if (
      !hostname
      || isIP(hostname) !== 0
      || hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || hostname.endsWith('.local')
      || hostname.endsWith('.internal')
    ) return null
    return url.toString()
  } catch {
    return null
  }
}

function safeImageUrl(value: unknown): string | null {
  return safeExternalUrl(value)
}

export function createExternalCatalogHit(
  type: ExternalCatalogType,
  row: ExternalCatalogRow,
  snippet?: string,
): SearchHit | null {
  const id = firstText(row.id)
  const title = firstText(row.title)
  if (!id || !title) return null

  const fallbackUrl = type === 'product' ? row.retailer_url : row.provider_url
  const source = firstText(row.source)?.toLowerCase()
  const isAffiliate = row.is_awin === true || source === 'awin'
  const affiliateDestination = type === 'service' && isAffiliate
    ? safeExternalUrl(row.awin_deeplink)
    : null
  const safeUrl = affiliateDestination ?? safeExternalUrl(fallbackUrl)
  if (!safeUrl) return null
  const url = stripFreetrustReferralParams(safeUrl)

  const provider = type === 'product'
    ? firstText(row.retailer_name)
    : firstText(row.provider_name)
  const category = type === 'service'
    ? firstText(row.freetrust_category_id, row.category)
    : firstText(row.category, row.subcategory)
  const location = type === 'service'
    ? firstText(row.location_label, row.location, row.city, row.country)
    : null
  const subtitle = [provider, category, location].filter(Boolean).join(' · ')

  return {
    id: `external:${type}:${id}`,
    type,
    title,
    subtitle: subtitle || undefined,
    snippet,
    url,
    createdAt: firstText(row.created_at),
    thumbnailUrl: safeImageUrl(row.thumbnail),
    category,
    external: true,
    sourceLabel: affiliateDestination
      ? 'Affiliate provider'
      : type === 'product' ? 'External retailer' : 'External provider',
  }
}
