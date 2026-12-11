import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseServiceRole } from '@/lib/supabase/admin';
import { isSendingPaused } from '@/lib/whatsapp/broadcast-queue';
import { getWhatsAppDailyUsageSnapshot } from '@/lib/whatsapp/broadcast-daily-cap';
import { loadDeliveryPlans } from '@/lib/whatsapp/delivery-forecast';
import { EMPTY_DELIVERY_PLAN } from '@/lib/whatsapp/delivery-plan';
import { computeQueueSchedule } from '@/lib/whatsapp/queue-schedule';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getOutboundQualityHold, type QualityHold } from '@/lib/whatsapp/outbound-quality';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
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
      .select('id, status, scheduled_at, sent_count, failed_count, template_name, template_language')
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
      getWhatsAppDailyUsageSnapshot(admin, accountId),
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

    const nowMs = Date.parse(now);
    const skippedCount = skipped.count ?? 0;
    const cancelled = campaign.status === 'cancelled';
    const paused = campaign.status === 'paused';
    const pendingCount = cancelled ? 0 : (pending.count ?? 0);
    const processingCount = cancelled ? 0 : (processing.count ?? 0);
    const rateLimitedFailedCount = cancelled || paused ? 0 : (rateLimitedFailed.count ?? 0);
    const cooldown =
      !cancelled && !paused && (pendingCount > 0 || rateLimitedFailedCount > 0)
        ? (sender.data?.cooldown_until ?? null)
        : null;
    const earliestPending = cancelled || paused ? null : delayed.data?.next_retry_at;
    const deliveryPlan = deliveryPlans ? (deliveryPlans.campaigns.get(id) ?? EMPTY_DELIVERY_PLAN) : null;
    const forecastNextStartAt =
      deliveryPlan?.days.find((day) => Date.parse(day.startsAt) > nowMs)?.startsAt ?? null;
    const globallyPaused = isSendingPaused();
    const scheduleInput = {
      nowMs,
      campaignStatus: campaign.status,
      scheduledAt: campaign.scheduled_at,
      pendingCount,
      processingCount,
      isGloballyPaused: globallyPaused,
      cooldownUntil: cooldown,
      nextRetryAt: earliestPending ?? null,
      dailyRemaining: dailyUsage.remaining,
      nextSlotAt: dailyUsage.nextSlotAt,
      forecastNextStartAt,
    };
    let schedule = computeQueueSchedule(scheduleInput);
    let qualityHold: QualityHold | null = null;
    if (pendingCount > 0 && (campaign.status === 'sending' || campaign.status === 'scheduled') &&
        (schedule.queueState === 'active' || schedule.queueState === 'warming_up')) {
      const [{ data: config }, template] = await Promise.all([
        admin.from('whatsapp_config').select('phone_number_id, access_token').eq('account_id', accountId).maybeSingle(),
        resolveTemplateRow(supabase, accountId, campaign.template_name, campaign.template_language, { loadHeaderMedia: false }),
      ]);
      try {
        qualityHold = config
          ? await getOutboundQualityHold(config.phone_number_id, decrypt(config.access_token), template.row, true)
          : 'phone_unverified';
      } catch {
        qualityHold = 'phone_unverified';
      }
      if (qualityHold) schedule = computeQueueSchedule({ ...scheduleInput, isQualityHeld: true });
    }
    const { nextSlotAt: _nextSlotAt, ...publicDailyUsage } = dailyUsage;
    void _nextSlotAt;
    return NextResponse.json(
      {
        counts: {
          sent: campaign.sent_count,
          pending: pendingCount,
          processing: processingCount,
          failed: Math.max(0, campaign.failed_count - skippedCount),
          skipped_opt_out: skippedCount,
        },
        isPaused: globallyPaused || paused || qualityHold !== null,
        isDelayedByRateLimit: Boolean(cooldown),
        queueState: schedule.queueState,
        pauseReason: schedule.pauseReason,
        qualityHold,
        wakeAt: schedule.wakeAt,
        nextResumeAt: schedule.nextResumeAt,
        canSendNow: schedule.canSendNow,
        rateLimitCode: cooldown ? (sender.data?.rate_limit_code ?? null) : null,
        rateLimitedFailed: rateLimitedFailedCount,
        dailyUsage: publicDailyUsage,
        deliveryPlan,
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
