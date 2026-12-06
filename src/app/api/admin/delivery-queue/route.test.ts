import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '@/lib/auth/account';
import { GET } from './route';

const h = vi.hoisted(() => ({ requirePlatformAdmin: vi.fn(), loadDeliveryPlans: vi.fn() }));
vi.mock('@/lib/auth/platform-admin', () => ({ requirePlatformAdmin: h.requirePlatformAdmin }));
vi.mock('@/lib/whatsapp/delivery-forecast', () => ({ loadDeliveryPlans: h.loadDeliveryPlans }));

const client = { id: '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b', name: 'College A' };
const foreign = { id: '68b6d432-04cf-41e9-90a1-fcc20d8d4402', name: 'College B' };
const plan = { pending: 3, sendingNow: 1, undated: 0, days: [
  { date: '2026-12-02', count: 3, startsAt: '2026-12-02T03:00:00.000Z' },
] };
const eq = vi.fn();
const select = vi.fn();
const admin = { from: vi.fn(() => ({ select })) };

beforeEach(() => {
  vi.clearAllMocks();
  h.requirePlatformAdmin.mockResolvedValue({ admin });
  h.loadDeliveryPlans.mockResolvedValue({ clients: new Map([[client.id, plan], [foreign.id, plan]]) });
  select.mockReturnValue({ order: () => Object.assign(Promise.resolve({ data: [client], error: null }), { eq }) });
});

describe('admin delivery queue', () => {
  it('blocks a caller without platform admin access', async () => {
    h.requirePlatformAdmin.mockRejectedValueOnce(new ForbiddenError());
    expect((await GET(new Request('https://test.local/queue'))).status).toBe(403);
    expect(h.loadDeliveryPlans).not.toHaveBeenCalled();
  });

  it('returns only the selected client and its delivery plan', async () => {
    const response = await GET(new Request(`https://test.local/queue?college=${client.id}`));
    expect(eq).toHaveBeenCalledWith('id', client.id);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ queues: [{ ...client, plan }] });
  });
});
