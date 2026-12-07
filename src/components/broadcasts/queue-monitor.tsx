'use client';

import { useEffect, useState } from 'react';
import { Radio } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { DeliveryQueueTabs } from '@/components/broadcasts/delivery-queue-tabs';
import type { DeliveryPlan } from '@/lib/whatsapp/delivery-plan';

interface QueueStatus {
  counts: Record<
    'sent' | 'pending' | 'processing' | 'failed' | 'skipped_opt_out',
    number
  >;
  isPaused: boolean;
  isDelayedByRateLimit: boolean;
  nextResumeAt: string | null;
  rateLimitCode: number | null;
  rateLimitedFailed: number;
  dailyUsage?: { used: number; cap: number; remaining: number; verified: boolean; metaCap: number | null };
  deliveryPlan: DeliveryPlan | null;
  recentErrors: {
    id: string;
    error_message: string;
    attempt_count: number;
    contact: { phone: string } | { phone: string }[] | null;
  }[];
}

interface QueueMonitorProps {
  broadcastId: string;
  active: boolean;
  busy: boolean;
  onRetryRateLimited?: () => void;
}

export function QueueMonitor({
  broadcastId,
  active,
  busy,
  onRetryRateLimited,
}: QueueMonitorProps) {
  const t = useTranslations('Broadcasts.queue');
  const format = useFormatter();
  const [status, setStatus] = useState<QueueStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshWhenVisible = false;

    async function refresh() {
      timer = undefined;
      if (document.visibilityState !== 'visible') {
        refreshWhenVisible = true;
        return;
      }
      refreshWhenVisible = false;
      let refreshAfterMs = 20_000;
      try {
        const query = new URLSearchParams({ broadcastId });
        const response = await fetch(`/api/queue-status?${query}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Queue status unavailable');
        const snapshot = (await response.json()) as QueueStatus;
        if (snapshot.isPaused || snapshot.isDelayedByRateLimit || snapshot.dailyUsage?.remaining === 0) {
          refreshAfterMs = 60_000;
        }
        if (!controller.signal.aborted) {
          setStatus(snapshot);
          setUnavailable(false);
        }
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
        refreshAfterMs = 60_000;
      } finally {
        if (active && !controller.signal.aborted)
          timer = setTimeout(() => void refresh(), refreshAfterMs);
      }
    }

    void refresh();
    function refreshOnShow() {
      if (document.visibilityState !== 'visible' || (timer === undefined && !refreshWhenVisible)) return;
      clearTimeout(timer);
      void refresh();
    }
    document.addEventListener('visibilitychange', refreshOnShow);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshOnShow);
    };
  }, [broadcastId, active]);

  const retryTime = status?.nextResumeAt
    ? format.dateTime(new Date(status.nextResumeAt), {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : null;
  const cooldown = status?.isDelayedByRateLimit && retryTime;
  const dailyUsage = status?.dailyUsage;
  const plan = status?.deliveryPlan;

  return (
    <section
      aria-label={t('title')}
      className="border-border bg-card space-y-4 rounded-xl border p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-foreground text-sm font-semibold">{t('title')}</h2>
        {dailyUsage && (
          <span className="rounded-full border border-indigo-500/25 bg-indigo-500/10 px-2.5 py-1 text-xs font-medium text-indigo-700 dark:text-indigo-300">
            {dailyUsage.verified
              ? t('dailyQuota', { used: dailyUsage.used, remaining: dailyUsage.remaining })
              : t('dailyUsageUnverified', { used: dailyUsage.used })}
          </span>
        )}
        {onRetryRateLimited && !!status?.rateLimitedFailed && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={onRetryRateLimited}
          >
            {t('retryRateLimited', { count: status.rateLimitedFailed })}
          </Button>
        )}
      </div>

      {unavailable && (
        <p role="status" className="text-muted-foreground text-sm">
          {t('unavailable')}
        </p>
      )}
      {!status && !unavailable && (
        <p className="text-muted-foreground text-sm">{t('loading')}</p>
      )}
      {status && (
        <DeliveryQueueTabs queues={plan ? [{ id: broadcastId, plan }] : []}>
          <div className="space-y-4">
            {dailyUsage && (!dailyUsage.verified || dailyUsage.metaCap === null) && (
              <p className="text-muted-foreground text-xs">{t('quotaVerificationPending')}</p>
            )}
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {(
                [
                  'sendingNow',
                  'pending',
                  'sent',
                  'failed',
                  'skipped_opt_out',
                ] as const
              ).map((key) => {
                const count = key === 'sendingNow' ? plan?.sendingNow
                  : key === 'pending' ? (plan?.pending ?? status.counts.pending) : status.counts[key];
                return (
                  <div key={key} className={`rounded-lg p-3 ${key === 'sendingNow' ? 'bg-primary/10' : 'bg-muted'}`}>
                    <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      {key === 'sendingNow' && <Radio aria-hidden="true" className="size-3.5 shrink-0 text-primary" />}
                      {t(key)}
                    </dt>
                    <dd className="text-xl font-semibold tabular-nums text-foreground">{count === undefined ? '—' : format.number(count)}</dd>
                  </div>
                );
              })}
            </dl>
            {status.isPaused ? (
              <p role="status" className="text-muted-foreground text-sm">
                {t('paused')}
              </p>
            ) : cooldown ? (
              <p
                role="status"
                className="text-sm text-amber-700 dark:text-amber-300"
              >
                {t('cooldown', {
                  date: retryTime,
                  code: status.rateLimitCode ?? '—',
                })}
              </p>
            ) : dailyUsage?.remaining === 0 && status.counts.pending > 0 ? (
              <p role="status" className="text-muted-foreground text-sm">
                {t('dailyQuotaReached')}
              </p>
            ) : retryTime ? (
              <p className="text-muted-foreground text-sm">
                {t('nextRetry', { date: retryTime })}
              </p>
            ) : null}
            {status.recentErrors.length > 0 && (
              <details className="border-border rounded-lg border p-3">
                <summary className="cursor-pointer text-sm font-medium">
                  {t('errors')}
                </summary>
                <ul className="divide-border mt-2 divide-y">
                  {status.recentErrors.map((row) => {
                    const contact = Array.isArray(row.contact)
                      ? row.contact[0]
                      : row.contact;
                    return (
                      <li
                        key={row.id}
                        className="text-muted-foreground py-2 text-xs"
                      >
                        {contact?.phone && (
                          <span className="text-foreground font-medium">
                            {contact.phone}
                            {' · '}
                          </span>
                        )}
                        {row.error_message}
                      </li>
                    );
                  })}
                </ul>
              </details>
            )}
          </div>
        </DeliveryQueueTabs>
      )}
    </section>
  );
}
