import { after, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { startQueuePass } from '@/lib/whatsapp/start-broadcast-queue';

export type BroadcastDeliveryAction = 'pause' | 'resume' | 'cancel' | 'delete';

export function isBroadcastDeliveryAction(action: unknown): action is BroadcastDeliveryAction {
  return action === 'pause' || action === 'resume' || action === 'cancel' || action === 'delete';
}

export async function performBroadcastDeliveryAction({
  admin, writer, accountId, broadcastId, action,
}: {
  admin: SupabaseClient;
  writer: SupabaseClient;
  accountId: string;
  broadcastId: string;
  action: BroadcastDeliveryAction;
}) {
  const { data: state, error } = await admin.rpc('control_broadcast_delivery', {
    p_account_id: accountId, p_broadcast_id: broadcastId, p_action: action,
  });
  if (error) throw error;
  if (state === 'not_found') return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
  if (state === 'invalid_status') {
    return NextResponse.json({ error: 'This action is unavailable for the current broadcast status' }, { status: 409 });
  }

  if (action === 'delete') {
    // Commit the stop first so no further sends can start during deletion.
    const { data, error: deleteError } = await writer.from('broadcasts').delete()
      .eq('id', broadcastId).eq('account_id', accountId).eq('status', 'cancelled').select('id');
    if (deleteError) throw deleteError;
    if (!data?.length) return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    return NextResponse.json({ deleted: true });
  }

  if (action === 'resume') after(() => startQueuePass(admin, broadcastId));
  return NextResponse.json({ status: state });
}
