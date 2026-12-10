import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CookieMethodsBrowser } from '@supabase/ssr';

const mock = vi.hoisted(() => ({ install: vi.fn() }));
vi.mock('@supabase/ssr', async (importOriginal) => ({
  ...await importOriginal<typeof import('@supabase/ssr')>(),
  createBrowserClient: (_url: string, _key: string, options: { cookies: CookieMethodsBrowser }) => {
    mock.install(options.cookies);
    return {};
  },
}));

const AUTH = 'sb-test-auth-token';
const cookies = new Map<string, string>();
const tab = new Map<string, string>();
const writes: string[] = [];
const location = { href: 'https://crm.test/dashboard' };
let adapter: Required<Pick<CookieMethodsBrowser, 'getAll' | 'setAll'>>;

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://test.supabase.co');
  cookies.clear();
  tab.clear();
  writes.length = 0;
  location.href = 'https://crm.test/dashboard';
  vi.stubGlobal('window', { location, history: { replaceState: vi.fn() }, sessionStorage: {
    getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, value: string) => tab.set(key, value),
    removeItem: (key: string) => tab.delete(key),
  } });
  vi.stubGlobal('document', {
    get cookie() { return [...cookies].map(([key, value]) => `${key}=${value}`).join('; '); },
    set cookie(value: string) {
      writes.push(value);
      const [pair] = value.split(';');
      const [key, content] = pair.split('=');
      if (value.includes('Max-Age=0')) cookies.delete(key);
      else cookies.set(key, content);
    },
  });
  (await import('./client')).createClient();
  adapter = mock.install.mock.lastCall![0];
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('CRM browser session cookies', () => {
  it('keeps cookies for a reload of the signed-in tab and hides them in a new tab', async () => {
    cookies.set(`${AUTH}.1`, 'stale-chunk');
    const options = { path: '/', maxAge: 3600 };
    await adapter.setAll([{ name: AUTH, value: 'new', options }], {});
    expect(writes[0]).toContain('Max-Age=0');
    expect(writes[1]).not.toContain('Max-Age');
    expect(await adapter.getAll()).toEqual([{ name: AUTH, value: 'new' }]);

    tab.clear(); // A fresh tab can still see shared cookies from another tab.
    cookies.set(`${AUTH}-code-verifier`, 'keep');
    expect(await adapter.getAll()).toEqual([{ name: `${AUTH}-code-verifier`, value: 'keep' }]);
  });

  it('adopts an email callback session and consumes its temporary tab marker', async () => {
    cookies.set(AUTH, 'from-callback');
    cookies.set('crm-auth-tab-start', 'handoff');
    expect(await adapter.getAll()).not.toContainEqual({ name: AUTH, value: 'from-callback' });
    location.href += '?crm-auth-tab-start=handoff';
    await adapter.getAll();
    expect(cookies.has('crm-auth-tab-start')).toBe(false);
    expect(await adapter.getAll()).toEqual([{ name: AUTH, value: 'from-callback' }]);
  });
});
