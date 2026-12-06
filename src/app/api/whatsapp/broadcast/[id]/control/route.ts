import { NextResponse } from 'next/server';

import { isUuid } from '@/lib/api/v1/pagination';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseServiceRole } from '@/lib/supabase/admin';
import { isBroadcastDeliveryAction, performBroadcastDeliveryAction } from '@/lib/whatsapp/broadcast-delivery-control';

export const maxDuration = 60;

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'Invalid broadcast ID' }, { status: 400 });
    const body = await request.json().catch(() => null);
    const action = body?.action;
    if (!isBroadcastDeliveryAction(action)) {
      return NextResponse.json({ error: 'Unknown broadcast action' }, { status: 400 });
    }

    return await performBroadcastDeliveryAction({
      admin: supabaseServiceRole(), writer: supabase, accountId, broadcastId: id, action,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
