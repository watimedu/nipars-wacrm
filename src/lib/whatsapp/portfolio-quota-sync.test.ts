import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'test-token' }));
import { readWhatsAppPortfolioQuota } from './portfolio-quota-sync';

const config = { account_id: 'account', waba_id: '11', phone_number_id: '22', access_token: 'encrypted' };
const signal = new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe('Meta portfolio discovery', () => {
  it('uses the owner portfolio and the tier reported by Meta', async () => {
    vi.stubGlobal('fetch', vi.fn(async (request: URL) => {
      const fields = request.searchParams.get('fields');
      if (fields?.includes('owner_business_info')) return Response.json({ name: 'Business A', owner_business_info: { id: '123' } });
      if (fields?.includes('health_status')) return Response.json({ whatsapp_business_manager_messaging_limit: 'TIER_10K' });
      return Response.json({ whatsapp_business_manager_messaging_limit: 'TIER_250' });
    }));
    expect(await readWhatsAppPortfolioQuota(config, signal)).toEqual({ portfolioId: '123', metaCap: 10000, wabaName: 'Business A' });
  });

  it('keeps the identity unverified when the owner and health disagree', async () => {
    vi.stubGlobal('fetch', vi.fn(async (request: URL) => request.searchParams.get('fields')?.includes('owner_business_info')
      ? Response.json({ owner_business_info: { id: '123' } })
      : Response.json({ health_status: { entities: [{ entity_type: 'BUSINESS', id: '456' }] } })));
    expect(await readWhatsAppPortfolioQuota(config, signal)).toMatchObject({ portfolioId: null });
  });

  it('never sends a credential to an invalid caller-supplied identifier', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    expect(await readWhatsAppPortfolioQuota({ ...config, waba_id: '../invalid' }, signal)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
