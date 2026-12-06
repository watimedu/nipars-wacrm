import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  requireRole: vi.fn(),
  createBroadcast: vi.fn(),
  queueExistingBroadcast: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after,
}));
vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: mocks.requireRole,
}));
vi.mock('@/lib/supabase/admin', () => ({
  supabaseServiceRole: () => ({ service: true }),
}));
vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>()),
  createBroadcast: mocks.createBroadcast,
}));
vi.mock('@/app/api/whatsapp/broadcast/[id]/queue/route', () => ({
  POST: mocks.queueExistingBroadcast,
}));

import { UnauthorizedError } from '@/lib/auth/account';
import { POST } from './route';

function enqueue(data: unknown) {
  return POST(
    new Request('https://crm.example/api/enqueue-campaign', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  );
}

beforeEach(() => {
  mocks.requireRole.mockResolvedValue({
    accountId: 'college-a',
    userId: 'agent-a',
  });
  mocks.createBroadcast.mockResolvedValue({
    broadcastId: 'c1',
    planned: [{}],
    rejected: 0,
  });
});

describe('enqueue campaign', () => {
  it('authenticates a CSV upload, deduplicates phones, and starts a background pass', async () => {
    const response = await enqueue({
      templateName: 'admissions',
      languageCode: 'en_US',
      csvText:
        'phone,name\n03001234567,Ali\n+923001234567,Duplicate\ninvalid,No phone',
    });
    expect(response.status).toBe(202);
    expect(mocks.requireRole).toHaveBeenCalledWith('agent');
    expect(mocks.createBroadcast).toHaveBeenCalledWith(
      { service: true },
      'college-a',
      'agent-a',
      expect.objectContaining({
        recipients: [{ to: '+923001234567', params: ['Ali'] }],
        scheduledAt: null,
      })
    );
    await expect(response.json()).resolves.toMatchObject({
      broadcastId: 'c1',
      stats: {
        totalSubmitted: 3,
        validUniqueQueued: 1,
        duplicatesRemoved: 1,
        invalidNumbersSkipped: 1,
      },
    });
    expect(mocks.after).toHaveBeenCalledOnce();
  });

  it('stores scheduled uploads without starting an immediate send', async () => {
    const response = await enqueue({
      templateName: 'update',
      recipients: ['03001234567'],
      delayStartMinutes: 5,
    });
    expect(response.status).toBe(202);
    expect(mocks.createBroadcast.mock.calls[0]?.[3].scheduledAt).toEqual(
      expect.any(String)
    );
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated uploads before database writes', async () => {
    mocks.requireRole.mockRejectedValueOnce(new UnauthorizedError());
    const response = await enqueue({
      templateName: 'update',
      recipients: ['03001234567'],
    });
    expect(response.status).toBe(401);
    expect(mocks.createBroadcast).not.toHaveBeenCalled();
  });

  it('hands an existing wizard campaign to the authenticated queue handler', async () => {
    mocks.queueExistingBroadcast.mockResolvedValueOnce(
      new Response(null, { status: 202 })
    );
    expect(
      (
        await enqueue({
          broadcastId: 'c1',
          scheduledAt: '2026-12-01T12:00:00Z',
        })
      ).status
    ).toBe(202);
    const [request, context] = mocks.queueExistingBroadcast.mock.calls[0];
    await expect(request.json()).resolves.toEqual({
      scheduledAt: '2026-12-01T12:00:00Z',
    });
    await expect(context.params).resolves.toEqual({ id: 'c1' });
  });
});
