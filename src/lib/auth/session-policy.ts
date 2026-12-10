import type { CookieOptions } from '@supabase/ssr';

export const CRM_SESSION_MAX_AGE_MS = 60 * 60 * 1000;
export const AUTH_TAB_START_COOKIE = 'crm-auth-tab-start';
export const REAUTH_LOGIN_PATH = '/login?reauth=1';

/** AMR belongs to the original Supabase session. JWT iat changes on refresh. */
export function sessionDeadline(accessToken: string): number | null {
  try {
    const [, payload] = accessToken.split('.');
    const { amr } = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { amr?: unknown };
    if (!Array.isArray(amr)) return null;
    const timestamps = amr.flatMap((entry) => {
      const timestamp: unknown = entry?.timestamp;
      return typeof timestamp === 'number' && Number.isSafeInteger(timestamp) && timestamp > 0 ? [timestamp] : [];
    });
    return timestamps.length ? Math.min(...timestamps) * 1000 + CRM_SESSION_MAX_AGE_MS : null;
  } catch {
    return null;
  }
}

export function isSessionCookie(name: string, supabaseUrl: string): boolean {
  const base = `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`;
  return name === base || (name.startsWith(`${base}.`) && /^\d+$/.test(name.slice(base.length + 1)));
}

export function browserLifetimeCookieOptions(name: string, options: CookieOptions, supabaseUrl: string): CookieOptions {
  if (!isSessionCookie(name, supabaseUrl) || options.maxAge === 0) return options;
  return { ...options, expires: undefined, maxAge: undefined };
}
