import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  isSendingPaused: vi.fn(),
  getWhatsAppDailyUsageSnapshot: vi.fn(),
  loadDeliveryPlans: vi.fn(),
  getOutboundQualityHold: vi.fn(),
  campaignResult: { data: null as Record<string, unknown> | null, error: null as unknown },
  adminQueuePending: { count: 0, error: null as unknown },
  adminQueueProcessing: { count: 0, error: null as unknown },
  adminDelayed: { data: null as { next_retry_at: string } | null, error: null as unknown },
  adminSender: { data: null as { cooldown_until: string; rate_limit_code: number | null } | null, error: null as unknown },
}));

function makeSupabaseMock() {
  const from = (table: string) => {
    if (table === 'broadcasts') {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => h.campaignResult,
      };
      return chain;
    }
    // broadcast_recipients (skipped, rateLimitedFailed, recentErrors)
    let isRecent = false;
    const chain = {
      select: (_cols: string, opts?: { head?: boolean }) => {
        if (!opts?.head) isRecent = true;
        return chain;
      },
      eq: () => chain,
      in: () => chain,
      not: () => chain,
      order: () => chain,
      limit: async () => ({ data: [], error: null }),
      then: (resolve: (v: unknown) => void) =>
        resolve(isRecent ? { data: [], error: null } : { count: 0, error: null }),
    };
    return chain;
  };
  return { from };
}

function makeAdminMock() {
  const from = (table: string) => {
    if (table === 'whatsapp_config') {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({ data: { phone_number_id: '100', access_token: 'enc' }, error: null }),
      };
      return chain;
    }
    if (table === 'whatsapp_message_queue') {
      let statusVal: string | null = null;
      let isHead = false;
      const chain = {
        select: (_cols: string, opts?: { head?: boolean }) => {
          isHead = Boolean(opts?.head);
          return chain;
        },
        eq: (col: string, val: string) => {
          if (col === 'status') statusVal = val;
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => h.adminDelayed,
        then: (resolve: (v: unknown) => void) => {
          if (isHead) {
            resolve(statusVal === 'processing' ? h.adminQueueProcessing : h.adminQueuePending);
          } else {
            resolve(h.adminDelayed);
          }
        },
      };
      return chain;
    }
    // broadcast_queue_senders
    const chain = {
      select: () => chain,
      eq: () => chain,
      gt: () => chain,
      maybeSingle: async () => h.adminSender,
    };
    return chain;
  };
  return { from };
}

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (err: unknown) => new Response(JSON.stringify({ error: String(err) }), { status: 500 }),
}));

vi.mock('@/lib/supabase/admin', () => ({
  supabaseServiceRole: () => makeAdminMock(),
}));

vi.mock('@/lib/whatsapp/broadcast-queue', () => ({
  isSendingPaused: h.isSendingPaused,
}));

vi.mock('@/lib/whatsapp/broadcast-daily-cap', () => ({
  getWhatsAppDailyUsageSnapshot: h.getWhatsAppDailyUsageSnapshot,
}));

vi.mock('@/lib/whatsapp/delivery-forecast', () => ({
  loadDeliveryPlans: h.loadDeliveryPlans,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }));
vi.mock('@/lib/whatsapp/outbound-quality', () => ({ getOutboundQualityHold: h.getOutboundQualityHold }));

vi.mock('@/app/api/whatsapp/broadcast/[id]/queue/route', () => ({ POST: vi.fn() }));
vi.mock('@/app/api/whatsapp/broadcast/[id]/resume/route', () => ({ POST: vi.fn() }));

import { GET } from './route';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-11T15:00:00.000Z'));
  h.requireRole.mockReset().mockResolvedValue({ supabase: makeSupabaseMock(), accountId: 'acct-1' });
  h.isSendingPaused.mockReset().mockReturnValue(false);
  h.getOutboundQualityHold.mockReset().mockResolvedValue(null);
  h.getWhatsAppDailyUsageSnapshot.mockReset().mockResolvedValue({
    used: 240,
    cap: 240,
    remaining: 0,
    verified: true,
    metaCap: 250,
    nextSlotAt: '2026-12-11T18:00:00.000Z',
  });
  h.loadDeliveryPlans.mockReset().mockResolvedValue({ campaigns: new Map(), clients: new Map() });
  h.campaignResult = {
    data: { id: 'bc-1', status: 'sending', scheduled_at: null, sent_count: 240, failed_count: 0 },
    error: null,
  };
  h.adminQueuePending = { count: 100, error: null };
  h.adminQueueProcessing = { count: 0, error: null };
  h.adminDelayed = { data: null, error: null };
  h.adminSender = { data: null, error: null };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/queue-status schedule fields', () => {
  it('shows a Meta quality hold with no Send now option or promised resume time', async () => {
    h.getOutboundQualityHold.mockResolvedValue('phone_quality');
    vi.setSystemTime(new Date('2026-12-11T17:35:00.000Z'));

    const res = await GET(new Request('http://x/api/queue-status?broadcastId=bc-1'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      queueState: 'paused', pauseReason: 'quality', qualityHold: 'phone_quality',
      isPaused: true, nextResumeAt: null, wakeAt: null, canSendNow: false,
    });
    expect(h.getOutboundQualityHold).toHaveBeenCalledWith('100', 'token', null, true);
  });

  it('returns sleeping state with 30-min wakeAt and hides Send now when quota is reached', async () => {
    const res = await GET(new Request('http://x/api/queue-status?broadcastId=bc-1'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      queueState: 'sleeping',
      pauseReason: 'quota',
      nextResumeAt: '2026-12-11T18:00:00.000Z',
      wakeAt: '2026-12-11T17:30:00.000Z',
      canSendNow: false,
      dailyUsage: { used: 240, cap: 240, remaining: 0, verified: true, metaCap: 250 },
    });
    expect(h.getOutboundQualityHold).not.toHaveBeenCalled();
  });

  it('returns warming_up inside the 30-minute lead window before nextSlotAt', async () => {
    vi.setSystemTime(new Date('2026-12-11T17:35:00.000Z'));
    const res = await GET(new Request('http://x/api/queue-status?broadcastId=bc-1'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      queueState: 'warming_up',
      pauseReason: 'quota',
      nextResumeAt: '2026-12-11T18:00:00.000Z',
      wakeAt: '2026-12-11T17:30:00.000Z',
      canSendNow: false,
    });
  });

  it('returns active with canSendNow=true when quota is available and nothing blocks delivery', async () => {
    h.getWhatsAppDailyUsageSnapshot.mockResolvedValue({
      used: 50,
      cap: 240,
      remaining: 190,
      verified: true,
      metaCap: 250,
      nextSlotAt: null,
    });
    const res = await GET(new Request('http://x/api/queue-status?broadcastId=bc-1'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      queueState: 'active',
      pauseReason: null,
      nextResumeAt: null,
      wakeAt: null,
      canSendNow: true,
    });
  });
});
