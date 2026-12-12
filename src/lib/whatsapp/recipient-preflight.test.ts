import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadRecipientReachability, sendWithFailureRecord } from './recipient-preflight';

const EARLY = '2026-12-01T10:00:00Z';
const FAILURE = '2026-12-02T10:00:00Z';
const LATE = '2026-12-03T10:00:00Z';

function historyDb(data: unknown, error?: { message: string }) {
  const query = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    not: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    then: (resolve: (value: unknown) => unknown) => Promise.resolve(resolve({ data, error })),
  };
  const from = vi.fn(() => query);
  return { db: { from } as unknown as SupabaseClient, from, query };
}

describe('WhatsApp recipient delivery evidence', () => {
  it('verifies delivery or a recent inbound and blocks after a later known failure', async () => {
    const campaignFailure = [{ queue_error_at: FAILURE, created_at: EARLY }];
    const campaignDelivery = [{ sent_at: EARLY }];
    const conversation = (last_inbound_at: string | null, undeliverable: { created_at: string }[] = []) =>
      [{ last_inbound_at, delivered: [], undeliverable }];
    const { db, from, query } = historyDb([
      { id: 'new', conversations: [], campaign_deliveries: [], campaign_failures: [] },
      { id: 'delivered', conversations: [], campaign_deliveries: campaignDelivery, campaign_failures: [] },
      { id: 'failed', conversations: conversation(EARLY), campaign_deliveries: campaignDelivery, campaign_failures: campaignFailure },
      { id: 'recovered', conversations: conversation(LATE), campaign_deliveries: [], campaign_failures: campaignFailure },
      { id: 'inbox-failure', conversations: conversation(EARLY, [{ created_at: FAILURE }]), campaign_deliveries: [], campaign_failures: [] },
    ]);
    const ids = ['new', 'delivered', 'failed', 'recovered', 'inbox-failure'];

    expect(await loadRecipientReachability(db, 'account-a', ids)).toEqual(new Map([
      ['new', 'unverified'], ['delivered', 'verified'], ['failed', 'undeliverable'],
      ['recovered', 'verified'], ['inbox-failure', 'undeliverable'],
    ]));
    expect(from).toHaveBeenCalledExactlyOnceWith('contacts');
    expect(query.eq).toHaveBeenCalledWith('account_id', 'account-a');
    expect(query.eq).toHaveBeenCalledWith('conversations.account_id', 'account-a');
    expect(query.eq).toHaveBeenCalledWith('campaign_deliveries.broadcasts.account_id', 'account-a');
    expect(query.eq).toHaveBeenCalledWith('campaign_failures.broadcasts.account_id', 'account-a');
    expect(query.in).toHaveBeenCalledWith('id', ids);
    expect(query.in).toHaveBeenCalledWith('campaign_deliveries.status', ['delivered', 'read', 'replied']);
    expect(query.in).toHaveBeenCalledWith('conversations.delivered.status', ['delivered', 'read']);
  });

  it('reports lookup failures without allowing a send', async () => {
    const { db } = historyDb(null, { message: 'offline' });
    await expect(loadRecipientReachability(db, 'account-a', ['new'])).rejects.toThrow('offline');
  });

  it('keeps a synchronous Meta 131026 for the next preflight and rethrows it', async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: () => ({ insert }) } as unknown as SupabaseClient;
    const rejection = Object.assign(new Error('Undeliverable'), { code: 131026 });

    await expect(sendWithFailureRecord(db, 'conversation-a', 'agent', async () => { throw rejection; }))
      .rejects.toBe(rejection);
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      conversation_id: 'conversation-a', sender_type: 'agent', status: 'failed', error_code: 131026,
    }));
  });
});
