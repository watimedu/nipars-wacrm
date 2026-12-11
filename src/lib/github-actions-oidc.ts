import { createPublicKey, verify } from 'node:crypto';

const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
export const BROADCAST_WORKER_AUDIENCE = 'shahid-broadcast-worker';
export const BROADCAST_WORKER_REPOSITORY = 'watimedu/shahid-wacrm';

const DEFAULT_ALLOWED_AUDIENCES = [
  'shahid-broadcast-worker',
  'nipars-broadcast-worker',
  'studypak-broadcast-worker',
  'srmc-broadcast-worker',
] as const;

const DEFAULT_ALLOWED_REPOSITORIES = [
  'watimedu/shahid-wacrm',
  'watimedu/nipars-wacrm',
  'watimedu/studypak-wacrm',
  'watimedu/srmc-wacrm',
] as const;

function parseCsvEnv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function allowedBroadcastWorkerAudiences(): Set<string> {
  return new Set([
    ...DEFAULT_ALLOWED_AUDIENCES,
    ...parseCsvEnv(process.env.BROADCAST_WORKER_AUDIENCE),
  ]);
}

export function allowedBroadcastWorkerRepositories(): Set<string> {
  return new Set([
    ...DEFAULT_ALLOWED_REPOSITORIES,
    ...parseCsvEnv(process.env.BROADCAST_WORKER_REPOSITORY),
  ]);
}

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface JwtPayload {
  aud?: unknown;
  exp?: unknown;
  iss?: unknown;
  nbf?: unknown;
  ref?: unknown;
  repository?: unknown;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

let cachedKeys: { expiresAt: number; keys: Jwk[] } | null = null;

function decodePart<T>(part: string): T | null {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

async function signingKeys(nowMs: number): Promise<Jwk[]> {
  if (cachedKeys && cachedKeys.expiresAt > nowMs) return cachedKeys.keys;
  const response = await fetch(JWKS_URL, { cache: 'no-store' });
  if (!response.ok) throw new Error(`GitHub OIDC keys unavailable (${response.status})`);
  const body = await response.json() as { keys?: unknown };
  const keys = Array.isArray(body.keys) ? body.keys as Jwk[] : [];
  cachedKeys = { keys, expiresAt: nowMs + 60 * 60_000 };
  return keys;
}

/** Verify a short-lived identity token issued to an allowed CRM repository's main branch. */
export async function verifyGithubActionsToken(token: string, nowMs = Date.now()): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const header = decodePart<JwtHeader>(parts[0]);
  const payload = decodePart<JwtPayload>(parts[1]);
  if (!header || !payload || header.alg !== 'RS256' || typeof header.kid !== 'string') return false;

  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const allowedAudiences = allowedBroadcastWorkerAudiences();
  const allowedRepositories = allowedBroadcastWorkerRepositories();
  const nowSeconds = Math.floor(nowMs / 1000);
  if (
    payload.iss !== ISSUER ||
    !audience.some((value) => typeof value === 'string' && allowedAudiences.has(value)) ||
    typeof payload.repository !== 'string' ||
    !allowedRepositories.has(payload.repository) ||
    payload.ref !== 'refs/heads/main' ||
    typeof payload.exp !== 'number' ||
    payload.exp <= nowSeconds ||
    (typeof payload.nbf === 'number' && payload.nbf > nowSeconds)
  ) return false;

  const key = (await signingKeys(nowMs)).find((candidate) => candidate.kid === header.kid);
  if (!key) return false;
  return verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key, format: 'jwk' }),
    Buffer.from(parts[2], 'base64url'),
  );
}
