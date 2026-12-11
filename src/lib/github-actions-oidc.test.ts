import { afterEach, describe, expect, it } from 'vitest';
import {
  allowedBroadcastWorkerAudiences,
  allowedBroadcastWorkerRepositories,
  verifyGithubActionsToken,
} from './github-actions-oidc';

function encode(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

describe('github-actions-oidc', () => {
  const origAud = process.env.BROADCAST_WORKER_AUDIENCE;
  const origRepo = process.env.BROADCAST_WORKER_REPOSITORY;

  afterEach(() => {
    if (origAud === undefined) delete process.env.BROADCAST_WORKER_AUDIENCE;
    else process.env.BROADCAST_WORKER_AUDIENCE = origAud;
    if (origRepo === undefined) delete process.env.BROADCAST_WORKER_REPOSITORY;
    else process.env.BROADCAST_WORKER_REPOSITORY = origRepo;
  });

  it('allows shahid-wacrm alongside existing nipars and studypak identities', () => {
    const audiences = allowedBroadcastWorkerAudiences();
    const repos = allowedBroadcastWorkerRepositories();

    expect(audiences.has('shahid-broadcast-worker')).toBe(true);
    expect(audiences.has('nipars-broadcast-worker')).toBe(true);
    expect(audiences.has('studypak-broadcast-worker')).toBe(true);

    expect(repos.has('watimedu/shahid-wacrm')).toBe(true);
    expect(repos.has('watimedu/nipars-wacrm')).toBe(true);
    expect(repos.has('watimedu/studypak-wacrm')).toBe(true);
  });

  it('merges extra audiences and repositories from env vars', () => {
    process.env.BROADCAST_WORKER_AUDIENCE = 'custom-aud-1, custom-aud-2';
    process.env.BROADCAST_WORKER_REPOSITORY = 'watimedu/extra-crm';

    expect(allowedBroadcastWorkerAudiences().has('custom-aud-1')).toBe(true);
    expect(allowedBroadcastWorkerAudiences().has('custom-aud-2')).toBe(true);
    expect(allowedBroadcastWorkerRepositories().has('watimedu/extra-crm')).toBe(true);
  });

  it('rejects malformed tokens and disallowed repositories or audiences before JWKS fetch', async () => {
    expect(await verifyGithubActionsToken('not-a-jwt')).toBe(false);

    const header = encode({ alg: 'RS256', kid: 'k1' });
    const nowSec = Math.floor(Date.now() / 1000);
    const badRepoToken = `${header}.${encode({
      iss: 'https://token.actions.githubusercontent.com',
      aud: 'shahid-broadcast-worker',
      repository: 'other/repo',
      ref: 'refs/heads/main',
      exp: nowSec + 300,
    })}.sig`;
    expect(await verifyGithubActionsToken(badRepoToken)).toBe(false);

    const badAudToken = `${header}.${encode({
      iss: 'https://token.actions.githubusercontent.com',
      aud: 'unknown-audience',
      repository: 'watimedu/shahid-wacrm',
      ref: 'refs/heads/main',
      exp: nowSec + 300,
    })}.sig`;
    expect(await verifyGithubActionsToken(badAudToken)).toBe(false);
  });
});
