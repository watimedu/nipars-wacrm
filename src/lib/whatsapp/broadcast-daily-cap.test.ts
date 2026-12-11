import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  getDailyMessageCap,
  getWhatsAppDailyUsage,
  getWhatsAppDailyUsageSnapshot,
} from './broadcast-daily-cap';

afterEach(() => vi.unstubAllEnvs());

describe('rolling WhatsApp cap configuration', () => {
  it.each([
    [undefined, 240],
    ['0', 240],
    ['invalid', 240],
    ['2.5', 240],
    ['125', 125],
    ['999', 250],
  ])('uses the safe daily limit for %s', (configured, expected) => {
    vi.stubEnv('DAILY_MESSAGE_CAP', configured);
    expect(getDailyMessageCap()).toBe(expected);
  });

  it('reports zero remaining when the configured cap is below recent usage', async () => {
    vi.stubEnv('DAILY_MESSAGE_CAP', '150');
    const rpc = vi.fn().mockResolvedValue({ data: [{ used: 200, cap: 150, remaining: 0, verified: true, meta_cap: 250 }], error: null });
    const db = { rpc } as unknown as SupabaseClient;
    await expect(getWhatsAppDailyUsage(db, 'account-a')).resolves.toEqual({
      used: 200,
      cap: 150,
      remaining: 0,
      verified: true,
      metaCap: 250,
    });
    expect(rpc).toHaveBeenCalledWith('get_whatsapp_portfolio_quota', {
      p_account_id: 'account-a', p_default_cap: 150,
    });
  });

  it('reads next_slot_at from the snapshot RPC and falls back when missing', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({
      data: [{ used: 240, cap: 240, remaining: 0, verified: true, meta_cap: 250, next_slot_at: '2026-12-12T04:00:00Z' }],
      error: null,
    });
    const db = { rpc } as unknown as SupabaseClient;
    await expect(getWhatsAppDailyUsageSnapshot(db, 'account-a')).resolves.toEqual({
      used: 240,
      cap: 240,
      remaining: 0,
      verified: true,
      metaCap: 250,
      nextSlotAt: '2026-12-12T04:00:00Z',
    });

    rpc
      .mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'not found' } })
      .mockResolvedValueOnce({
        data: [{ used: 240, cap: 240, remaining: 0, verified: false, meta_cap: null }],
        error: null,
      });
    await expect(getWhatsAppDailyUsageSnapshot(db, 'account-a')).resolves.toEqual({
      used: 240,
      cap: 240,
      remaining: 0,
      verified: false,
      metaCap: null,
      nextSlotAt: null,
    });
  });
});
