'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { Broadcast, BroadcastRecipient, RecipientStatus } from '@/types';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  ArrowLeft,
  Loader2,
  Users,
  Send,
  CheckCheck,
  Eye,
  AlertCircle,
  MessageCircle,
  Filter,
  Download,
  ChevronDown,
  Trash2,
  PlayCircle,
  Pause,
  RotateCcw,
  Clock,
  XCircle,
} from 'lucide-react';
import { Input } from '@/components/ui/input';
import { SCHEDULE_MIN_LEAD_MS, checkScheduledAt } from '@/lib/broadcast-schedule';
import { QueueMonitor, type QueueStatus } from '@/components/broadcasts/queue-monitor';
import { WORKER_WAKE_LEAD_MS } from '@/lib/whatsapp/queue-schedule';
import { useAuth } from '@/hooks/use-auth';

/** Local "YYYY-MM-DDTHH:mm" for a datetime-local input. */
function toLocalInputValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
import { toast } from 'sonner';
import {
  getBroadcastStatus,
  getRecipientStatus,
} from '@/lib/broadcast-status';
import { useFormatter, useTranslations } from 'next-intl';

interface StatCardProps {
  label: string;
  value: number;
  total: number;
  icon: React.ReactNode;
  color: string;
}

function StatCard({ label, value, total, icon, color }: StatCardProps) {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <div className={`flex h-8 w-8 items-center justify-center rounded-lg ${color}`}>
          {icon}
        </div>
        <span className="text-xs text-muted-foreground">{pct}%</span>
      </div>
      <p className="mt-3 text-2xl font-bold text-foreground">{value.toLocaleString()}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

interface FunnelStep {
  label: string;
  value: number;
  color: string;
}

/**
 * Pure-CSS funnel chart: decreasing-width rounded bars.
 * Width is relative to the largest step (typically Sent) so we
 * always render a full bar at the top and proportional tails.
 */
function FunnelChart({ steps }: { steps: FunnelStep[] }) {
  const t = useTranslations('Broadcasts.detail');
  const max = Math.max(...steps.map((s) => s.value), 1);
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <h3 className="mb-4 text-sm font-medium text-foreground">{t('funnel')}</h3>
      <div className="space-y-2">
        {steps.map((step) => {
          const pctOfMax = Math.max(5, Math.round((step.value / max) * 100));
          const pctOfSent =
            steps[0].value > 0
              ? Math.round((step.value / steps[0].value) * 100)
              : 0;
          return (
            <div key={step.label} className="flex items-center gap-3">
              <span className="w-20 shrink-0 text-xs text-muted-foreground">
                {step.label}
              </span>
              <div className="relative h-7 flex-1 rounded-full bg-muted">
                <div
                  className={`h-7 rounded-full ${step.color} transition-[width] duration-500`}
                  style={{ width: `${pctOfMax}%` }}
                />
                <span className="absolute inset-0 flex items-center px-3 text-xs font-medium text-foreground">
                  {step.value.toLocaleString()}
                  <span className="ml-2 text-muted-foreground/80">
                    ({pctOfSent}%)
                  </span>
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const RECIPIENT_STATUSES: readonly RecipientStatus[] = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
];

type DisplayRecipientStatus = RecipientStatus | 'cancelled';
type DeliveryAction = 'pause' | 'resume' | 'cancel' | 'delete';

function displayRecipientStatus(status: RecipientStatus, cancelled: boolean): DisplayRecipientStatus {
  return cancelled && status === 'pending' ? 'cancelled' : status;
}

function recipientBadge(status: DisplayRecipientStatus) {
  return status === 'cancelled' ? getBroadcastStatus(status) : getRecipientStatus(status);
}

/**
 * CSV export helper — RFC 4180 quoting. Quote every field so
 * commas/newlines/quotes round-trip cleanly.
 */
function toCsv(rows: string[][]): string {
  const escape = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return rows.map((r) => r.map(escape).join(',')).join('\n');
}

function downloadBlob(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

type RecipientListRow = Pick<BroadcastRecipient,
  'id' | 'status' | 'sent_at' | 'delivered_at' | 'read_at' | 'error_message' | 'queue_skipped_opt_out' | 'queue_undeliverable'
> & { contact: Pick<NonNullable<BroadcastRecipient['contact']>, 'name' | 'phone'> | null };

export default function BroadcastDetailPage() {
  const params = useParams();
  const router = useRouter();
  const t = useTranslations('Broadcasts.detail');
  const tStatus = useTranslations('Broadcasts.status');
  const tControl = useTranslations('Broadcasts.detail.controls');
  const tQueue = useTranslations('Broadcasts.queue');
  const format = useFormatter();
  const broadcastId = params.id as string;
  const { canSendMessages } = useAuth();

  const [broadcast, setBroadcast] = useState<Broadcast | null>(null);
  const [queueStatus, setQueueStatus] = useState<QueueStatus | null>(null);
  const [recipients, setRecipients] = useState<RecipientListRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<DisplayRecipientStatus | 'all'>(
    'all',
  );
  const [confirmAction, setConfirmAction] = useState<'cancel' | 'delete' | null>(null);
  const [controlBusy, setControlBusy] = useState<DeliveryAction | null>(null);
  const [resumingScope, setResumingScope] = useState<
    'pending' | 'failed' | 'rate_limited' | null
  >(null);
  // Scheduled campaign: which action is running, and the "change time"
  // editor (null when closed).
  const [scheduleBusy, setScheduleBusy] = useState<'reschedule' | 'send_now' | 'cancel' | null>(null);
  const [rescheduleValue, setRescheduleValue] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    try {
      const supabase = createClient();

      const { data: bc, error: bcError } = await supabase
        .from('broadcasts')
        .select('*')
        .eq('id', broadcastId)
        .single();

      if (bcError) throw bcError;
      setBroadcast(bc);

      // PostgREST caps a response at 1000 rows, so a large campaign's
      // delivered/read/replied recipients could fall outside the first
      // page. Page through every recipient.
      const PAGE = 1000;
      const allRecs: RecipientListRow[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data: recs, error: recsError } = await supabase
          .from('broadcast_recipients')
          .select('id, status, sent_at, delivered_at, read_at, error_message, queue_skipped_opt_out, queue_undeliverable, contact:contacts(name, phone)')
          .eq('broadcast_id', broadcastId)
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, from + PAGE - 1)
          .overrideTypes<RecipientListRow[], { merge: false }>();

        if (recsError) throw recsError;
        allRecs.push(...(recs ?? []));
        if (!recs || recs.length < PAGE) break;
      }
      setRecipients(allRecs);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('notFound'));
    } finally {
      setLoading(false);
    }
  }, [broadcastId, t]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const isSending = broadcast?.status === 'sending' || broadcast?.status === 'scheduled';
  const cancelled = broadcast?.status === 'cancelled';
  const paused = broadcast?.status === 'paused';
  const isQueueSleeping =
    broadcast?.status === 'sending' &&
    (queueStatus?.queueState === 'sleeping' ||
      queueStatus?.queueState === 'paused' ||
      Boolean(queueStatus?.isPaused));
  const watchProgress = isSending || Boolean((cancelled || paused) && broadcast?.delivery_locked_at);
  useEffect(() => {
    if (!watchProgress) return;
    const interval = isSending ? (isQueueSleeping ? 60_000 : 20_000) : 5_000;
    const stopAt = isSending ? Infinity : Date.now() + 25_000;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;

    async function refreshProgress() {
      if (Date.now() >= stopAt) return;
      if (document.visibilityState === 'visible') await fetchData();
      if (!stopped) timer = setTimeout(() => void refreshProgress(), interval);
    }

    timer = setTimeout(() => void refreshProgress(), interval);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [watchProgress, isSending, isQueueSleeping, fetchData]);

  const filteredRecipients = useMemo(
    () =>
      statusFilter === 'all'
        ? recipients
        : recipients.filter((r) => displayRecipientStatus(r.status, cancelled) === statusFilter),
    [recipients, statusFilter, cancelled],
  );

  function handleExport() {
    if (!broadcast) return;
    const header = [
      t('table.contact'),
      t('table.phone'),
      t('table.status'),
      t('table.sent'),
      t('table.delivered'),
      t('table.read'),
      t('table.error'),
    ];
    const rows = recipients.map((r) => [
      r.contact?.name ?? '',
      r.contact?.phone ?? '',
      displayRecipientStatus(r.status, cancelled),
      r.sent_at ?? '',
      r.delivered_at ?? '',
      r.read_at ?? '',
      r.error_message ?? '',
    ]);
    const csv = toCsv([header, ...rows]);
    const safeName = broadcast.name.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase();
    downloadBlob(`broadcast-${safeName}-${broadcastId.slice(0, 8)}.csv`, csv);
  }

  /**
   * Hand the leftovers to the server (issue #472).
   *
   * The wizard's send loop lives in the tab that started the campaign,
   * so navigating away strands the rest as 'pending' with the broadcast
   * stuck 'sending'. This is the recovery, and the same call retries
   * failed recipients.
   */
  async function handleResume(scope: 'pending' | 'failed' | 'rate_limited') {
    setResumingScope(scope);
    try {
      // Pending recipients belong to the server-side queue (contract
      // requirement 4): nudge it to run a pass now instead of starting a
      // separate resume run.
      if (scope === 'pending') {
        const res = await fetch('/api/queue-status', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ broadcastId, action: 'resume' }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error((payload as { error?: string }).error || res.statusText);
        }
        toast.success(t('toastQueueNudged'));
        await fetchData();
        return;
      }
      const res = await fetch(scope === 'rate_limited' ? '/api/queue-status' : `/api/whatsapp/broadcast/${broadcastId}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scope === 'rate_limited' ? { broadcastId, action: 'retry_rate_limited_failed' } : { scope }),
      });
      const payload = await res.json().catch(() => ({}));

      if (!res.ok) {
        toast.error(
          t('toastResumeFailed', {
            error: payload?.error || `HTTP ${res.status}`,
          }),
        );
        return;
      }

      toast.success(
        payload.remaining > 0
          ? t('toastResumeStartedCapped', {
              count: payload.resuming,
              remaining: payload.remaining,
            })
          : t('toastResumeStarted', { count: payload.resuming }),
      );
      // Delivery runs server-side after the 202, so the counts here are
      // a snapshot — reload to pick up the first of it.
      await fetchData();
    } catch (err) {
      toast.error(
        t('toastResumeFailed', {
          error: err instanceof Error ? err.message : t('unknownError'),
        }),
      );
    } finally {
      setResumingScope(null);
    }
  }

  /** Send now, change the time, or cancel a scheduled campaign. */
  async function handleScheduleAction(
    action: 'reschedule' | 'send_now' | 'cancel',
    scheduledAt?: string,
  ) {
    setScheduleBusy(action);
    try {
      const res = await fetch(`/api/whatsapp/broadcast/${broadcastId}/schedule`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, scheduledAt }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; scheduledAt?: string };
      if (!res.ok) {
        toast.error(t('toastScheduleFailed', { error: payload.error || `HTTP ${res.status}` }));
        await fetchData();
        return;
      }
      if (action === 'reschedule') {
        setRescheduleValue(null);
        toast.success(t('toastRescheduled', {
          time: new Date(payload.scheduledAt ?? scheduledAt ?? Date.now()).toLocaleString(),
        }));
      } else if (action === 'send_now') {
        toast.success(t('toastScheduleSendNow'));
      } else {
        toast.success(t('toastScheduleCancelled'));
      }
      await fetchData();
    } catch (err) {
      toast.error(t('toastScheduleFailed', {
        error: err instanceof Error ? err.message : t('unknownError'),
      }));
    } finally {
      setScheduleBusy(null);
    }
  }

  async function handleDeliveryAction(action: DeliveryAction) {
    setControlBusy(action);
    try {
      const response = await fetch(`/api/whatsapp/broadcast/${broadcastId}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error || response.statusText);
      }
      setConfirmAction(null);
      if (action === 'delete') {
        toast.success(t('toastDeleted'));
        router.push('/broadcasts');
        return;
      }
      toast.success(tControl(`success.${action}`));
      if (action === 'cancel') setStatusFilter('all');
      await fetchData();
    } catch (error) {
      const message = error instanceof Error ? error.message : t('unknownError');
      toast.error(tControl('failed', { error: message }));
      await fetchData();
    } finally {
      setControlBusy(null);
    }
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !broadcast) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-400">{error ?? t('notFound')}</p>
        <Button variant="outline" onClick={() => router.push('/broadcasts')}>
          {t('backToBroadcasts')}
        </Button>
      </div>
    );
  }

  const status = getBroadcastStatus(broadcast.status);
  const canControlDelivery = broadcast.status === 'sending' || paused;
  const actionBusy = controlBusy !== null || resumingScope !== null || scheduleBusy !== null;

  const pendingCount = recipients.filter((r) => r.status === 'pending').length;
  const retryableCount = recipients.filter((r) =>
    r.status === 'failed' && !r.queue_skipped_opt_out && !r.queue_undeliverable
  ).length;
  // A campaign whose tab went away sits in 'sending' with recipients
  // still pending and nothing left to move them. Name that state rather
  // than leaving a permanently pulsing "sending" badge.
  const isStalled = broadcast.status === 'sending' && pendingCount > 0;
  const queueState = queueStatus?.queueState;
  const isAutoPaused =
    broadcast.status === 'sending' &&
    pendingCount > 0 &&
    (queueState === 'sleeping' ||
      queueState === 'paused' ||
      Boolean(queueStatus?.isPaused) ||
      Boolean(queueStatus?.isDelayedByRateLimit) ||
      queueStatus?.dailyUsage?.remaining === 0);
  const isWarmingUp = broadcast.status === 'sending' && pendingCount > 0 && queueState === 'warming_up';
  const canTriggerSendNow = pendingCount > 0 && queueStatus?.canSendNow === true;
  const formatShortDateTime = (iso: string | null | undefined) =>
    iso
      ? format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' })
      : null;
  const queueResumeTime = formatShortDateTime(queueStatus?.nextResumeAt);
  const queueWakeTime = formatShortDateTime(queueStatus?.wakeAt);
  const scheduledWakeTime =
    broadcast.status === 'scheduled' && broadcast.scheduled_at
      ? formatShortDateTime(
          queueStatus?.wakeAt ??
            new Date(Date.parse(broadcast.scheduled_at) - WORKER_WAKE_LEAD_MS).toISOString(),
        )
      : null;
  const headerStatus = isAutoPaused
    ? { classes: getBroadcastStatus('paused').classes, label: tStatus('paused') }
    : isWarmingUp
      ? { classes: 'bg-blue-500/10 text-blue-400 border-blue-500/20', label: tStatus('warmingUp') }
      : { classes: status.classes, label: tStatus(status.label) };

  const funnelSteps: FunnelStep[] = [
    { label: t('stats.sent'), value: broadcast.sent_count, color: 'bg-primary' },
    { label: t('stats.delivered'), value: broadcast.delivered_count, color: 'bg-teal-500' },
    { label: t('stats.read'), value: broadcast.read_count, color: 'bg-blue-500' },
    { label: t('stats.replied'), value: broadcast.replied_count, color: 'bg-indigo-500' },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-4">
          <Button
            variant="outline"
            size="icon"
            onClick={() => router.push('/broadcasts')}
            className="border-border"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold text-foreground">{broadcast.name}</h1>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${headerStatus.classes}`}
              >
                {headerStatus.label}
              </span>
            </div>
            <div className="mt-1 flex items-center gap-3 text-sm text-muted-foreground">
              <span>{t('template', { name: broadcast.template_name })}</span>
              <span>-</span>
              <span>
                {t('createdAt', { date: new Date(broadcast.created_at).toLocaleDateString() })}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {broadcast.status === 'draft' && (
            <Button
              size="sm"
              onClick={() => router.push(`/broadcasts/new?draft=${broadcast.id}`)}
              title={t('continueDraftHover')}
            >
              <PlayCircle className="h-3.5 w-3.5" />
              {t('continueDraft')}
            </Button>
          )}
          {canSendMessages && (confirmAction ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-sm">
              <span className="text-foreground">
                {confirmAction === 'cancel' ? tControl('cancelPrompt') : tControl('deletePrompt')}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirmAction(null)}
                disabled={actionBusy}
                className="h-7 border-border bg-transparent text-muted-foreground hover:bg-muted"
              >
                {tControl('goBack')}
              </Button>
              <Button
                size="sm"
                onClick={() => void handleDeliveryAction(confirmAction)}
                disabled={actionBusy}
                className="h-7 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                {controlBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {confirmAction === 'cancel' ? tControl('cancel') : t('delete')}
              </Button>
            </div>
          ) : (
            <>
              {canControlDelivery && (
                <>
                  <Button variant={paused ? 'default' : 'outline'} size="sm" disabled={actionBusy}
                    onClick={() => void handleDeliveryAction(paused ? 'resume' : 'pause')}>
                    {controlBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      : paused ? <PlayCircle className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                    {paused ? tControl('resume') : tControl('pause')}
                  </Button>
                  <Button variant="outline" size="sm" disabled={actionBusy} onClick={() => setConfirmAction('cancel')}>
                    <XCircle className="h-3.5 w-3.5" />
                    {tControl('cancel')}
                  </Button>
                </>
              )}
              <Button variant="outline" size="sm" disabled={actionBusy} onClick={() => setConfirmAction('delete')}
                className="border-red-500/30 bg-transparent text-red-400 hover:bg-red-500/10">
                <Trash2 className="h-3.5 w-3.5" />
                {t('delete')}
              </Button>
            </>
          ))}
        </div>
      </div>

      {(paused || cancelled) && (
        <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
          {paused ? tControl('pausedHint') : tControl('cancelledHint')}
        </p>
      )}

      {broadcast.status === 'draft' && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-foreground">
          {t('draftHint')}
        </div>
      )}

      {broadcast.status === 'scheduled' && (
        <div className="space-y-3 rounded-xl border border-blue-500/30 bg-blue-500/5 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="text-sm">
              <p className="flex items-center gap-1.5 font-medium text-foreground">
                <Clock className="h-4 w-4 text-blue-400" />
                {broadcast.scheduled_at
                  ? t('scheduledTitle', { time: new Date(broadcast.scheduled_at).toLocaleString() })
                  : t('scheduledTitleNoTime')}
              </p>
              <p className="mt-0.5 text-muted-foreground">
                {t('scheduledHint', { count: broadcast.total_recipients })}
              </p>
              {scheduledWakeTime && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {queueState === 'warming_up'
                    ? t('scheduledWarmingUpNote')
                    : t('scheduledWakeNote', { wakeTime: scheduledWakeTime })}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                onClick={() => handleScheduleAction('send_now')}
                disabled={scheduleBusy !== null}
              >
                {scheduleBusy === 'send_now' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <PlayCircle className="h-3.5 w-3.5" />
                )}
                {t('scheduleSendNow')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  setRescheduleValue(
                    toLocalInputValue(
                      broadcast.scheduled_at ? Date.parse(broadcast.scheduled_at) : Date.now() + 60 * 60_000,
                    ),
                  )
                }
                disabled={scheduleBusy !== null}
                className="border-border text-muted-foreground hover:bg-muted"
              >
                <Clock className="h-3.5 w-3.5" />
                {t('scheduleChange')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleScheduleAction('cancel')}
                disabled={scheduleBusy !== null}
                title={t('scheduleCancelHover')}
                className="border-border text-muted-foreground hover:bg-muted"
              >
                {scheduleBusy === 'cancel' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <XCircle className="h-3.5 w-3.5" />
                )}
                {t('scheduleCancel')}
              </Button>
            </div>
          </div>
          {rescheduleValue !== null && (() => {
            const check = checkScheduledAt(new Date(Date.parse(rescheduleValue) || NaN), Date.now());
            return (
              <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 text-sm">
                <Input
                  type="datetime-local"
                  value={rescheduleValue}
                  min={toLocalInputValue(Date.now() + SCHEDULE_MIN_LEAD_MS)}
                  onChange={(e) => setRescheduleValue(e.target.value)}
                  aria-label={t('scheduleChange')}
                  className="w-fit border-border bg-muted text-foreground"
                />
                <Button
                  size="sm"
                  disabled={!check.ok || scheduleBusy !== null}
                  onClick={() => check.ok && handleScheduleAction('reschedule', check.iso)}
                >
                  {scheduleBusy === 'reschedule' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {t('scheduleSave')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setRescheduleValue(null)}
                  disabled={scheduleBusy !== null}
                  className="border-border text-muted-foreground hover:bg-muted"
                >
                  {t('cancel')}
                </Button>
                {!check.ok && (
                  <p role="alert" className="w-full text-xs text-destructive">
                    {check.reason === 'too_far' ? t('scheduleErrTooFar') : t('scheduleErrTooSoon')}
                  </p>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* Resume / retry (issue #472). Only rendered when there is
          actually something outstanding — not for a scheduled campaign,
          whose recipients are pending until its time comes. */}
      {canSendMessages && !paused && !cancelled && broadcast.status !== 'draft' && broadcast.status !== 'scheduled' && (isAutoPaused || isWarmingUp || canTriggerSendNow || retryableCount > 0) && (
        <div
          className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 ${
            isAutoPaused
              ? 'border-amber-500/30 bg-amber-500/5'
              : isWarmingUp
                ? 'border-blue-500/30 bg-blue-500/5'
                : 'border-border bg-card'
          }`}
        >
          <div className="text-sm">
            <p className="flex items-center gap-1.5 font-medium text-foreground">
              {isAutoPaused && <Pause className="h-4 w-4 text-amber-500" />}
              {isWarmingUp && <Clock className="h-4 w-4 text-blue-400" />}
              {isAutoPaused
                ? t('queuePausedTitle')
                : isWarmingUp
                  ? t('queueWarmingUpTitle')
                  : isStalled
                    ? t('queueSendingTitle')
                    : t('resumeTitle')}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              {queueStatus?.pauseReason === 'quality'
                ? tQueue('qualityHold')
                : isAutoPaused
                ? queueWakeTime && queueResumeTime
                  ? t('queuePausedScheduleHint', {
                      count: pendingCount,
                      wakeTime: queueWakeTime,
                      resumeTime: queueResumeTime,
                    })
                  : queueResumeTime
                    ? t('queuePausedResumeHint', {
                        count: pendingCount,
                        resumeTime: queueResumeTime,
                      })
                    : t('queuePausedGenericHint', { count: pendingCount })
                : isWarmingUp
                  ? queueResumeTime
                    ? t('queueWarmingUpHint', {
                        count: pendingCount,
                        resumeTime: queueResumeTime,
                      })
                    : t('queuePausedGenericHint', { count: pendingCount })
                  : isStalled
                    ? t('queueSendingHint', { count: pendingCount })
                    : t('resumeHint', { count: retryableCount })}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canTriggerSendNow && (
              <Button
                size="sm"
                onClick={() => handleResume('pending')}
                disabled={actionBusy || confirmAction !== null}
              >
                {resumingScope === 'pending' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <PlayCircle className="h-3.5 w-3.5" />
                )}
                {t('queueSendNow')}
              </Button>
            )}
            {retryableCount > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleResume('failed')}
                disabled={actionBusy || confirmAction !== null}
                className="border-border text-muted-foreground hover:bg-muted"
              >
                {resumingScope === 'failed' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
                {t('retryFailed', { count: retryableCount })}
              </Button>
            )}
          </div>
        </div>
      )}

      {broadcast.status !== 'draft' && !cancelled && (
        <QueueMonitor
          key={`${broadcastId}:${paused}`}
          broadcastId={broadcastId}
          active={isSending}
          busy={actionBusy || confirmAction !== null}
          onStatusChange={setQueueStatus}
          onRetryRateLimited={canSendMessages && !paused && broadcast.status !== 'scheduled' ? () => void handleResume('rate_limited') : undefined}
        />
      )}

      {/* Stats — 6 cards: Total / Sent / Delivered / Read / Replied / Failed */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard
          label={t('stats.totalRecipients')}
          value={broadcast.total_recipients}
          total={broadcast.total_recipients}
          icon={<Users className="h-4 w-4" />}
          color="bg-muted text-muted-foreground"
        />
        <StatCard
          label={t('stats.sent')}
          value={broadcast.sent_count}
          total={broadcast.total_recipients}
          icon={<Send className="h-4 w-4" />}
          color="bg-primary/10 text-primary"
        />
        <StatCard
          label={t('stats.delivered')}
          value={broadcast.delivered_count}
          total={broadcast.total_recipients}
          icon={<CheckCheck className="h-4 w-4" />}
          color="bg-teal-500/10 text-teal-400"
        />
        <StatCard
          label={t('stats.read')}
          value={broadcast.read_count}
          total={broadcast.total_recipients}
          icon={<Eye className="h-4 w-4" />}
          color="bg-blue-500/10 text-blue-400"
        />
        <StatCard
          label={t('stats.replied')}
          value={broadcast.replied_count}
          total={broadcast.total_recipients}
          icon={<MessageCircle className="h-4 w-4" />}
          color="bg-indigo-500/10 text-indigo-400"
        />
        <StatCard
          label={t('stats.failed')}
          value={broadcast.failed_count}
          total={broadcast.total_recipients}
          icon={<AlertCircle className="h-4 w-4" />}
          color="bg-red-500/10 text-red-400"
        />
      </div>

      <FunnelChart steps={funnelSteps} />

      {/* Recipients Table */}
      <div className="rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-sm font-medium text-foreground">
            {statusFilter !== 'all'
              ? t('recipientsHeader', { filtered: filteredRecipients.length, total: recipients.length })
              : t('recipientsHeaderAll', { total: recipients.length })}
          </h2>
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="sm"
                    className="border-border text-muted-foreground hover:bg-muted"
                  />
                }
              >
                <Filter className="h-3.5 w-3.5" />
                {statusFilter === 'all'
                  ? t('allStatuses')
                  : tStatus(recipientBadge(statusFilter).label)}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="border-border bg-popover">
                <DropdownMenuItem
                  onClick={() => setStatusFilter('all')}
                  className={
                    statusFilter === 'all' ? 'text-primary' : 'text-popover-foreground'
                  }
                >
                  {t('allStatuses')}
                </DropdownMenuItem>
                {(cancelled ? [...RECIPIENT_STATUSES, 'cancelled' as const] : RECIPIENT_STATUSES).map((s) => (
                  <DropdownMenuItem
                    key={s}
                    onClick={() => setStatusFilter(s)}
                    className={
                      statusFilter === s
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    }
                  >
                    {tStatus(recipientBadge(s).label)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              variant="outline"
              size="sm"
              onClick={handleExport}
              disabled={recipients.length === 0}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              <Download className="h-3.5 w-3.5" />
              {t('exportCsv')}
            </Button>
          </div>
        </div>

        {filteredRecipients.length === 0 ? (
          <div className="flex h-32 items-center justify-center">
            <p className="text-sm text-muted-foreground">
              {recipients.length === 0
                ? t('noRecipients')
                : t('noRecipientsFilter')}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="text-muted-foreground">{t('table.contact')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.phone')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.status')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.sent')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.delivered')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.read')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.error')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredRecipients.map((recipient) => {
                  const rStatus = recipientBadge(displayRecipientStatus(recipient.status, cancelled));
                  return (
                    <TableRow key={recipient.id} className="border-border">
                      <TableCell className="font-medium text-foreground">
                        {recipient.contact?.name ?? t('unknownContact')}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.contact?.phone ?? '-'}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${rStatus.classes}`}
                        >
                          {tStatus(rStatus.label)}
                        </span>
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.sent_at
                          ? new Date(recipient.sent_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.delivered_at
                          ? new Date(recipient.delivered_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.read_at
                          ? new Date(recipient.read_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="max-w-xs truncate text-xs text-red-400">
                        {recipient.error_message ?? '-'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}
