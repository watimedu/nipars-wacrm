import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseServiceRole } from '@/lib/supabase/admin';
import { isSendingPaused } from '@/lib/whatsapp/broadcast-queue';
import { getWhatsAppDailyUsage } from '@/lib/whatsapp/broadcast-daily-cap';
import { loadDeliveryPlans } from '@/lib/whatsapp/delivery-forecast';
import { EMPTY_DELIVERY_PLAN } from '@/lib/whatsapp/delivery-plan';
import { POST as nudgeQueue } from '@/app/api/whatsapp/broadcast/[id]/queue/route';
import { POST as retryQueue } from '@/app/api/whatsapp/broadcast/[id]/resume/route';

export const maxDuration = 60;

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('viewer');
    const id = new URL(request.url).searchParams.get('broadcastId');
    if (!id)
      return NextResponse.json(
        { error: 'broadcastId is required' },
        { status: 400 }
      );

    const { data: campaign, error } = await supabase
      .from('broadcasts')
      .select('id, status, scheduled_at, sent_count, failed_count')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) throw error;
    if (!campaign)
      return NextResponse.json(
        { error: 'Broadcast not found' },
        { status: 404 }
      );

    const countRows = () =>
      supabase
        .from('broadcast_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('broadcast_id', id);
    const now = new Date().toISOString();
    const admin = supabaseServiceRole();
    const queueCount = () =>
      admin
        .from('whatsapp_message_queue')
        .select('id', { count: 'exact', head: true })
        .eq('broadcast_id', id)
        .eq('account_id', accountId);
    const [
      pending,
      processing,
      skipped,
      rateLimitedFailed,
      delayed,
      recent,
      sender,
      dailyUsage,
      deliveryPlans,
    ] = await Promise.all([
      queueCount().eq('status', 'pending'),
      queueCount().eq('status', 'processing'),
      countRows().eq('status', 'failed').eq('queue_skipped_opt_out', true),
      countRows().eq('status', 'failed').eq('queue_rate_limited', true),
      admin
        .from('whatsapp_message_queue')
        .select('next_retry_at')
        .eq('broadcast_id', id)
        .eq('account_id', accountId)
        .eq('status', 'pending')
        .order('next_retry_at')
        .limit(1)
        .maybeSingle(),
      supabase
        .from('broadcast_recipients')
        .select(
          'id, status, error_message, attempt_count, queue_error_at, contact:contacts(phone)'
        )
        .eq('broadcast_id', id)
        .in('status', ['pending', 'failed'])
        .not('error_message', 'is', null)
        .order('queue_error_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(10),
      admin
        .from('broadcast_queue_senders')
        .select('cooldown_until, rate_limit_code')
        .eq('account_id', accountId)
        .gt('cooldown_until', now)
        .maybeSingle(),
      getWhatsAppDailyUsage(admin, accountId),
      loadDeliveryPlans(admin).catch(() => null),
    ]);
    for (const result of [
      pending,
      processing,
      skipped,
      rateLimitedFailed,
      delayed,
      recent,
      sender,
    ]) {
      if (result.error) throw result.error;
    }

    const skippedCount = skipped.count ?? 0;
    const cancelled = campaign.status === 'cancelled';
    const paused = campaign.status === 'paused';
    const pendingCount = cancelled ? 0 : (pending.count ?? 0);
    const rateLimitedFailedCount = cancelled || paused ? 0 : (rateLimitedFailed.count ?? 0);
    const cooldown =
      !paused && (pendingCount > 0 || rateLimitedFailedCount > 0)
        ? (sender.data?.cooldown_until ?? null)
        : null;
    const earliestPending = cancelled || paused ? null : delayed.data?.next_retry_at;
    const nextRetry =
      earliestPending && Date.parse(earliestPending) > Date.parse(now)
        ? earliestPending
        : null;
    const nextResumeAt =
      cooldown && nextRetry
        ? Date.parse(cooldown) > Date.parse(nextRetry)
          ? cooldown
          : nextRetry
        : (cooldown ?? nextRetry);
    return NextResponse.json(
      {
        counts: {
          sent: campaign.sent_count,
          pending: pendingCount,
          processing: cancelled ? 0 : (processing.count ?? 0),
          failed: Math.max(0, campaign.failed_count - skippedCount),
          skipped_opt_out: skippedCount,
        },
        isPaused: isSendingPaused() || paused,
        isDelayedByRateLimit: Boolean(cooldown),
        nextResumeAt,
        rateLimitCode: cooldown ? (sender.data?.rate_limit_code ?? null) : null,
        rateLimitedFailed: rateLimitedFailedCount,
        dailyUsage,
        deliveryPlan: deliveryPlans ? (deliveryPlans.campaigns.get(id) ?? EMPTY_DELIVERY_PLAN) : null,
        recentErrors: recent.data ?? [],
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  if (typeof body?.broadcastId !== 'string') {
    return NextResponse.json(
      { error: 'broadcastId is required' },
      { status: 400 }
    );
  }
  const context = { params: Promise.resolve({ id: body.broadcastId }) };
  if (body.action === 'resume')
    return nudgeQueue(new Request(request.url, { method: 'POST' }), context);
  if (body.action === 'retry_rate_limited_failed') {
    return retryQueue(
      new Request(request.url, {
        method: 'POST',
        body: JSON.stringify({ scope: 'rate_limited' }),
      }),
      context
    );
  }
  return NextResponse.json({ error: 'Unknown queue action' }, { status: 400 });
}
