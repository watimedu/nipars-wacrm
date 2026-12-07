'use client';

// Platform-admin oversight: every college's campaigns and recent
// activity, alongside college management on /admin. The routes use
// the service-role client behind requirePlatformAdmin().

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { toast } from 'sonner';
import { Activity, Briefcase, ChevronDown, Loader2, MessageSquare, Pause, Play, Radio, RefreshCw, Trash2, UserPlus, XCircle, Zap } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { DeliveryQueueTabs, type ClientDeliveryQueue } from '@/components/broadcasts/delivery-queue-tabs';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { AdminActivityItem, AdminBroadcast, CollegeRef } from '@/lib/admin/oversight';
import type { ActivityKind } from '@/lib/dashboard/types';
import { broadcastStatusConfig, getBroadcastStatus } from '@/lib/broadcast-status';
import type { BroadcastDeliveryAction } from '@/lib/whatsapp/broadcast-delivery-control';

const BROADCAST_REFRESH_MS = 30_000;

const KIND_ICON: Record<ActivityKind, ComponentType<{ className?: string }>> = {
  message: MessageSquare,
  contact: UserPlus,
  deal: Briefcase,
  broadcast: Radio,
  automation: Zap,
};

async function readError(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null);
  return (body && typeof body.error === 'string' && body.error) || fallback;
}

