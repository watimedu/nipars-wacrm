// ============================================================
// GET /api/broadcasts/worker — broadcast queue tick (contract req. 4).
//
// Called every minute by the host's scheduler. Self-hosted/Coolify callers
// use the shared `x-cron-secret` header; Vercel Cron sends its standard
// `Authorization: Bearer <CRON_SECRET>` header. A read-only plan detects
// schedule changes even when the queue is asleep. Portfolio verification
// resumes in the 30-minute lead window, and only due work takes a lease.
//
// Not under /api/whatsapp/ on purpose: the middleware 401s anonymous
// requests there, and this caller authenticates with the cron secret.
// ============================================================

import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import { supabaseServiceRole } from '@/lib/supabase/admin';
import { verifyGithubActionsToken } from '@/lib/github-actions-oidc';
import { isSendingPaused, loadBroadcastWorkerPlan, runQueueTick } from '@/lib/whatsapp/broadcast-queue';
import { getWhatsAppDailyUsage } from '@/lib/whatsapp/broadcast-daily-cap';
import { refreshWhatsAppPortfolioQuotas } from '@/lib/whatsapp/portfolio-quota-sync';
import { pruneExpiredPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';

export const maxDuration = 120;
const TICK_BUDGET_MS = 50_000;

function secretMatches(supplied: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const got = Buffer.from(supplied);
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function authorized(request: Request): Promise<boolean | null> {
  const selfHostedSecret = process.env.AUTOMATION_CRON_SECRET;
  const vercelSecret = process.env.CRON_SECRET;
  const customHeader = request.headers.get('x-cron-secret') ?? '';
  const authorization = request.headers.get('authorization') ?? '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';

  if (
    secretMatches(customHeader, selfHostedSecret) ||
    secretMatches(bearer, vercelSecret)
  ) return true;
  if (bearer && await verifyGithubActionsToken(bearer)) return true;
  return selfHostedSecret || vercelSecret || bearer ? false : null;
}

export async function GET(request: Request) {
  const ok = await authorized(request);
  if (ok === null) return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  if (!ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const db = supabaseServiceRole();
    const startedAt = new Date();
    const deadline = startedAt.getTime() + TICK_BUDGET_MS;
    // Pending status cleanup runs independently of the delivery schedule.
    const cleanup = startedAt.getUTCMinutes() === 0 ? pruneExpiredPendingMessageStatuses(db) : undefined;
    const plan = isSendingPaused() ? null : await loadBroadcastWorkerPlan(db);
    const wakeAt = plan?.wakeAt ?? null;
    const nextWorkAt = plan?.nextWorkAt ?? null;
    const queueState = !plan ? 'paused'
      : plan.broadcastIds.length > 0 || plan.wakeAt === undefined ? 'active'
      : wakeAt && Date.parse(wakeAt) <= Date.now() ? 'warming_up'
      : 'sleeping';
    if (queueState === 'active' || queueState === 'warming_up') {
      await refreshWhatsAppPortfolioQuotas(db).catch(() => {
        console.error('[broadcast worker] WhatsApp portfolio verification failed');
      });
    }
    const [{ results, blockedQuotas }] = await Promise.all([
      plan && queueState === 'active'
        ? runQueueTick(db, deadline, { plan })
        : { results: [], blockedQuotas: plan?.blockedQuotas ?? [] },
      cleanup,
    ]);
    const worked = results.filter((r) => !r.skipped);
    const activeAccounts = [...new Set(worked.flatMap((r) => r.accountId && r.remaining > 0 ? [r.accountId] : []))];
    const quotas = [
      ...blockedQuotas.filter((quota) => !activeAccounts.includes(quota.accountId)),
      ...await Promise.all(activeAccounts.map((id) => getWhatsAppDailyUsage(db, id))),
    ];
    const dailyCapReached = quotas.length > 0 && quotas.every((quota) => quota.remaining === 0);
    const claimedWork = worked.some((r) => r.claimed > 0);
    return NextResponse.json({
      queueState,
      nextWorkAt,
      wakeAt,
      broadcasts: results.length,
      sent: worked.reduce((n, r) => n + r.sent, 0),
      failed: worked.reduce((n, r) => n + r.failed, 0),
      retrying: worked.reduce((n, r) => n + r.retrying, 0),
      recoveredInterrupted: worked.reduce((n, r) => n + r.recoveredInterrupted, 0),
      dailyCapReached,
      ...(quotas.length === 1 ? { used24h: quotas[0].used, dailyCap: quotas[0].cap } : {}),
      ...(!claimedWork ? {
        message: dailyCapReached
          ? 'The active WhatsApp businesses have reached their rolling limits. Queued messages will resume as slots open.'
          : 'No messages were claimed this tick.',
      } : {}),
      results,
    });
  } catch (err) {
    console.error('[broadcasts/worker] tick failed:', err);
    return NextResponse.json({ error: 'tick failed' }, { status: 500 });
  }
}
