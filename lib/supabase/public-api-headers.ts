/**
 * Build headers for public Supabase REST reads across the legacy-key migration.
 * New publishable keys belong in `apikey` only; legacy anon JWTs also need
 * the Authorization header until the environment key is migrated.
 */
export function publicSupabaseApiHeaders(apiKey: string): Record<string, string> {
  if (!apiKey) throw new Error('NEXT_PUBLIC_SUPABASE_ANON_KEY is not configured')

  if (apiKey.startsWith('sb_publishable_')) {
    return { apikey: apiKey }
  }

  if (apiKey.startsWith('eyJ')) {
    return { apikey: apiKey, Authorization: `Bearer ${apiKey}` }
  }

  throw new Error('Expected a Supabase publishable key or legacy anon JWT')
}