/** Fetch `/api/admin/<path>?college=` and re-fetch when the filter changes. */
function useAdminList<T>(path: string, key: string, collegeId: string, {
  openOnly = false, refreshMs = 0,
}: { openOnly?: boolean; refreshMs?: number } = {}) {
  const t = useTranslations('Admin');
  const params = new URLSearchParams();
  if (collegeId) params.set('college', collegeId);
  if (openOnly) params.set('delivery', 'open');
  const url = `/api/admin/${path}?${params.toString()}`;
  const [result, setResult] = useState<{ url: string; items: T[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const currentRequest = useRef<AbortController | null>(null);

  const load = useCallback(async (background = false) => {
    if (background && currentRequest.current) return;
    currentRequest.current?.abort();
    const controller = new AbortController();
    currentRequest.current = controller;
    if (!background) setLoading(true);
    try {
      const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
      if (!res.ok) {
        if (!background) {
          const message = await readError(res, t('listLoadFailed'));
          if (!controller.signal.aborted) toast.error(message);
        }
        return;
      }
      const body = (await res.json()) as Record<string, T[]>;
      if (!controller.signal.aborted) setResult({ url, items: body[key] ?? [] });
    } catch {
      if (!background && !controller.signal.aborted) toast.error(t('networkError'));
    } finally {
      if (currentRequest.current === controller) {
        currentRequest.current = null;
        if (!background) setLoading(false);
      }
    }
  }, [url, key, t]);

  useEffect(() => {
    void load();
    return () => {
      currentRequest.current?.abort();
      currentRequest.current = null;
    };
  }, [load]);

  useEffect(() => {
    if (!refreshMs) return;
    function refreshVisible() {
      if (document.visibilityState === 'visible') void load(true);
    }
    const timer = setInterval(refreshVisible, refreshMs);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [load, refreshMs]);

  const data = result?.url === url ? result.items : null;
  return { data, loading, load };
}

function Toolbar({
  title,
  description,
  colleges,
  collegeId,
  onCollegeChange,
  loading,
  onRefresh,
  disabled,
  children,
}: {
  title: string;
  description: string;
  colleges: CollegeRef[];
  collegeId: string;
  onCollegeChange: (id: string) => void;
  loading: boolean;
  onRefresh: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const t = useTranslations('Admin');
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{title}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label={t('filterCollege')}
          className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground"
          value={collegeId}
          disabled={disabled}
          onChange={(e) => onCollegeChange(e.target.value)}
        >
          <option value="">{t('allColleges')}</option>
          {colleges.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
        {children}
        <Button variant="outline" onClick={onRefresh} disabled={loading || disabled}>
          <RefreshCw className={loading ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
          {t('refresh')}
        </Button>
      </div>
    </div>
  );
}

function Loading() {
  return (
    <div className="flex items-center justify-center p-10 text-muted-foreground">
      <Loader2 className="h-5 w-5 animate-spin" />
    </div>
  );
}

export function DeliveryQueueOverview({ colleges, collegeId, onCollegeChange }: {
  colleges: CollegeRef[];
  collegeId: string;
  onCollegeChange: (id: string) => void;
}) {
  const t = useTranslations('Admin');
  const { data, loading, load } = useAdminList<ClientDeliveryQueue>('delivery-queue', 'queues', collegeId, {
    refreshMs: BROADCAST_REFRESH_MS,
  });
  return (
    <div className="space-y-4">
      <Toolbar title={t('deliveryQueueTitle')} description={t('deliveryQueueDescription')}
        colleges={colleges} collegeId={collegeId} onCollegeChange={onCollegeChange}
        loading={loading} onRefresh={() => void load()} />
      {data === null ? <Loading /> : data.length === 0
        ? <p className="text-sm text-muted-foreground">{t('broadcastsEmpty')}</p>
        : <DeliveryQueueTabs queues={data} />}
    </div>
  );
}

export function BroadcastsOverview({
  colleges,
  collegeId,
  onCollegeChange,
}: {
  colleges: CollegeRef[];
  collegeId: string;
  onCollegeChange: (id: string) => void;
}) {
  const t = useTranslations('Admin');
  const tb = useTranslations('Broadcasts');
  const controls = useTranslations('Broadcasts.detail.controls');
  const format = useFormatter();
  const [openOnly, setOpenOnly] = useState(false);
  const { data, loading, load } = useAdminList<AdminBroadcast>('broadcasts', 'broadcasts', collegeId, {
    openOnly, refreshMs: BROADCAST_REFRESH_MS,
  });
  const [failuresFor, setFailuresFor] = useState<AdminBroadcast | null>(null);
  const [confirmation, setConfirmation] = useState<{ broadcast: AdminBroadcast; action: 'cancel' | 'delete' } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const num = (n: number) => format.number(n);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dateTime = (value: string) =>
    format.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short', timeZone });

  async function runAction(broadcast: AdminBroadcast, action: BroadcastDeliveryAction) {
    setBusyId(broadcast.id);
    try {
      const response = await fetch(`/api/admin/broadcasts/${broadcast.id}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'StudyPak' },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) throw new Error(await readError(response, t('networkError')));
      toast.success(action === 'delete' ? tb('detail.toastDeleted') : controls(`success.${action}`));
    } catch (error) {
      toast.error(controls('failed', { error: error instanceof Error ? error.message : t('networkError') }));
    } finally {
      setConfirmation(null);
      await load();
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-4">
      <Toolbar
        title={t('broadcastsTitle')}
        description={t('broadcastsDescription')}
        colleges={colleges}
        collegeId={collegeId}
        onCollegeChange={onCollegeChange}
        loading={loading}
        disabled={busyId !== null}
        onRefresh={() => void load()}
      >
        <select
          aria-label={t('filterDelivery')}
          className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground"
          value={openOnly ? 'open' : 'all'}
          onChange={(event) => setOpenOnly(event.target.value === 'open')}
          disabled={busyId !== null}
        >
          <option value="all">{t('allCampaigns')}</option>
          <option value="open">{t('openCampaigns')}</option>
        </select>
      </Toolbar>
      <Card className="border-border bg-card">
        <CardContent className="p-0">
          {data === null ? (
            <Loading />
          ) : data.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">{t('broadcastsEmpty')}</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('colCampaign')}</TableHead>
                    <TableHead>{t('colCollege')}</TableHead>
                    <TableHead>{t('colStatus')}</TableHead>
                    <TableHead className="text-right">{t('colRecipients')}</TableHead>
                    <TableHead className="text-right">{t('colSent')}</TableHead>
                    <TableHead className="text-right">{t('colDelivered')}</TableHead>
                    <TableHead className="text-right">{t('colRead')}</TableHead>
                    <TableHead className="text-right">{t('colReplied')}</TableHead>
                    <TableHead className="text-right">{t('colFailed')}</TableHead>
                    <TableHead className="text-right">{t('colCost')}</TableHead>
                    <TableHead>{t('colCreated')}</TableHead>
                    <TableHead>{t('colScheduledSend')}</TableHead>
                    <TableHead className="sticky right-0 z-10 bg-card text-right">{t('colActions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.map((b) => (
                    <TableRow key={b.id}>
                      <TableCell>
                        <div className="font-medium text-foreground">{b.name}</div>
                        <div className="text-xs text-muted-foreground">{b.templateName ?? '—'}</div>
                        {b.creatorName && <div className="text-xs text-muted-foreground">{t('campaignCreator', { name: b.creatorName })}</div>}
                      </TableCell>
                      <TableCell className="text-sm">{b.college.name}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={getBroadcastStatus(b.status).classes}>
                          {tb(`status.${Object.hasOwn(broadcastStatusConfig, b.status) ? b.status : 'unknown'}`)}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{num(b.recipients)}</TableCell>
                      <TableCell className="text-right tabular-nums">{num(b.sent)}</TableCell>
                      <TableCell className="text-right tabular-nums">{num(b.delivered)}</TableCell>
                      <TableCell className="text-right tabular-nums">{num(b.read)}</TableCell>
                      <TableCell className="text-right tabular-nums">{num(b.replied)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {b.failed > 0 ? (
                          <button
                            type="button"
                            className="text-destructive underline-offset-2 hover:underline"
                            title={t('viewFailures')}
                            onClick={() => setFailuresFor(b)}
                          >
                            {num(b.failed)}
                          </button>
                        ) : (
                          num(0)
                        )}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {b.estimatedCostPkr === null ? '—' : t('pkr', { amount: num(b.estimatedCostPkr) })}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                        {dateTime(b.createdAt)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                        {b.scheduledAt ? dateTime(b.scheduledAt) : '—'}
                      </TableCell>
                      <TableCell className="sticky right-0 bg-card text-right">
                        <DropdownMenu>
                          <DropdownMenuTrigger render={<Button variant="outline" size="sm" disabled={busyId !== null} aria-label={t('campaignActionsFor', { campaign: b.name })} />}>
                            {busyId === b.id ? <Loader2 className="animate-spin" /> : <ChevronDown />}
                            {t('colActions')}
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-max min-w-40">
                            {b.status === 'sending' && (
                              <DropdownMenuItem onClick={() => void runAction(b, 'pause')}><Pause />{controls('pause')}</DropdownMenuItem>
                            )}
                            {b.status === 'paused' && (
                              <DropdownMenuItem onClick={() => void runAction(b, 'resume')}><Play />{controls('resume')}</DropdownMenuItem>
                            )}
                            {(b.status === 'sending' || b.status === 'paused') && (
                              <>
                                <DropdownMenuItem onClick={() => setConfirmation({ broadcast: b, action: 'cancel' })}><XCircle />{controls('cancel')}</DropdownMenuItem>
                                <DropdownMenuSeparator />
                              </>
                            )}
                            <DropdownMenuItem variant="destructive" onClick={() => setConfirmation({ broadcast: b, action: 'delete' })}>
                              <Trash2 />{tb('detail.delete')}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
      <p className="text-xs text-muted-foreground">{t('costHint')}</p>
      <FailuresDialog broadcast={failuresFor} onClose={() => setFailuresFor(null)} />
      <Dialog open={confirmation !== null} onOpenChange={(open) => !open && !busyId && setConfirmation(null)}>
        {confirmation && (
          <DialogContent showCloseButton={!busyId}>
            <DialogHeader>
              <DialogTitle>{confirmation.action === 'delete' ? tb('detail.delete') : controls('cancel')}</DialogTitle>
              <DialogDescription>
                <span className="mb-1 block font-medium text-foreground">{t('failuresDesc', {
                  campaign: confirmation.broadcast.name, college: confirmation.broadcast.college.name,
                })}</span>
                {confirmation.action === 'delete' ? controls('deletePrompt') : controls('cancelPrompt')}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={busyId !== null} onClick={() => setConfirmation(null)}>{controls('goBack')}</Button>
              <Button variant="destructive" disabled={busyId !== null} onClick={() => void runAction(confirmation.broadcast, confirmation.action)}>
                {busyId && <Loader2 className="animate-spin" />}
                {confirmation.action === 'delete' ? tb('detail.delete') : controls('cancel')}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

function FailuresDialog({ broadcast, onClose }: { broadcast: AdminBroadcast | null; onClose: () => void }) {
  const t = useTranslations('Admin');
  const [loaded, setLoaded] = useState<{ id: string; failures: { reason: string | null; count: number }[] } | null>(null);
  const failures = broadcast && loaded?.id === broadcast.id ? loaded.failures : null;

  useEffect(() => {
    if (!broadcast) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/admin/broadcasts/${broadcast.id}`, { cache: 'no-store' });
        if (!res.ok) {
          toast.error(await readError(res, t('listLoadFailed')));
          return;
        }
        const body = (await res.json()) as { failures: { reason: string | null; count: number }[] };
        if (!cancelled) setLoaded({ id: broadcast.id, failures: body.failures });
      } catch {
        toast.error(t('networkError'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [broadcast, t]);

  return (
    <Dialog open={!!broadcast} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="bg-popover border-border sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">{t('failuresTitle')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {broadcast ? t('failuresDesc', { campaign: broadcast.name, college: broadcast.college.name }) : ''}
          </DialogDescription>
        </DialogHeader>
        {failures === null ? (
          <Loading />
        ) : failures.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('failuresNone')}</p>
        ) : (
          <ul className="space-y-2">
            {failures.map((f) => (
              <li key={f.reason ?? '—'} className="flex items-start justify-between gap-4 text-sm">
                <span className="text-foreground">{f.reason ?? t('failureNoReason')}</span>
                <span className="tabular-nums text-muted-foreground">{f.count}</span>
              </li>
            ))}
          </ul>
        )}
        <DialogFooter className="bg-popover border-border">
          <Button onClick={onClose}>{t('done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ActivityOverview({
  colleges,
  collegeId,
  onCollegeChange,
}: {
  colleges: CollegeRef[];
  collegeId: string;
  onCollegeChange: (id: string) => void;
}) {
  const t = useTranslations('Admin');
  const format = useFormatter();
  const { data, loading, load } = useAdminList<AdminActivityItem>('activity', 'items', collegeId);

  return (
    <div className="space-y-4">
      <Toolbar
        title={t('activityTitle')}
        description={t('activityDescription')}
        colleges={colleges}
        collegeId={collegeId}
        onCollegeChange={onCollegeChange}
        loading={loading}
        onRefresh={() => void load()}
      />
      <Card className="border-border bg-card">
        <CardContent className="p-0">
          {data === null ? (
            <Loading />
          ) : data.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">{t('activityEmpty')}</p>
          ) : (
            <ul className="divide-y divide-border">
              {data.map((item) => {
                const Icon = KIND_ICON[item.kind] ?? Activity;
                return (
                  <li key={item.id} className="flex items-start gap-3 px-5 py-3">
                    <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                      <Icon className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-foreground">{item.text}</p>
                      <p className="text-xs text-muted-foreground">
                        {item.college.name} · {format.relativeTime(new Date(item.at), new Date())}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
