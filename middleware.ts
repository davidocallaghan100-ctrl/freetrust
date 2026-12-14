import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { checkApiRateLimit, checkLoginRateLimit, checkSignupRateLimit } from '@/lib/security/rate-limit'
import { isFreeTrustAdminEmail } from '@/lib/admin/emails'
import { defaultLocale, isAppLocale, locales } from './i18n/routing'
import { hasKnownAuthenticatorAssurance, requiresAuthenticatorChallenge } from '@/lib/auth/security'

function preferredLocale(request: NextRequest): string {
  const cookieLocale = request.cookies.get('NEXT_LOCALE')?.value
  if (isAppLocale(cookieLocale)) return cookieLocale
  const accepted = request.headers.get('accept-language') ?? ''
  const candidates = accepted.split(',').map(part => part.trim().split(';')[0]?.split('-')[0]).filter(Boolean)
  return candidates.find(candidate => (locales as readonly string[]).includes(candidate)) ?? defaultLocale
}

function applyLocaleCookie(request: NextRequest, response: NextResponse): NextResponse {
  if (!request.cookies.get('NEXT_LOCALE')) {
    response.cookies.set('NEXT_LOCALE', preferredLocale(request), {
      path: '/',
      sameSite: 'lax',
      maxAge: 60 * 60 * 24 * 365,
    })
  }
  return response
}

function getClientIp(req: NextRequest): string {
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    req.headers.get('cf-connecting-ip') ||
    'unknown'
  )
}

/** Attach security headers to every response */
function applySecurityHeaders(response: NextResponse): NextResponse {
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('X-Frame-Options', 'SAMEORIGIN')
  response.headers.set('X-XSS-Protection', '1; mode=block')
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
  // geolocation=(self) — allow same-origin access so the marketplace
  // "Near Me" filter and the events map can detect the user's coordinates
  // via navigator.geolocation. Camera + microphone stay blocked.
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)')
  response.headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload')
  // Content Security Policy
  //
  // Domains required:
  //   * script-src  blob:                           — Mapbox GL JS web worker inline scripts
  //   * script-src  https://unpkg.com               — Leaflet legacy (events map)
  //   * style-src   https://api.mapbox.com          — Mapbox GL CSS
  //   * connect-src blob:                           — Mapbox tile worker blob: URLs
  //   * connect-src https://api.mapbox.com          — Mapbox tile + style API
  //   * connect-src https://events.mapbox.com       — Mapbox telemetry
  //   * connect-src https://*.mapbox.com            — Mapbox CDN (tiles, sprites, glyphs)
  //   * connect-src https://*.tiles.mapbox.com      — Mapbox tile CDN edge nodes
  //   * connect-src https://nominatim.openstreetmap.org — location search
  //   * connect-src https://api.frankfurter.app     — live FX rates
  //   * connect-src https://ipapi.co                — free IP geoloc
  //   * worker-src  blob:                           — Mapbox GL and other web workers
  //   * child-src   blob:                           — fallback for older browsers
  //   * font-src    https://api.mapbox.com          — Mapbox glyph fonts
  response.headers.set(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      // blob: required for Mapbox GL JS worker scripts injected as blob: URLs
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://js.stripe.com https://www.googletagmanager.com https://api.mapbox.com https://unpkg.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://api.mapbox.com https://unpkg.com",
      "font-src 'self' https://fonts.gstatic.com https://api.mapbox.com https://tiles.openfreemap.org data:",
      "img-src 'self' data: blob: https: http:",
      "media-src 'self' https:",
      // blob: required for Mapbox GL tile worker blob URLs in connect-src
      "connect-src 'self' blob: https://*.supabase.co wss://*.supabase.co https://api.stripe.com https://www.google-analytics.com https://api.mapbox.com https://events.mapbox.com https://*.mapbox.com https://*.tiles.mapbox.com https://nominatim.openstreetmap.org https://api.frankfurter.app https://ipapi.co https://tile.openstreetmap.org https://*.cartocdn.com https://basemaps.cartocdn.com https://*.maplibre.org https://tiles.openfreemap.org https://*.openfreemap.org",
      "frame-src https://js.stripe.com https://hooks.stripe.com",
      // Both worker-src and child-src needed for Mapbox GL web workers across browsers
      "worker-src 'self' blob:",
      "child-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "upgrade-insecure-requests",
    ].join('; ')
  )
  return response
}

