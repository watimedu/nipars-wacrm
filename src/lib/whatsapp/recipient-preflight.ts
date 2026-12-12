import type { SupabaseClient } from '@supabase/supabase-js';
import { UNDELIVERABLE_CODE } from './meta-error-explain';

export type Reachability = 'verified' | 'unverified' | 'undeliverable';

export const RECIPIENT_PREFLIGHT_MESSAGES = {
  unverified: 'Not sent: no confirmed WhatsApp delivery or incoming message for this contact. Ask them to message your business number first.',
  undeliverable: 'Not sent: Meta previously could not deliver to this contact. Ask them to message your business number before trying again.',
} as const;

export function isUndeliverableSend(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === UNDELIVERABLE_CODE;
}

/** A synchronous rejection has no message ID for a status webhook to update. */
export async function sendWithFailureRecord<T>(
  db: SupabaseClient,
  conversationId: string,
  senderType: 'agent' | 'bot',
  send: () => Promise<T>,
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (isUndeliverableSend(error)) {
      try {
        const { error: insertError } = await db.from('messages').insert({
          conversation_id: conversationId,
          sender_type: senderType,
          content_type: 'text',
          status: 'failed',
          error_code: UNDELIVERABLE_CODE,
          error_title: 'Message undeliverable',
        });
        if (insertError) throw insertError;
      } catch {
        console.error('[whatsapp] could not record rejected send');
      }
    }
    throw error;
  }
}

interface History {
  id: string;
  conversations: {
    last_inbound_at: string | null;
    delivered: { created_at: string }[];
    undeliverable: { created_at: string }[];
  }[];
  campaign_deliveries: { sent_at: string }[];
  campaign_failures: { queue_error_at: string | null; created_at: string }[];
}

function timestamp(value?: string | null): number {
  if (!value) return -Infinity;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : -Infinity;
}

function reachability(history: History): Reachability {
  const conversation = history.conversations[0];
  const inboundAt = timestamp(conversation?.last_inbound_at);
  const lastCampaignFailure = history.campaign_failures[0];
  const failedAt = Math.max(
    timestamp(conversation?.undeliverable[0]?.created_at),
    timestamp(lastCampaignFailure?.queue_error_at ?? lastCampaignFailure?.created_at),
  );

  // A later successful inbound proves the contact can reach the business again.
  // An outbound 'sent' acknowledgement alone is never delivery evidence.
  if (inboundAt > failedAt) return 'verified';
  if (Number.isFinite(failedAt)) return 'undeliverable';
  return conversation?.delivered.length || history.campaign_deliveries.length ? 'verified' : 'unverified';
}

/** One bounded history lookup per batch, using records already reported to the CRM. */
export async function loadRecipientReachability(
  db: SupabaseClient,
  accountId: string,
  contactIds: readonly string[],
): Promise<ReadonlyMap<string, Reachability>> {
  if (contactIds.length === 0) return new Map();
  const { data, error } = await db.from('contacts').select(`
    id,
    conversations(last_inbound_at, delivered:messages(created_at), undeliverable:messages(created_at)),
    campaign_deliveries:broadcast_recipients(sent_at, broadcasts!inner(account_id)),
    campaign_failures:broadcast_recipients(queue_error_at, created_at, broadcasts!inner(account_id))
  `)
    .eq('account_id', accountId)
    .in('id', [...new Set(contactIds)])
    .eq('conversations.account_id', accountId)
    .in('conversations.delivered.status', ['delivered', 'read'])
    .in('conversations.delivered.sender_type', ['agent', 'bot'])
    .not('conversations.delivered.message_id', 'is', null)
    .limit(1, { referencedTable: 'conversations.delivered' })
    .eq('conversations.undeliverable.status', 'failed')
    .eq('conversations.undeliverable.error_code', UNDELIVERABLE_CODE)
    .order('created_at', { referencedTable: 'conversations.undeliverable', ascending: false })
    .limit(1, { referencedTable: 'conversations.undeliverable' })
    .eq('campaign_deliveries.broadcasts.account_id', accountId)
    .in('campaign_deliveries.status', ['delivered', 'read', 'replied'])
    .not('campaign_deliveries.sent_at', 'is', null)
    .limit(1, { referencedTable: 'campaign_deliveries' })
    .eq('campaign_failures.broadcasts.account_id', accountId)
    .eq('campaign_failures.queue_undeliverable', true)
    .order('queue_error_at', { referencedTable: 'campaign_failures', ascending: false, nullsFirst: false })
    .order('created_at', { referencedTable: 'campaign_failures', ascending: false })
    .limit(1, { referencedTable: 'campaign_failures' });
  if (error) throw new Error(`WhatsApp recipient history lookup failed: ${error.message}`);
  return new Map(((data ?? []) as History[]).map((history) => [history.id, reachability(history)]));
}
