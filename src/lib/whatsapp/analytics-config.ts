import { supabaseServiceRole } from '@/lib/supabase/admin'

export async function loadWhatsAppAnalyticsConfig(accountId: string) {
  const { data, error } = await supabaseServiceRole()
    .from('whatsapp_config')
    .select('phone_number_id, waba_id, access_token')
    .eq('account_id', accountId)
    .eq('status', 'connected')
    .maybeSingle()
  if (error) throw error
  return data as { phone_number_id: string; waba_id: string | null; access_token: string } | null
}
