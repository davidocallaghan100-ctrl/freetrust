const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type LegacyCartLine = { listingId: string; quantity: number }

/** Trust only listing IDs and bounded quantities from the old localStorage cart. */
export function normalizeLegacyCartItems(value: unknown): LegacyCartLine[] | null {
  if (!Array.isArray(value) || value.length > 100) return null

  const quantities = new Map<string, number>()
  for (const item of value) {
    if (!item || typeof item !== 'object') return null
    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.toLowerCase() : ''
    const quantity = Number(record.qty ?? record.quantity)
    if (!UUID_PATTERN.test(id) || !Number.isSafeInteger(quantity) || quantity < 1) return null
    quantities.set(id, Math.min(99, (quantities.get(id) ?? 0) + quantity))
  }

  return Array.from(quantities, ([listingId, quantity]) => ({ listingId, quantity }))
    .sort((a, b) => a.listingId.localeCompare(b.listingId))
}

export function serializeLegacyCartItems(items: LegacyCartLine[]): string {
  return JSON.stringify(items.map(item => `${item.listingId}:${item.quantity}`))
}

/** A legacy cart is safe to clear only after every saved listing is imported. */
export function isLegacyCartImportComplete(importedCount: unknown, itemCount: number, unavailableCount: unknown): boolean {
  return Number.isSafeInteger(importedCount)
    && Number.isSafeInteger(unavailableCount)
    && Number.isSafeInteger(itemCount)
    && itemCount > 0
    && importedCount === itemCount
    && unavailableCount === 0
}
