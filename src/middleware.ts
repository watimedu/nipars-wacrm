import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { isPreviewWithoutSupabase } from '@/lib/supabase/preview'
import { browserLifetimeCookieOptions, isSessionCookie, sessionDeadline } from '@/lib/auth/session-policy'

export async function middleware(request: NextRequest) {
  if (isPreviewWithoutSupabase()) {
    const { pathname } = request.nextUrl
    if (pathname.startsWith('/api/') || pathname.startsWith('/auth/')) {
      return NextResponse.json({ error: 'Preview Supabase settings are missing' }, { status: 503 })
    }
    // Use the static login page, where the root layout renders the preview
    // notice. This also keeps dynamic routes from opening a database client.
    if (pathname === '/login') return NextResponse.next()
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    url.search = ''
    return NextResponse.rewrite(url)
  }

  if (request.nextUrl.pathname === '/auth/callback') return NextResponse.next()

  let supabaseResponse = NextResponse.next({ request })
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!

  const supabase = createServerClient(
    supabaseUrl,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, browserLifetimeCookieOptions(name, options, supabaseUrl))
          )
        },
      },
    }
  )

  const { data: { session } } = await supabase.auth.getSession()
  const deadline = session ? sessionDeadline(session.access_token) : null
  // getSession reads the cookie. Verify the same token with Supabase before
  // granting access, and never use its unsigned payload to grant access.
  const user = session && deadline && deadline > Date.now()
    ? (await supabase.auth.getUser(session.access_token)).data.user
    : null

  const expired = Boolean(session && (!deadline || deadline <= Date.now()))
  const authenticated = Boolean(user) && !expired
  if (expired) {
    // Remove the expired session from the forwarded request as well. API
    // routes using the SSR client must see the same signed-out state.
    const expiredCookies = request.cookies.getAll().filter(({ name }) => isSessionCookie(name, supabaseUrl))
    expiredCookies.forEach(({ name }) => request.cookies.delete(name))
    supabaseResponse = NextResponse.next({ request })
    expiredCookies.forEach(({ name }) => supabaseResponse.cookies.set(name, '', { path: '/', maxAge: 0 }))
  }

  // getSession() transparently refreshes an expired access token, which
  // ROTATES the refresh token and writes the new cookies onto
  // `supabaseResponse` via setAll() above. Any response we return in
  // place of `supabaseResponse` (every redirect / JSON branch below)
  // is a fresh object that does NOT carry those Set-Cookie headers, so
  // the rotated token never reaches the browser. The next request then
  // replays the old, now-consumed refresh token, the refresh fails, and
  // the session wedges — the user gets a broken reload after idling and
  // can only recover by manually clearing cookies (issue #288). Copy the
  // refreshed cookies onto whatever response we hand back to fix that.
  const withRefreshedCookies = <T extends NextResponse>(response: T): T => {
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      response.cookies.set(cookie)
    })
    return response
  }

  // Auth pages - redirect to dashboard if already logged in.
  // Exception: when an invite token is in the query string we
  // send the already-signed-in user to /join/<token> instead so
  // they can accept the invitation in one click. Without this,
  // a forwarded invite link to someone who's already signed in
  // would silently drop them on /dashboard.
  if (authenticated && request.nextUrl.searchParams.get('reauth') !== '1' && (
    request.nextUrl.pathname === '/login' ||
    request.nextUrl.pathname === '/signup' ||
    request.nextUrl.pathname === '/forgot-password'
  )) {
    const url = request.nextUrl.clone()
    const inviteToken = request.nextUrl.searchParams.get('invite')
    if (
      inviteToken &&
      (request.nextUrl.pathname === '/login' ||
        request.nextUrl.pathname === '/signup')
    ) {
      url.pathname = `/join/${encodeURIComponent(inviteToken)}`
      url.search = ''
    } else {
      url.pathname = '/dashboard'
      url.search = ''
    }
    return withRefreshedCookies(NextResponse.redirect(url))
  }

  // Protected pages - redirect to login if not authenticated
  // Every top-level route under src/app/(dashboard)/ belongs here —
  // middleware.test.ts reads that directory and fails on a missing one.
  const protectedPaths = ['/dashboard', '/inbox', '/contacts', '/pipelines', '/broadcasts', '/automations', '/flows', '/agents', '/notifications', '/settings', '/admin']
  if (!authenticated && protectedPaths.some(path => request.nextUrl.pathname.startsWith(path))) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    return withRefreshedCookies(NextResponse.redirect(url))
  }

  // API routes that need auth (not webhooks)
  if (!authenticated && request.nextUrl.pathname.startsWith('/api/whatsapp/') &&
      !request.nextUrl.pathname.includes('/webhook')) {
    return withRefreshedCookies(
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    )
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
