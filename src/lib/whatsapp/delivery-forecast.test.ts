import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { estimateDeliveryPlans, loadDeliveryPlans, type ForecastInputs } from './delivery-forecast';

const snapshot: ForecastInputs = {
  observedAt: '2026-12-01T18:59:00Z',
  campaigns: [
    { id: 'a', accountId: 'red', sendingNow: 1, pending: 2 },
    { id: 'b', accountId: 'blue', sendingNow: 0, pending: 1 },
    { id: 'c', accountId: 'green', sendingNow: 0, pending: 1 },
    { id: 'd', accountId: 'green', sendingNow: 0, pending: 1 },
  ],
  entries: [
    { campaignId: 'a', portfolioId: 'shared', readyAt: '2026-12-01T18:59:00Z', count: 2 },
    { campaignId: 'b', portfolioId: 'shared', readyAt: '2026-12-01T18:59:00Z', count: 1 },
    { campaignId: 'c', portfolioId: 'separate', readyAt: '2026-12-01T18:59:00Z', count: 1 },
  ],
  portfolios: [
    { id: 'shared', cap: 2, expiries: ['2026-12-01T19:02:00Z'] },
    { id: 'separate', cap: 2, expiries: [] },
  ],
};

describe('delivery forecast', () => {
  it('allocates rolling quota across shared campaigns and groups by the Pakistan calendar', () => {
    const plans = estimateDeliveryPlans(snapshot, 4000);
    expect(plans.get('a')).toEqual({ sendingNow: 1, pending: 2, undated: 0, days: [
      { date: '2026-12-01', count: 1, startsAt: '2026-12-01T18:59:00.000Z' },
      { date: '2026-12-02', count: 1, startsAt: '2026-12-01T19:02:00.000Z' },
    ] });
    expect(plans.get('b')?.days).toEqual([{ date: '2026-12-02', count: 1, startsAt: '2026-12-02T18:59:00.000Z' }]);
    expect(plans.get('c')?.days).toEqual([{ date: '2026-12-01', count: 1, startsAt: '2026-12-01T18:59:04.000Z' }]);
    expect(plans.get('d')).toMatchObject({ pending: 1, undated: 1, days: [] });
  });

  it('honours a later schedule and lets a separate sender proceed first', () => {
    const plans = estimateDeliveryPlans({ ...snapshot, entries: [
      { ...snapshot.entries[0], readyAt: '2026-12-04T10:00:00Z' }, snapshot.entries[2],
    ] }, 4000);
    expect(plans.get('a')?.days).toEqual([{ date: '2026-12-04', count: 2, startsAt: '2026-12-04T10:00:00.000Z' }]);
    expect(plans.get('c')?.days).toEqual([{ date: '2026-12-01', count: 1, startsAt: '2026-12-01T18:59:00.000Z' }]);
  });

  it('uses the first start across a client’s campaigns without changing their own times', async () => {
    vi.stubEnv('BROADCAST_SENDING_PAUSED', 'false');
    try {
      const data: ForecastInputs = {
        ...snapshot,
        campaigns: snapshot.campaigns.slice(2),
        entries: [
          { ...snapshot.entries[2], campaignId: 'd', readyAt: '2026-12-02T08:00:00Z' },
          { ...snapshot.entries[2], readyAt: '2026-12-02T09:00:00Z' },
        ],
      };
      const db = { rpc: vi.fn().mockResolvedValue({ data, error: null }) } as unknown as SupabaseClient;
      const { campaigns, clients } = await loadDeliveryPlans(db);
      expect(clients.get('green')?.days).toEqual([{ date: '2026-12-02', count: 2, startsAt: '2026-12-02T08:00:00.000Z' }]);
      expect(campaigns.get('c')?.days).toEqual([{ date: '2026-12-02', count: 1, startsAt: '2026-12-02T09:00:00.000Z' }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps waiting items undated when sending is stopped', () => {
    expect(estimateDeliveryPlans(snapshot, 4000, true).get('a')).toEqual({
      sendingNow: 1, pending: 2, undated: 2, days: [],
    });
  });
});
