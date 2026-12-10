import { createBrowserClient, parseCookieHeader, serializeCookieHeader } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'
import { AUTH_TAB_START_COOKIE, browserLifetimeCookieOptions, isSessionCookie } from '@/lib/auth/session-policy'

// Singleton instance — one client shared across the whole browser session.
// Creating multiple clients causes auth-lock contention ("Lock was released
// because another request stole it") and intermittent fetch failures.
let browserClient: SupabaseClient | undefined
const TAB_SESSION_KEY = 'crm-auth-tab'
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!

function setTabSession(active: boolean) {
  try {
    if (active) window.sessionStorage.setItem(TAB_SESSION_KEY, '1')
    else window.sessionStorage.removeItem(TAB_SESSION_KEY)
  } catch {
    // Session cookies still apply in browsers that block tab storage.
  }
}

function clearCookie(name: string) {
  document.cookie = serializeCookieHeader(name, '', { path: '/', maxAge: 0 })
}

export function endBrowserTabSession() {
  setTabSession(false)
}

export function browserTabHasSession() {
  try {
    return window.sessionStorage.getItem(TAB_SESSION_KEY) === '1'
  } catch {
    return true
  }
}

export function createClient() {
  if (browserClient) return browserClient

  browserClient = createBrowserClient(
    supabaseUrl,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          if (typeof document === 'undefined') return []
          const cookies = parseCookieHeader(document.cookie)
          const handoff = cookies.find(({ name }) => name === AUTH_TAB_START_COOKIE)
          const url = handoff ? new URL(window.location.href) : null
          if (handoff?.value && url?.searchParams.get(AUTH_TAB_START_COOKIE) === handoff.value) {
            setTabSession(true)
            clearCookie(AUTH_TAB_START_COOKIE)
            url.searchParams.delete(AUTH_TAB_START_COOKIE)
            window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
            return cookies
          }
          return browserTabHasSession() ? cookies : cookies.filter(({ name }) => !isSessionCookie(name, supabaseUrl))
        },
        setAll(writes) {
          const authWrites = writes.filter(({ name }) => isSessionCookie(name, supabaseUrl))
          if (authWrites.some(({ value }) => value)) {
            const names = new Set(authWrites.map(({ name }) => name))
            for (const { name } of parseCookieHeader(document.cookie)) {
              if (isSessionCookie(name, supabaseUrl) && !names.has(name)) clearCookie(name)
            }
            setTabSession(true)
          } else if (authWrites.length) {
            setTabSession(false)
          }
          for (const { name, value, options } of writes) {
            document.cookie = serializeCookieHeader(name, value, browserLifetimeCookieOptions(name, options, supabaseUrl))
          }
        },
      },
    }
  )

  return browserClient
}
