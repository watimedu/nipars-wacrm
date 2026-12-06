import type { SupabaseClient } from '@supabase/supabase-js';

const DEFAULT_DAILY_CAP = 240;
const MAX_UNVERIFIED_DAILY_CAP = 250;

export function getDailyMessageCap(): number {
  const configured = Number(process.env.DAILY_MESSAGE_CAP);
  if (!Number.isInteger(configured) || configured < 1) return DEFAULT_DAILY_CAP;
  return Math.min(configured, MAX_UNVERIFIED_DAILY_CAP);
}

export async function getWhatsAppDailyUsage(db: SupabaseClient, accountId: string) {
  const { data, error } = await db.rpc('get_whatsapp_portfolio_quota', {
    p_account_id: accountId, p_default_cap: getDailyMessageCap(),
  });
  if (error)
    throw new Error(`WhatsApp daily usage lookup failed: ${error.message}`);
  const quota = data?.[0];
  if (!quota || ![quota.used, quota.cap, quota.remaining].every((value) => Number.isInteger(value) && value >= 0)) {
    throw new Error('WhatsApp daily usage lookup returned an invalid count');
  }
  return {
    used: Number(quota.used), cap: Number(quota.cap), remaining: Number(quota.remaining),
    verified: quota.verified === true, metaCap: typeof quota.meta_cap === 'number' ? quota.meta_cap : null,
  };
}
