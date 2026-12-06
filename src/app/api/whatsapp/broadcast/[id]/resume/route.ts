// Requeue failed recipients or nudge pending work through the regular
// worker so the same consent checks and cooldowns apply on retry.

import { NextResponse, after } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import {
  claimBroadcastDelivery,
  planBroadcastResume,
  releaseBroadcastDelivery,
  RESUME_SCOPES,
  type ResumeScope,
} from '@/lib/whatsapp/broadcast-resume';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import { startQueuePass } from '@/lib/whatsapp/start-broadcast-queue';

const t = getT('Api');

export const maxDuration = 60;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let claimedId: string | null = null;

  try {
    // Same gate as the batch send endpoint: running a broadcast is a
    // write, and viewers are read-only. Resuming is no different — it
    // puts real messages on real phones.
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `broadcast-resume:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const scope: ResumeScope = RESUME_SCOPES.includes(body?.scope)
      ? body.scope
      : 'pending';

    const { data: campaign, error: campaignError } = await supabase.from('broadcasts')
      .select('status').eq('account_id', accountId).eq('id', id).maybeSingle();
    if (campaignError) throw campaignError;
    if (!campaign) return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    if (campaign.status === 'draft' || campaign.status === 'scheduled') {
      return NextResponse.json({ error: 'The campaign has not started' }, { status: 409 });
    }
    if (campaign.status === 'paused' || campaign.status === 'cancelled') {
      return NextResponse.json({ error: 'Sending is stopped for this broadcast' }, { status: 409 });
    }

    // Claim BEFORE planning. Two clicks on Resume, or a click while an
    // earlier pass is still running, would otherwise both build a plan
    // from the same 'pending' rows and message everyone twice — and a
    // WhatsApp message cannot be recalled. The claim is one conditional
    // UPDATE, so exactly one caller wins.
    const claimed = await claimBroadcastDelivery(supabase, accountId, id);
    if (!claimed) {
      return NextResponse.json(
        {
          error:
            t('broadcast.alreadyRunning'),
        },
        { status: 409 }
      );
    }
    claimedId = id;

    const { plan, remaining, unsendable } = await planBroadcastResume(
      supabase,
      accountId,
      id,
      scope
    );

    const admin = supabaseAdmin();
    const { data: requeued, error: requeueError } = await admin.rpc('requeue_broadcast_recipients', {
      p_account_id: accountId,
      p_broadcast_id: id,
      p_recipient_ids: plan.planned.map((row) => row.recipientRowId),
      p_rate_limited_only: scope === 'rate_limited',
    });
    if (requeueError) throw requeueError;
    await releaseBroadcastDelivery(admin, id);
    claimedId = null;
    after(() => startQueuePass(admin, id));

    return NextResponse.json(
      {
        success: true,
        broadcast_id: id,
        scope,
        resuming: scope === 'failed' || scope === 'rate_limited' ? requeued : plan.planned.length,
        // > 0 when the backlog exceeded one pass's cap; the UI offers
        // Resume again rather than silently dropping them.
        remaining,
        // Recipients stamped failed up front for want of a phone number.
        unsendable,
      },
      { status: 202 }
    );
  } catch (error) {
    // Planning failed after the claim — release it, or the campaign is
    // locked out of resuming until the staleness window expires.
    if (claimedId) {
      await releaseBroadcastDelivery(supabaseAdmin(), claimedId).catch(() => {});
    }
    if (error instanceof BroadcastError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    console.error('Error in broadcast resume POST:', error);
    return toErrorResponse(error);
  }
}
