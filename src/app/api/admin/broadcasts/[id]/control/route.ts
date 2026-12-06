import { NextResponse } from 'next/server';

import { normalizeCollegeStatus } from '@/lib/admin/college-status';
import { isUuid } from '@/lib/api/v1/pagination';
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { requirePlatformAdmin } from '@/lib/auth/platform-admin';
import { getT } from '@/lib/i18n/translate';
import { isBroadcastDeliveryAction, performBroadcastDeliveryAction } from '@/lib/whatsapp/broadcast-delivery-control';

const t = getT('LibErrors.auth');
export const maxDuration = 60;

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    if (request.headers.get('x-requested-with') !== 'StudyPak') throw new ForbiddenError();
    const { admin, userId } = await requirePlatformAdmin();
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'Invalid broadcast ID' }, { status: 400 });
    const body = await request.json().catch(() => null);
    const action = body?.action;
    if (!isBroadcastDeliveryAction(action)) {
      return NextResponse.json({ error: 'Unknown broadcast action' }, { status: 400 });
    }

    const { data: campaign, error } = await admin.from('broadcasts')
      .select('account_id').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!campaign) return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });

    if (action === 'resume') {
      const { data: account, error: accountError } = await admin.from('accounts')
        .select('status').eq('id', campaign.account_id).maybeSingle();
      if (accountError) throw accountError;
      if (!account) return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
      const status = normalizeCollegeStatus(account.status);
      if (status === 'pending') throw new ForbiddenError(t('accountPending'));
      if (status === 'suspended') throw new ForbiddenError(t('accountSuspended'));
    }

    const response = await performBroadcastDeliveryAction({
      admin, writer: admin, accountId: campaign.account_id, broadcastId: id, action,
    });
    if (response.ok) console.info('[admin/broadcasts] delivery control', { userId, broadcastId: id, action });
    return response;
  } catch (error) {
    return toErrorResponse(error);
  }
}
