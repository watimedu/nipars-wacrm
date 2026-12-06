import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt } from '@/lib/whatsapp/encryption';
import { parseMessagingLimit } from '@/lib/whatsapp/phone-health';

interface Config {
  account_id: string;
  phone_number_id: string;
  waba_id: string;
  access_token: string;
}

interface MetaWaba {
  name?: string;
  owner_business_info?: { id?: string };
  health_status?: { entities?: { entity_type?: string; id?: string }[] };
  whatsapp_business_manager_messaging_limit?: string;
}

async function readMetaFields(version: string, id: string, fields: string, token: string, signal: AbortSignal) {
  const url = new URL(`https://graph.facebook.com/${version}/${id}`);
  url.searchParams.set('fields', fields);
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal, cache: 'no-store' });
    return response.ok ? await response.json() as MetaWaba : null;
  } catch {
    return null;
  }
}

/** Only Meta responses may assign a portfolio or lift its safe default. */
export async function readWhatsAppPortfolioQuota(config: Config, signal: AbortSignal) {
  if (!/^\d+$/.test(config.waba_id) || !/^\d+$/.test(config.phone_number_id)) return null;
  const token = decrypt(config.access_token);
  const [owner, status, phone] = await Promise.all([
    readMetaFields('v21.0', config.waba_id, 'name,owner_business_info', token, signal),
    readMetaFields('v27.0', config.waba_id, 'name,health_status,whatsapp_business_manager_messaging_limit', token, signal),
    readMetaFields('v21.0', config.phone_number_id, 'whatsapp_business_manager_messaging_limit', token, signal),
  ]);

  const ownerId = owner?.owner_business_info?.id;
  const healthId = status?.health_status?.entities?.find((entity) => entity.entity_type === 'BUSINESS')?.id;
  // Conflicting ownership data cannot verify an independent quota.
  const id = ownerId && healthId && ownerId !== healthId ? null : (ownerId ?? healthId);
  const limit = parseMessagingLimit(status?.whatsapp_business_manager_messaging_limit)
    ?? parseMessagingLimit(phone?.whatsapp_business_manager_messaging_limit);
  return {
    portfolioId: typeof id === 'string' && /^\d+$/.test(id) ? id : null,
    metaCap: limit?.kind === 'tier' ? Math.min(limit.perDay, 1_000_000) : limit?.kind === 'unlimited' ? 1_000_000 : null,
    wabaName: owner?.name ?? status?.name ?? null,
  };
}

export async function refreshWhatsAppPortfolioQuotas(db: SupabaseClient) {
  const { data, error } = await db.rpc('get_whatsapp_portfolio_configs_due');
  if (error) throw new Error('Could not read WhatsApp portfolio configuration');
  const due = (data ?? []) as Config[];
  if (due.length === 0) return;

  const signal = AbortSignal.timeout(5_000);
  // A shared timeout keeps discovery within the scheduled worker's budget.
  await Promise.all(due.map(async (config) => {
    const result = await readWhatsAppPortfolioQuota(config, signal).catch(() => null);
    const { error } = await db.rpc('record_whatsapp_portfolio_quota', {
      p_account_id: config.account_id, p_phone_number_id: config.phone_number_id, p_waba_id: config.waba_id,
      p_portfolio_id: result?.portfolioId ?? null,
      p_meta_cap: result?.metaCap ?? null,
      p_waba_name: result?.wabaName ?? null,
    });
    if (error) console.error('[broadcast worker] Could not save WhatsApp portfolio policy', error.code);
  }));
}
