import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  isSendingPaused: vi.fn(),
  loadBroadcastWorkerPlan: vi.fn(),
  runQueueTick: vi.fn(),
  verifyGithubActionsToken: vi.fn(),
  pruneExpiredPendingMessageStatuses: vi.fn(),
  refreshWhatsAppPortfolioQuotas: vi.fn(),
  getWhatsAppDailyUsage: vi.fn(),
}));

vi.mock('@/lib/supabase/admin', () => ({
  supabaseServiceRole: () => ({ service: true }),
}));

vi.mock('@/lib/whatsapp/broadcast-queue', () => ({
  isSendingPaused: h.isSendingPaused,
  loadBroadcastWorkerPlan: h.loadBroadcastWorkerPlan,
  runQueueTick: h.runQueueTick,
}));

vi.mock('@/lib/whatsapp/broadcast-daily-cap', () => ({
  getWhatsAppDailyUsage: h.getWhatsAppDailyUsage,
}));
vi.mock('@/lib/whatsapp/portfolio-quota-sync', () => ({
  refreshWhatsAppPortfolioQuotas: h.refreshWhatsAppPortfolioQuotas,
}));

vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  pruneExpiredPendingMessageStatuses: h.pruneExpiredPendingMessageStatuses,
}));

vi.mock('@/lib/github-actions-oidc', () => ({
  verifyGithubActionsToken: h.verifyGithubActionsToken,
}));

import { GET } from './route';

const originalAutomationSecret = process.env.AUTOMATION_CRON_SECRET;
const originalCronSecret = process.env.CRON_SECRET;

beforeEach(() => {
  delete process.env.AUTOMATION_CRON_SECRET;
  delete process.env.CRON_SECRET;
  h.isSendingPaused.mockReset().mockReturnValue(false);
  h.loadBroadcastWorkerPlan.mockReset().mockResolvedValue({ broadcastIds: ['broadcast-a'], blockedQuotas: [] });
  h.refreshWhatsAppPortfolioQuotas.mockReset().mockResolvedValue(undefined);
  h.runQueueTick.mockReset();
  h.runQueueTick.mockResolvedValue({ results: [], blockedQuotas: [] });
  h.verifyGithubActionsToken.mockReset();
  h.verifyGithubActionsToken.mockResolvedValue(false);
  h.pruneExpiredPendingMessageStatuses.mockReset();
  h.getWhatsAppDailyUsage.mockReset();
  h.getWhatsAppDailyUsage.mockResolvedValue({ used: 0, cap: 240, remaining: 240 });
});

afterEach(() => {
  vi.useRealTimers();
  if (originalAutomationSecret === undefined) delete process.env.AUTOMATION_CRON_SECRET;
  else process.env.AUTOMATION_CRON_SECRET = originalAutomationSecret;
  if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalCronSecret;
});

