'use client'

import { useEffect, useState } from 'react'
import { ArrowUpRight, BarChart3 } from 'lucide-react'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle, CardAction } from '@/components/ui/card'
import { ratio, type OverviewRange } from '@/lib/dashboard/overview'
import type { WhatsAppAnalyticsResponse } from '@/lib/whatsapp/meta-analytics'
import { Skeleton } from './skeleton'
import { WhatsAppTemplateFeedback } from './whatsapp-template-feedback'

export function WhatsAppAnalyticsCard({ periodStart, range }: { periodStart: string; range: OverviewRange }) {
  const t = useTranslations('Dashboard.overview.whatsappAnalytics')
  const format = useFormatter()
  const [snapshot, setSnapshot] = useState<WhatsAppAnalyticsResponse | 'failed' | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [showComparison, setShowComparison] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const start = Math.floor(Date.parse(periodStart) / 1000)
    fetch(`/api/whatsapp/analytics?start=${start}`, { signal: controller.signal, cache: 'no-store' })
      .then((response) => {
        if (!response.ok) throw new Error('WhatsApp analytics request failed')
        return response.json() as Promise<WhatsAppAnalyticsResponse>
      })
      .then((data) => {
        if (!controller.signal.aborted) setSnapshot(data)
      })
      .catch(() => {
        if (!controller.signal.aborted) setSnapshot('failed')
      })
    return () => controller.abort()
  }, [periodStart, attempt])

  if (snapshot && snapshot !== 'failed' && snapshot.state === 'disconnected') return null
  const report = snapshot === 'failed' ? null : snapshot
  const delivery = report?.delivery
  const rate = delivery ? ratio(delivery.delivered, delivery.sent) : null
  const managerUrl = report?.managerUrl

  return (
    <Card size="sm" className="gap-3">
      <CardHeader className="items-center">
        <CardTitle className="flex items-center gap-2">
          <BarChart3 aria-hidden className="size-4 text-muted-foreground" />
          {t('title')}
        </CardTitle>
        {managerUrl && (
          <CardAction>
            <a href={managerUrl} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              {t('manager')}<ArrowUpRight aria-hidden />
            </a>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <dl className="grid gap-2 sm:grid-cols-3">
          <div className="min-w-0 rounded-lg border border-border/70 p-3">
            <dt className="text-xs font-medium text-muted-foreground">{t('deliveryRate')}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">
              {snapshot === null ? <Skeleton className="h-7 w-16" />
                : rate !== null ? format.number(rate, { style: 'percent', maximumFractionDigits: 1 }) : '—'}
            </dd>
            <dd className="mt-1 text-xs text-muted-foreground">
              {delivery ? t('deliveryCounts', {
                delivered: format.number(delivery.delivered), sent: format.number(delivery.sent),
              }) : report?.state === 'no_data' ? t('noDeliveryData')
                : snapshot !== null ? t('deliveryUnavailable') : t('loading')}
            </dd>
          </div>
          <div className="min-w-0 rounded-lg border border-border/70 p-3">
            <dt className="text-xs font-medium text-muted-foreground">{t('blockRate')}</dt>
            <dd className="mt-1 text-xl font-semibold">—</dd>
            <dd className="mt-1 text-xs text-muted-foreground">{t('relativeOnly')}</dd>
          </div>
          <div className="min-w-0 rounded-lg border border-border/70 p-3">
            <dt className="text-xs font-medium text-muted-foreground">{t('spamReports')}</dt>
            <dd className="mt-1 text-xl font-semibold">—</dd>
            <dd className="mt-1 text-xs text-muted-foreground">{t('noReportTotals')}</dd>
          </div>
        </dl>
        <div className="flex flex-wrap items-center gap-2">
          {managerUrl && (
            <Button variant="secondary" size="sm" aria-expanded={showComparison} onClick={() => setShowComparison(!showComparison)}>
              {t(showComparison ? 'hideComparison' : 'showComparison')}
            </Button>
          )}
          {(snapshot === 'failed' || report?.state === 'unavailable') && (
            <Button variant="outline" size="sm" onClick={() => { setSnapshot(null); setAttempt(attempt + 1) }}>
              {t('retry')}
            </Button>
          )}
        </div>
        {showComparison && managerUrl && <WhatsAppTemplateFeedback days={range === 1 ? 7 : range} />}
      </CardContent>
    </Card>
  )
}
