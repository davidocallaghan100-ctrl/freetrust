import { NextResponse } from 'next/server'

export type ParsedJsonObject =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: 400 | 413; error: string }

/** Read small API payloads only; reject arrays, primitives, and oversized bodies. */
export async function readJsonObject(request: Request, maxBytes = 16 * 1024): Promise<ParsedJsonObject> {
  const declaredLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { ok: false, status: 413, error: 'Request body is too large' }
  }

  let text: string
  try {
    text = await request.text()
  } catch {
    return { ok: false, status: 400, error: 'Request body is invalid' }
  }
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return { ok: false, status: 413, error: 'Request body is too large' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, error: 'Request body must be valid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' }
  }
  return { ok: true, value: parsed as Record<string, unknown> }
}

export function privateJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie' },
  })
}
