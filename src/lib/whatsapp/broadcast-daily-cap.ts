import type { SupabaseClient } from '@supabase/supabase-js';

const DEFAULT_DAILY_CAP = 240;
const MAX_UNVERIFIED_DAILY_CAP = 250;

export function getDailyMessageCap(): number {
  const configured = Number(process.env.DAILY_MESSAGE_CAP);
  if (!Number.isInteger(configured) || configured < 1) return DEFAULT_DAILY_CAP;
  return Math.min(configured, MAX_UNVERIFIED_DAILY_CAP);
}

export interface WhatsAppDailyUsage {
  used: number;
  cap: number;
  remaining: number;
  verified: boolean;
  metaCap: number | null;
}

export interface WhatsAppDailyUsageSnapshot extends WhatsAppDailyUsage {
  nextSlotAt: string | null;
}

function parseQuotaRow(quota: Record<string, unknown> | undefined): WhatsAppDailyUsage {
  if (
    !quota ||
    ![quota.used, quota.cap, quota.remaining].every((value) => Number.isInteger(value) && Number(value) >= 0)
  ) {
    throw new Error('WhatsApp daily usage lookup returned an invalid count');
  }
  return {
    used: Number(quota.used),
    cap: Number(quota.cap),
    remaining: Number(quota.remaining),
    verified: quota.verified === true,
    metaCap: typeof quota.meta_cap === 'number' ? quota.meta_cap : null,
  };
}

export async function getWhatsAppDailyUsage(db: SupabaseClient, accountId: string): Promise<WhatsAppDailyUsage> {
  const { data, error } = await db.rpc('get_whatsapp_portfolio_quota', {
    p_account_id: accountId, p_default_cap: getDailyMessageCap(),
  });
  if (error)
    throw new Error(`WhatsApp daily usage lookup failed: ${error.message}`);
  return parseQuotaRow(data?.[0]);
}

/**
 * Like getWhatsAppDailyUsage, but also reads `next_slot_at` when the rolling
 * 24-hour cap is reached. Falls back cleanly if the snapshot RPC migration has
 * not been applied yet on a database.
 */
export async function getWhatsAppDailyUsageSnapshot(
  db: SupabaseClient,
  accountId: string,
): Promise<WhatsAppDailyUsageSnapshot> {
  const { data, error } = await db.rpc('get_whatsapp_portfolio_quota_snapshot', {
    p_account_id: accountId,
    p_default_cap: getDailyMessageCap(),
    p_include_next_slot: true,
  });
  if (error) {
    if (error.code === 'PGRST202' || error.code === '42883') {
      const usage = await getWhatsAppDailyUsage(db, accountId);
      return { ...usage, nextSlotAt: null };
    }
    throw new Error(`WhatsApp daily usage lookup failed: ${error.message}`);
  }
  const row = data?.[0] as Record<string, unknown> | undefined;
  return {
    ...parseQuotaRow(row),
    nextSlotAt: typeof row?.next_slot_at === 'string' ? row.next_slot_at : null,
  };
}