describe('GET /api/broadcasts/worker authentication', () => {
  it('accepts the Vercel Cron bearer token', async () => {
    process.env.CRON_SECRET = 'vercel-secret';
    const response = await GET(new Request('http://x', {
      headers: { authorization: 'Bearer vercel-secret' },
    }));

    expect(response.status).toBe(200);
    expect(h.runQueueTick).toHaveBeenCalledOnce();
  });

  it('keeps accepting the self-hosted cron header', async () => {
    process.env.AUTOMATION_CRON_SECRET = 'self-hosted-secret';
    const response = await GET(new Request('http://x', {
      headers: { 'x-cron-secret': 'self-hosted-secret' },
    }));

    expect(response.status).toBe(200);
    expect(h.runQueueTick).toHaveBeenCalledOnce();
  });

  it('accepts a verified GitHub Actions identity token', async () => {
    h.verifyGithubActionsToken.mockResolvedValue(true);
    const response = await GET(new Request('http://x', {
      headers: { authorization: 'Bearer github-oidc-token' },
    }));

    expect(response.status).toBe(200);
    expect(h.verifyGithubActionsToken).toHaveBeenCalledWith('github-oidc-token');
    expect(h.runQueueTick).toHaveBeenCalledOnce();
  });

  it('keeps hourly status cleanup running while the delivery queue sleeps', async () => {
    process.env.CRON_SECRET = 'vercel-secret';
    vi.useFakeTimers();
    h.loadBroadcastWorkerPlan.mockResolvedValue({
      broadcastIds: [], blockedQuotas: [], nextWorkAt: null, wakeAt: null,
    });
    const request = new Request('http://x', { headers: { authorization: 'Bearer vercel-secret' } });

    vi.setSystemTime(new Date('2026-12-06T15:00:30Z'));
    await GET(request);
    vi.setSystemTime(new Date('2026-12-06T15:01:30Z'));
    await GET(request);

    expect(h.loadBroadcastWorkerPlan).toHaveBeenCalledTimes(2);
    expect(h.runQueueTick).not.toHaveBeenCalled();
    expect(h.refreshWhatsAppPortfolioQuotas).not.toHaveBeenCalled();
    expect(h.pruneExpiredPendingMessageStatuses).toHaveBeenCalledExactlyOnceWith({ service: true });
  });

  it('rejects a missing or incorrect token', async () => {
    process.env.CRON_SECRET = 'vercel-secret';

    expect((await GET(new Request('http://x'))).status).toBe(401);
    expect((await GET(new Request('http://x', {
      headers: { authorization: 'Bearer wrong-secret' },
    }))).status).toBe(401);
    expect(h.runQueueTick).not.toHaveBeenCalled();
    expect(h.loadBroadcastWorkerPlan).not.toHaveBeenCalled();
    expect(h.pruneExpiredPendingMessageStatuses).not.toHaveBeenCalled();
  });

  it('reports a missing scheduler configuration', async () => {
    expect((await GET(new Request('http://x'))).status).toBe(503);
  });

  it('reports that quota is full when a tick cannot claim work', async () => {
    process.env.CRON_SECRET = 'vercel-secret';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T15:01:30Z'));
    h.loadBroadcastWorkerPlan.mockResolvedValue({
      broadcastIds: [], blockedQuotas: [{ accountId: 'account-a', used: 240, cap: 240, remaining: 0 }],
      nextWorkAt: '2026-12-06T17:00:00Z', wakeAt: '2026-12-06T16:30:00Z',
    });
    const response = await GET(new Request('http://x', {
      headers: { authorization: 'Bearer vercel-secret' },
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      queueState: 'sleeping', dailyCapReached: true, used24h: 240, dailyCap: 240,
    });
    expect(h.runQueueTick).not.toHaveBeenCalled();
    expect(h.refreshWhatsAppPortfolioQuotas).not.toHaveBeenCalled();
    expect(h.getWhatsAppDailyUsage).not.toHaveBeenCalled();
  });
});

describe('GET /api/broadcasts/worker schedule', () => {
  it('starts preparation 30 minutes before sending and drains only when the database marks work due', async () => {
    process.env.CRON_SECRET = 'vercel-secret';
    vi.useFakeTimers();
    const request = new Request('http://x', { headers: { authorization: 'Bearer vercel-secret' } });
    const planned = {
      broadcastIds: [], blockedQuotas: [], nextWorkAt: '2026-12-06T17:15:00Z', wakeAt: '2026-12-06T16:45:00Z',
    };
    h.loadBroadcastWorkerPlan.mockResolvedValue(planned);

    vi.setSystemTime(new Date('2026-12-06T16:44:59Z'));
    await expect((await GET(request)).json()).resolves.toMatchObject({
      queueState: 'sleeping', nextWorkAt: planned.nextWorkAt, wakeAt: planned.wakeAt,
    });
    expect(h.refreshWhatsAppPortfolioQuotas).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(planned.wakeAt));
    await expect((await GET(request)).json()).resolves.toMatchObject({ queueState: 'warming_up' });
    expect(h.refreshWhatsAppPortfolioQuotas).toHaveBeenCalledOnce();
    expect(h.runQueueTick).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(planned.nextWorkAt));
    const due = { ...planned, broadcastIds: ['broadcast-a'] };
    h.loadBroadcastWorkerPlan.mockResolvedValue(due);
    await expect((await GET(request)).json()).resolves.toMatchObject({ queueState: 'active' });
    expect(h.runQueueTick).toHaveBeenCalledExactlyOnceWith({ service: true }, Date.now() + 50_000, { plan: due });
  });

  it('does not load or drain work while sending is globally paused', async () => {
    process.env.CRON_SECRET = 'vercel-secret';
    h.isSendingPaused.mockReturnValue(true);
    const response = await GET(new Request('http://x', { headers: { authorization: 'Bearer vercel-secret' } }));
    await expect(response.json()).resolves.toMatchObject({ queueState: 'paused' });
    expect(h.loadBroadcastWorkerPlan).not.toHaveBeenCalled();
    expect(h.runQueueTick).not.toHaveBeenCalled();
    expect(h.refreshWhatsAppPortfolioQuotas).not.toHaveBeenCalled();
  });
});
