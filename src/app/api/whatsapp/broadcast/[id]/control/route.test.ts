import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(), rpc: vi.fn(), from: vi.fn(), after: vi.fn(), startQueuePass: vi.fn(),
}));
vi.mock('next/server', async (importOriginal) => ({ ...await importOriginal<typeof import('next/server')>(), after: h.after }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (error: { status?: number }) => Response.json({}, { status: error.status ?? 500 }),
}));
vi.mock('@/lib/supabase/admin', () => ({ supabaseServiceRole: () => ({ rpc: h.rpc }) }));
vi.mock('@/lib/whatsapp/start-broadcast-queue', () => ({ startQueuePass: h.startQueuePass }));

import { POST } from './route';

const id = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
function call(action: string) {
  return POST(new Request('https://test.local/control', { method: 'POST', body: JSON.stringify({ action }) }), {
    params: Promise.resolve({ id }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  h.requireRole.mockResolvedValue({ accountId: 'account-1', supabase: { from: h.from } });
});

describe('broadcast delivery controls', () => {
  it('pauses an account-scoped campaign without starting a send pass', async () => {
    h.rpc.mockResolvedValue({ data: 'paused', error: null });
    const result = await call('pause');
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ status: 'paused' });
    expect(h.requireRole).toHaveBeenCalledWith('agent');
    expect(h.rpc).toHaveBeenCalledWith('control_broadcast_delivery', {
      p_account_id: 'account-1', p_broadcast_id: id, p_action: 'pause',
    });
    expect(h.after).not.toHaveBeenCalled();
  });

  it('starts a normal queue pass after resuming', async () => {
    h.rpc.mockResolvedValue({ data: 'sending', error: null });
    expect((await call('resume')).status).toBe(200);
    const callback = h.after.mock.calls[0][0];
    await callback();
    expect(h.startQueuePass).toHaveBeenCalledWith({ rpc: h.rpc }, id);
  });

  it('commits the stop before deleting with tenant scope', async () => {
    h.rpc.mockResolvedValue({ data: 'cancelled', error: null });
    const filter = { eq: vi.fn().mockReturnThis(), select: vi.fn().mockResolvedValue({ data: [{ id }], error: null }) };
    h.from.mockReturnValue({ delete: () => filter });
    expect(await (await call('delete')).json()).toEqual({ deleted: true });
    expect(h.rpc.mock.invocationCallOrder[0]).toBeLessThan(h.from.mock.invocationCallOrder[0]);
    expect(filter.eq.mock.calls).toEqual([['id', id], ['account_id', 'account-1'], ['status', 'cancelled']]);
  });

  it('rejects a stopped campaign transition or an inaccessible campaign', async () => {
    h.rpc.mockResolvedValueOnce({ data: 'invalid_status', error: null }).mockResolvedValueOnce({ data: 'not_found', error: null });
    expect((await call('resume')).status).toBe(409);
    expect((await call('delete')).status).toBe(404);
    expect(h.after).not.toHaveBeenCalled();
    expect(h.from).not.toHaveBeenCalled();
  });
});
