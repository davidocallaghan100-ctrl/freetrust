type BlockLookupRow = { blocked_id?: unknown }
type BlockLookupFailure = { message: string }

export class FeedBlockLookupError extends Error {
  constructor() {
    super('Feed block relationships are temporarily unavailable')
    this.name = 'FeedBlockLookupError'
  }
}

/**
 * Convert a successful block-list query to IDs, or fail closed if the query
 * failed. Returning an empty set on errors could expose posts from blocked
 * accounts.
 */
export function blockedUserIdsFromLookup(
  data: BlockLookupRow[] | null,
  error: BlockLookupFailure | null,
): string[] {
  if (error) throw new FeedBlockLookupError()
  return (data ?? [])
    .map(row => row.blocked_id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
}
