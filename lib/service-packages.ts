export type ServicePackageKey = 'basic' | 'standard' | 'premium'

export interface ServicePackageOption {
  key: ServicePackageKey
  name: string
  price: number
  description: string
  features: string[]
  deliveryTime: string
  revisions: string
}

export interface ServicePackageSelection {
  options: ServicePackageOption[]
  selected: ServicePackageOption | null
  valid: boolean
}

const SERVICE_PACKAGE_ORDER: Array<{ key: ServicePackageKey; label: string }> = [
  { key: 'basic', label: 'Basic' },
  { key: 'standard', label: 'Standard' },
  { key: 'premium', label: 'Premium' },
]

function normalizePackageText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return String(value).trim().slice(0, maxLength)
}

/** Safely extracts the published, purchasable package tiers from listings.packages. */
export function normalizeServicePackages(value: unknown): ServicePackageOption[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []

  const packages = value as Record<string, unknown>
  return SERVICE_PACKAGE_ORDER.flatMap(({ key, label }) => {
    const rawPackage = packages[key]
    if (!rawPackage || typeof rawPackage !== 'object' || Array.isArray(rawPackage)) return []

    const packageData = rawPackage as Record<string, unknown>
    const rawPrice = packageData.price
    if (typeof rawPrice !== 'number' && typeof rawPrice !== 'string') return []

    const price = Number(rawPrice)
    if (!Number.isFinite(price) || price <= 0) return []

    const name = typeof packageData.name === 'string' && packageData.name.trim()
      ? packageData.name.trim().slice(0, 32)
      : label
    const description = normalizePackageText(packageData.description, 4_000)
    const features = Array.isArray(packageData.features)
      ? packageData.features.flatMap(feature => {
          if (typeof feature !== 'string') return []
          const normalized = feature.trim().slice(0, 240)
          return normalized ? [normalized] : []
        }).slice(0, 20)
      : []
    const deliveryTime = normalizePackageText(packageData.deliveryTime, 80)
    const revisions = normalizePackageText(packageData.revisions, 80)

    return [{ key, name, price, description, features, deliveryTime, revisions }]
  })
}

/** Resolves a requested tier, defaulting to Basic (or the first valid tier). */
export function resolveServicePackageSelection(value: unknown, requestedKey?: unknown): ServicePackageSelection {
  const options = normalizeServicePackages(value)
  const key = typeof requestedKey === 'string' && requestedKey.trim()
    ? requestedKey.trim().toLowerCase()
    : null

  if (options.length === 0) {
    return { options, selected: null, valid: !key || key === 'basic' }
  }

  const selected = key
    ? options.find(option => option.key === key) ?? null
    : options.find(option => option.key === 'basic') ?? options[0]

  return { options, selected, valid: selected !== null }
}
