import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";

// --- Scenario knobs the mock reads -----------------------------------------
// `mockUser`         — what getUser() resolves to (a refreshed session ⇒ user,
//                      or null for the logged-out path).
// `refreshedCookies` — cookies Supabase writes via setAll() during getUser(),
//                      i.e. the freshly *rotated* auth token. The whole point
//                      of the test is that these must survive onto whatever
//                      response the middleware returns — including redirects.
let mockUser: { id: string } | null = null;
let authenticationAge = 0;
let refreshedCookies: Array<{
  name: string;
  value: string;
  options: Record<string, unknown>;
}> = [];

vi.mock("@supabase/ssr", () => ({
  createServerClient: (
    _url: string,
    _key: string,
    opts: {
      cookies: { setAll: (c: typeof refreshedCookies) => void };
    },
  ) => ({
    auth: {
      // Auth.js may refresh the access token when loading the session.
      getSession: async () => {
        if (refreshedCookies.length) opts.cookies.setAll(refreshedCookies);
        const timestamp = Math.floor(Date.now() / 1000) - authenticationAge;
        const claims = Buffer.from(JSON.stringify({ amr: [{ method: 'password', timestamp }] })).toString('base64url');
        return { data: { session: mockUser ? { access_token: `header.${claims}.signature` } : null } };
      },
      getUser: async () => ({ data: { user: mockUser } }),
    },
  }),
}));

// Imported after the mock is registered.
const { middleware } = await import("./middleware");

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
  mockUser = null;
  authenticationAge = 0;
  refreshedCookies = [];
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("middleware — Preview without Supabase settings", () => {
  it("routes the dashboard to the static setup notice", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", undefined);
    const res = await middleware(new NextRequest("https://app.test/dashboard?invite=abc"));
    expect(res.headers.get("x-middleware-rewrite")).toBe("https://app.test/login");
  });

  it("returns 503 on API routes when a public key is missing", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", undefined);
    const res = await middleware(new NextRequest("https://app.test/api/whatsapp/send"));
    expect(res.status).toBe(503);
  });

  it("retains normal auth routes when Preview has its own credentials", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    const res = await middleware(new NextRequest("https://app.test/dashboard"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://app.test/login");
  });
});

const ROTATED = {
  name: "sb-test-auth-token",
  value: "rotated-refresh-token",
  options: { path: "/", httpOnly: true, maxAge: 3600 },
};

describe("middleware — refreshed auth cookies survive redirects", () => {
  it("carries the rotated token when redirecting a signed-in user off /login", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/login"),
    );

    // Redirect to /dashboard…
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/dashboard");
    // …and the rotated cookie MUST ride along, otherwise the browser keeps
    // replaying the now-consumed refresh token and the session wedges until
    // the user manually clears cookies.
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("carries the rotated token when redirecting an unauth user to /login", async () => {
    mockUser = null;
    // Even on the logged-out path getUser() may emit cookie writes (e.g.
    // clearing a dead session); those must not be dropped on the redirect.
    refreshedCookies = [{ ...ROTATED, value: "cleared" }];

    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(res.cookies.get(ROTATED.name)?.value).toBe("cleared");
  });

  it("redirects a signed-in user with an invite token to /join/<token>", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/login?invite=abc123"),
    );

    expect(res.headers.get("location")).toContain("/join/abc123");
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("passes through (no redirect) for a signed-in user on a protected page", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    // No redirect — the normal NextResponse.next() already carries cookies.
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
    expect(res.cookies.get(ROTATED.name)?.maxAge).toBeUndefined();
  });

  it('ends a session one hour after authentication even if the token has just refreshed', async () => {
    mockUser = { id: 'user-1' };
    refreshedCookies = [ROTATED];
    authenticationAge = 3600;

    const response = await middleware(new NextRequest('https://app.test/dashboard'));
    expect(response.headers.get('location')).toBe('https://app.test/login');
    expect(response.cookies.get(ROTATED.name)?.maxAge).toBe(0);
  });

  it('clears expired chunks before forwarding other API routes and retains the PKCE verifier', async () => {
    mockUser = { id: 'user-1' };
    authenticationAge = 3600;
    const headers = new Headers({ cookie: 'sb-test-auth-token.0=one; sb-test-auth-token.1=two; sb-test-auth-token-code-verifier=keep' });
    const response = await middleware(new NextRequest('https://app.test/api/automations', { headers }));
    expect(response.headers.get('x-middleware-request-cookie')).toBe('sb-test-auth-token-code-verifier=keep');
    expect(response.cookies.get('sb-test-auth-token.0')?.maxAge).toBe(0);
    expect(response.cookies.get('sb-test-auth-token.1')?.maxAge).toBe(0);
  });

  it('opens the sign-in form on reauth even if another tab is still signed in', async () => {
    mockUser = { id: 'user-1' };
    const response = await middleware(new NextRequest('https://app.test/login?reauth=1'));
    expect(response.headers.get('location')).toBeNull();
  });
});

describe("middleware — every dashboard route requires a session", () => {
  // Read the route group rather than hard-coding a list, so a new page added
  // under src/app/(dashboard)/ fails here until it is added to
  // protectedPaths. /flows, /agents and /notifications were missed that way
  // and rendered a broken page to signed-out visitors instead of redirecting.
  const dashboardRoutes = readdirSync(join(__dirname, "app", "(dashboard)"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`);

  it("finds the dashboard route group", () => {
    expect(dashboardRoutes).toContain("/dashboard");
  });

  it.each(dashboardRoutes)("redirects a signed-out visitor from %s to /login", async (route) => {
    mockUser = null;

    const res = await middleware(new NextRequest(`https://app.test${route}`));

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });
});