function copyResponseCookies(source: NextResponse, destination: NextResponse): NextResponse {
  for (const cookie of source.cookies.getAll()) {
    destination.cookies.set(cookie)
  }
  return destination
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl
  const ip = getClientIp(request)

  // ── 1. API rate limiting ────────────────────────────────────────────────
  if (pathname.startsWith('/api/')) {
    // Special: login endpoint uses stricter login rate limit
    if (pathname === '/api/auth/login' && request.method === 'POST') {
      let email = ''
      try {
        const body = await request.clone().json() as { email?: string }
        email = body.email ?? ''
      } catch { /* ignore parse errors */ }
      const loginResult = checkLoginRateLimit(ip, email)
      if (!loginResult.allowed) {
        const waitSecs = loginResult.lockedUntil
          ? Math.ceil((loginResult.lockedUntil - Date.now()) / 1000)
          : 900
        const res = NextResponse.json(
          { error: `Too many login attempts. Please wait ${Math.ceil(waitSecs / 60)} minutes before trying again.` },
          { status: 429 }
        )
        res.headers.set('Retry-After', String(waitSecs))
        return applySecurityHeaders(res)
      }
    }

    // Signup endpoint: 5 per hour per IP (anti-bot)
    if (pathname === '/api/auth/signup-bonus' && request.method === 'POST') {
      const signupResult = checkSignupRateLimit(ip)
      if (!signupResult.allowed) {
        const waitSecs = signupResult.lockedUntil
          ? Math.ceil((signupResult.lockedUntil - Date.now()) / 1000)
          : 3600
        const res = NextResponse.json(
          { error: 'Too many signup attempts. Please try again later.' },
          { status: 429 }
        )
        res.headers.set('Retry-After', String(waitSecs))
        return applySecurityHeaders(res)
      }
    }

    // General API rate limit: 100 req/min per IP
    const apiResult = checkApiRateLimit(ip)
    if (!apiResult.allowed) {
      const res = NextResponse.json(
        { error: 'Too many requests. Please slow down.' },
        {
          status: 429,
          headers: {
            'Retry-After': String(Math.ceil((apiResult.resetAt - Date.now()) / 1000)),
            'X-RateLimit-Limit': '100',
            'X-RateLimit-Remaining': '0',
          },
        }
      )
      return applySecurityHeaders(res)
    }
  }

  // ── 2. Supabase auth session refresh ────────────────────────────────────
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

  if (!supabaseUrl || !supabaseAnonKey || supabaseUrl === 'https://placeholder.supabase.co') {
    const res = NextResponse.next({ request })
    if (!pathname.startsWith('/api/')) applyLocaleCookie(request, res)
    return applySecurityHeaders(res)
  }

  let supabaseResponse = NextResponse.next({ request })
  if (!pathname.startsWith('/api/')) applyLocaleCookie(request, supabaseResponse)

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll()
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
        supabaseResponse = NextResponse.next({ request })
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options)
        )
      },
    },
  })

  let user = null
  try {
    const { data } = await supabase.auth.getUser()
    user = data.user
  } catch {
    // Auth check failed — allow through, page-level will handle
  }

  // Opt-in TOTP members must complete AAL2 before loading app pages or calling
  // app APIs. Accounts without a verified factor keep their existing flow.
  const isMfaChallengePage = pathname === '/auth/mfa'
  const isLoginOrLogoutApi = pathname === '/api/auth/login' || pathname === '/api/auth/logout'
  if (user && !isMfaChallengePage && !isLoginOrLogoutApi) {
    try {
      const { data: assurance, error: assuranceError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
      if (assuranceError || !assurance || !hasKnownAuthenticatorAssurance(assurance.currentLevel, assurance.nextLevel)) {
        if (pathname.startsWith('/api/')) {
          const blockedResponse = NextResponse.json(
            { error: 'Could not confirm your sign-in security level. Please retry shortly.', code: 'mfa_status_unavailable' },
            { status: 503 },
          )
          return applySecurityHeaders(copyResponseCookies(supabaseResponse, blockedResponse))
        }

        const intendedPath = `${pathname}${request.nextUrl.search}`
        const mfaUrl = request.nextUrl.clone()
        mfaUrl.pathname = '/auth/mfa'
        mfaUrl.search = ''
        mfaUrl.searchParams.set('redirect', intendedPath)
        mfaUrl.searchParams.set('check', 'retry')
        return applySecurityHeaders(copyResponseCookies(supabaseResponse, NextResponse.redirect(mfaUrl)))
      }

      if (requiresAuthenticatorChallenge(assurance.currentLevel, assurance.nextLevel)) {
        if (pathname.startsWith('/api/')) {
          const blockedResponse = NextResponse.json(
            { error: 'Complete authenticator verification before continuing.', code: 'mfa_required', mfaRequired: true },
            { status: 403 },
          )
          return applySecurityHeaders(copyResponseCookies(supabaseResponse, blockedResponse))
        }

        const intendedPath = `${pathname}${request.nextUrl.search}`
        const mfaUrl = request.nextUrl.clone()
        mfaUrl.pathname = '/auth/mfa'
        mfaUrl.search = ''
        mfaUrl.searchParams.set('redirect', intendedPath)
        return applySecurityHeaders(copyResponseCookies(supabaseResponse, NextResponse.redirect(mfaUrl)))
      }
    } catch (error) {
      // Fail closed: an unreadable assurance level must not silently bypass MFA.
      console.error('[middleware] AAL check failed:', error)
      if (pathname.startsWith('/api/')) {
        const blockedResponse = NextResponse.json(
          { error: 'Could not confirm your sign-in security level. Please retry shortly.', code: 'mfa_status_unavailable' },
          { status: 503 },
        )
        return applySecurityHeaders(copyResponseCookies(supabaseResponse, blockedResponse))
      }

      const mfaUrl = request.nextUrl.clone()
      mfaUrl.pathname = '/auth/mfa'
      mfaUrl.search = ''
      mfaUrl.searchParams.set('redirect', `${pathname}${request.nextUrl.search}`)
      mfaUrl.searchParams.set('check', 'retry')
      return applySecurityHeaders(copyResponseCookies(supabaseResponse, NextResponse.redirect(mfaUrl)))
    }
  }

  // ── 3. High-security admin lock ──────────────────────────────────────────
  // `/admin` and every nested admin route are single-user internal tooling.
  // Non-matching users are silently sent home with no error or role leak.
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    if (!user || !isFreeTrustAdminEmail(user.email)) {
      const url = request.nextUrl.clone()
      url.pathname = '/'
      url.search = ''
      const redirectRes = NextResponse.redirect(url)
      return applySecurityHeaders(redirectRes)
    }
  }

  if (pathname.startsWith('/api/admin/')) {
    if (!user || !isFreeTrustAdminEmail(user.email)) {
      return applySecurityHeaders(NextResponse.json({ error: 'Forbidden' }, { status: 403 }))
    }
  }

  // ── 4. Protected route redirect ─────────────────────────────────────────
  const protectedPaths = [
    // Account & commerce
    '/dashboard',
    '/member-admin',
    '/wallet',
    '/admin',
    // '/profile' intentionally excluded — public profiles (/profile?id=...) must
    // be viewable without auth. The own-profile view (/profile with no id param)
    // handles the unauthenticated state inline with a "Sign In" prompt.
    '/profile/manage', // sub-page that requires auth (listing management)
    '/settings',
    '/analytics',
    '/messages',
    '/notifications',
    '/orders',
    '/developer-hub',
    '/onboarding',
    // Connections & community
    '/connections',
    '/collab',
    // Create / submit actions — all require auth
    '/checkout',            // service/product checkout
    '/create',              // general post/listing creation
    '/feed/new',            // new feed post
    '/articles/new',        // new article
    '/articles/drafts',
    '/organisations/new',   // create organisation
    '/events/create',       // create event
    '/grassroots/new',      // create grassroots listing
    '/community/new',       // create community
    '/seller',              // all seller pages (gigs, listings, etc.)
    '/jobs/new',
    '/create-business',
    '/calendar',
    '/map',
  ]
  const isProtected = protectedPaths.some(p => pathname.startsWith(p))

  if (isProtected && !user) {
    const url = request.nextUrl.clone()
    const redirectTarget = pathname.startsWith('/checkout')
      ? `${pathname}${url.search}`
      : pathname
    url.pathname = '/login'
    if (pathname.startsWith('/checkout')) url.search = ''
    url.searchParams.set('redirect', redirectTarget)
    const redirectRes = NextResponse.redirect(url)
    return applySecurityHeaders(redirectRes)
  }

  return applySecurityHeaders(supabaseResponse)
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'],
}
