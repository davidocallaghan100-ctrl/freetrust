export type ServicePackageKey = 'basic' | 'standard' | 'premium'

export interface ServicePackageOption {
  key: ServicePackageKey
  name: string
  price: number
}

const SERVICE_PACKAGE_ORDER: Array<{ key: ServicePackageKey; label: string }> = [
  { key: 'basic', label: 'Basic' },
  { key: 'standard', label: 'Standard' },
  { key: 'premium', label: 'Premium' },
]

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

    return [{ key, name, price }]
  })
}
