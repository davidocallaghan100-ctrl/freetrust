export function getAnthropicApiKey(): string | null {
  return process.env.ANTHROPIC_API_KEY_AGENT?.trim() || process.env.ANTHROPIC_API_KEY?.trim() || null
}
