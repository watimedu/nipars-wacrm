'use client';

import type { ReactNode } from 'react';
import { CalendarDays, Clock3, Radio } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DELIVERY_TIME_ZONE, type DeliveryPlan } from '@/lib/whatsapp/delivery-plan';

export interface ClientDeliveryQueue {
  id: string;
  name?: string;
  plan: DeliveryPlan;
}

export function DeliveryQueueTabs({ queues, children }: {
  queues: ClientDeliveryQueue[];
  children?: ReactNode;
}) {
  const t = useTranslations('Broadcasts.queue');
  const format = useFormatter();
  return (
    <Tabs defaultValue="live" className="gap-4">
      <TabsList aria-label={t('title')} className="group-data-horizontal/tabs:h-9">
        <TabsTrigger value="live" className="px-3">
          <Radio aria-hidden="true" />{t('liveTab')}
        </TabsTrigger>
        <TabsTrigger value="upcoming" className="px-3">
          <CalendarDays aria-hidden="true" />{t('upcomingTab')}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="live">
        {children ?? (
          <ul className="grid gap-3 sm:grid-cols-2">
            {queues.map(({ id, name, plan }) => (
              <li key={id} className="rounded-xl border bg-card p-4 shadow-xs">
                <h3 className="font-medium text-foreground">{name}</h3>
                <dl className="mt-3 grid grid-cols-2 gap-2">
                  <div className="rounded-lg bg-primary/10 p-3">
                    <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Radio aria-hidden="true" className="size-3.5 shrink-0 text-primary" />{t('sendingNow')}
                    </dt>
                    <dd className="text-xl font-semibold tabular-nums text-foreground">{format.number(plan.sendingNow)}</dd>
                  </div>
                  <div className="rounded-lg bg-muted p-3">
                    <dt className="text-xs text-muted-foreground">{t('pending')}</dt>
                    <dd className="text-xl font-semibold tabular-nums text-foreground">{format.number(plan.pending)}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </TabsContent>
      <TabsContent value="upcoming" className="space-y-3">
        <p className="text-xs text-muted-foreground">{t('forecastNote')}</p>
        {queues.length === 0 && <p className="text-muted-foreground">{t('forecastUnavailable')}</p>}
        <ul className="grid gap-3">
          {queues.map(({ id, name, plan }) => (
            <li key={id} className="overflow-hidden rounded-xl border bg-card shadow-xs">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-muted/50 px-4 py-3 sm:justify-between">
                {name && <h3 className="min-w-0 font-semibold break-words text-foreground">{name}</h3>}
                <p className="text-sm font-medium tabular-nums text-muted-foreground">
                  {plan.pending === 0 ? t('forecastEmpty') : t('forecastTotal', { count: format.number(plan.pending) })}
                </p>
              </div>
              {plan.days.length > 0 && (
                <ol className="border-t px-4 py-3">
                  {plan.days.map(({ date, count, startsAt }) => (
                    <li key={date} className="group/day grid grid-cols-[auto_minmax(0,1fr)] gap-3 sm:gap-4">
                      <div aria-hidden="true" className="relative flex justify-center after:absolute after:top-6 after:-bottom-2 after:w-px after:bg-border group-last/day:after:hidden">
                        <span className="relative z-10 mt-2 flex size-8 shrink-0 items-center justify-center rounded-full border bg-card text-muted-foreground group-first/day:border-primary/20 group-first/day:bg-primary/10 group-first/day:text-primary">
                          <CalendarDays className="size-4" />
                        </span>
                      </div>
                      <div className="grid gap-x-4 gap-y-1.5 border-b py-2.5 group-last/day:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                        <div className="space-y-1">
                          <time dateTime={date} className="block font-semibold text-foreground">
                            {format.dateTime(new Date(`${date}T12:00:00Z`), {
                              timeZone: DELIVERY_TIME_ZONE, weekday: 'long', day: 'numeric', month: 'short', year: 'numeric',
                            })}
                          </time>
                          {startsAt && (
                            <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                              <Clock3 aria-hidden="true" className="size-3.5 shrink-0" />
                              {t('forecastStart')}
                              <time dateTime={startsAt} className="font-semibold tabular-nums text-foreground">
                                {format.dateTime(new Date(startsAt), { timeZone: DELIVERY_TIME_ZONE, hour: 'numeric', minute: '2-digit' })}
                              </time>
                            </p>
                          )}
                        </div>
                        <span className="justify-self-start rounded-full bg-secondary px-2.5 py-1 text-xs font-medium tabular-nums text-secondary-foreground">
                          {t('forecastMessages', { count })}
                        </span>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
              {plan.undated > 0 && (
                <p className="border-t px-4 py-3 text-xs text-muted-foreground">{t('forecastUndated', { count: format.number(plan.undated) })}</p>
              )}
            </li>
          ))}
        </ul>
      </TabsContent>
    </Tabs>
  );
}
