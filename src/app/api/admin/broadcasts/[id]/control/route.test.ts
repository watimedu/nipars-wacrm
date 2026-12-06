import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '@/lib/auth/account';
import { POST } from './route';

const h = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(), rpc: vi.fn(), after: vi.fn(), startQueuePass: vi.fn(),
}));
vi.mock('@/lib/auth/platform-admin', () => ({ requirePlatformAdmin: h.requirePlatformAdmin }));
vi.mock('@/lib/whatsapp/start-broadcast-queue', () => ({ startQueuePass: h.startQueuePass }));
vi.mock('next/server', async (importOriginal) => ({
  ...await importOriginal<typeof import('next/server')>(), after: h.after,
}));

const id = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
const ownerLookup = { eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn() };
const accountLookup = { eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn() };
const deletion = { eq: vi.fn().mockReturnThis(), select: vi.fn() };
const admin = {
  rpc: h.rpc,
  from: vi.fn((table: string) => table === 'accounts'
    ? { select: () => accountLookup }
    : { select: () => ownerLookup, delete: () => deletion }),
};

function call(action: string, sameOrigin = true) {
  return POST(new Request('https://test.local/control', {
    method: 'POST',
    headers: sameOrigin ? { 'X-Requested-With': 'StudyPak' } : {},
    body: JSON.stringify({ action, accountId: 'untrusted-account' }),
  }), { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.requirePlatformAdmin.mockResolvedValue({ admin, userId: 'operator-1' });
  ownerLookup.maybeSingle.mockResolvedValue({ data: { account_id: 'campaign-account' }, error: null });
  accountLookup.maybeSingle.mockResolvedValue({ data: { status: 'active' }, error: null });
  deletion.select.mockResolvedValue({ data: [{ id }], error: null });
});

describe('platform admin broadcast controls', () => {
  it('blocks tenant users before any cross-account lookup or write', async () => {
    h.requirePlatformAdmin.mockRejectedValueOnce(new ForbiddenError());
    expect((await call('pause')).status).toBe(403);
    expect(admin.from).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('rejects a request missing the portal header', async () => {
    expect((await call('delete', false)).status).toBe(403);
    expect(h.requirePlatformAdmin).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('uses the actual campaign owner and starts a standard pass on resume', async () => {
    h.rpc.mockResolvedValueOnce({ data: 'sending', error: null });
    expect((await call('resume')).status).toBe(200);
    expect(ownerLookup.eq).toHaveBeenCalledWith('id', id);
    expect(accountLookup.eq).toHaveBeenCalledWith('id', 'campaign-account');
    expect(h.rpc).toHaveBeenCalledWith('control_broadcast_delivery', {
      p_account_id: 'campaign-account', p_broadcast_id: id, p_action: 'resume',
    });
    await h.after.mock.calls[0][0]();
    expect(h.startQueuePass).toHaveBeenCalledWith(admin, id);
  });

  it('still lets an admin stop a suspended college campaign but blocks resuming it', async () => {
    accountLookup.maybeSingle.mockResolvedValueOnce({ data: { status: 'suspended' }, error: null });
    expect((await call('resume')).status).toBe(403);
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.after).not.toHaveBeenCalled();
    h.rpc.mockResolvedValueOnce({ data: 'paused', error: null });
    expect((await call('pause')).status).toBe(200);
  });

  it('stops the selected campaign before deleting it in its own account', async () => {
    h.rpc.mockResolvedValueOnce({ data: 'cancelled', error: null });
    const result = await call('delete');
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ deleted: true });
    expect(h.rpc.mock.invocationCallOrder[0]).toBeLessThan(deletion.eq.mock.invocationCallOrder[0]);
    expect(deletion.eq.mock.calls).toEqual([['id', id], ['account_id', 'campaign-account'], ['status', 'cancelled']]);
  });
});
