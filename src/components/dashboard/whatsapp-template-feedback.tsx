'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import type { AnalyticsTemplate, ComparisonRange } from '@/lib/whatsapp/meta-analytics'

type ComparisonResult =
  | { state: 'ready'; lowerBlockRateId: string | null; reasons: Record<string, string | null> }
  | { state: 'insufficient_volume' | 'unavailable' | 'rate_limited' }

const API = '/api/whatsapp/analytics/templates'
const REASONS = ['SPAM', 'OFFENSIVE_MESSAGES', 'NO_SIGN_UP', 'NO_LONGER_NEEDED', 'OTP_NOT_REQUESTED', 'OTHER'] as const
const COMPARISON_MESSAGES = {
  insufficient_volume: 'insufficientVolume',
  unavailable: 'comparisonUnavailable',
  rate_limited: 'comparisonRateLimited',
} as const

export function WhatsAppTemplateFeedback({ days }: { days: ComparisonRange }) {
  const t = useTranslations('Dashboard.overview.whatsappAnalytics')
  const [templates, setTemplates] = useState<AnalyticsTemplate[] | 'failed' | null>(null)
  const [first, setFirst] = useState('')
  const [second, setSecond] = useState('')
  const [result, setResult] = useState<ComparisonResult | 'loading' | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetch(API, { signal: controller.signal, cache: 'no-store' })
      .then((response) => {
        if (!response.ok) throw new Error('Template lookup failed')
        return response.json() as Promise<{ templates: AnalyticsTemplate[] }>
      })
      .then((data) => {
        if (!controller.signal.aborted) setTemplates(data.templates)
      })
      .catch(() => {
        if (!controller.signal.aborted) setTemplates('failed')
      })
    return () => controller.abort()
  }, [])

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!first || !second || first === second || result === 'loading') return
    setResult('loading')
    try {
      const query = new URLSearchParams({ first, second, days: String(days) })
      const response = await fetch(`${API}?${query}`, { cache: 'no-store' })
      if (response.status === 429) return setResult({ state: 'rate_limited' })
      if (!response.ok) throw new Error('Template comparison failed')
      setResult(await response.json() as ComparisonResult)
    } catch {
      setResult({ state: 'unavailable' })
    }
  }

  if (templates === null) return <p role="status" className="text-xs text-muted-foreground">{t('loading')}</p>
  if (templates === 'failed') return <p role="status" className="text-xs text-muted-foreground">{t('comparisonUnavailable')}</p>
  if (templates.length < 2) return <p role="status" className="text-xs text-muted-foreground">{t('needsTwoTemplates')}</p>

  const templateLabel = (template: AnalyticsTemplate) => template.language ? `${template.name} · ${template.language}` : template.name
  const selectedTemplates = [first, second].flatMap((id) => templates.find((template) => template.id === id) ?? [])
  const reasonLabel = (value: string | null) => {
    const reason = REASONS.find((reason) => reason === value)
    return reason ? t(`reasons.${reason}`) : t('reasonUnavailable')
  }
  const loading = result === 'loading'

  return (
    <div className="space-y-3 rounded-lg border border-border/70 bg-muted/30 p-3">
      <p className="text-xs text-muted-foreground">{t('comparisonScope', { days })}</p>
      <form onSubmit={compare} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
        {[
          { key: 'firstTemplate' as const, value: first, opposite: second, update: setFirst },
          { key: 'secondTemplate' as const, value: second, opposite: first, update: setSecond },
        ].map(({ key, value, opposite, update }) => (
          <label key={key} className="grid min-w-0 gap-1 text-xs font-medium">
            {t(key)}
            <select
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
              value={value} disabled={loading}
              onChange={(event) => { update(event.target.value); setResult(null) }}
            >
              <option value="">{t('chooseTemplate')}</option>
              {templates.map((template) => (
                <option key={template.id} value={template.id} disabled={template.id === opposite}>
                  {templateLabel(template)}
                </option>
              ))}
            </select>
          </label>
        ))}
        <Button type="submit" disabled={!first || !second || first === second || loading}>{t('compare')}</Button>
      </form>
      {result && (
        <div role="status" className="space-y-1 text-xs">
          {result === 'loading' ? <p className="text-muted-foreground">{t('loading')}</p>
            : result.state === 'ready' ? (
              <ul className="space-y-1 text-muted-foreground">
                {selectedTemplates.map((template) => (
                  <li key={template.id} className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium break-all text-foreground">{templateLabel(template)}</span>
                    {result.lowerBlockRateId === template.id && <span>{t('lowerBlockRate')}</span>}
                    <span>{t('topReason', { reason: reasonLabel(result.reasons[template.id] ?? null) })}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-muted-foreground">{t(COMPARISON_MESSAGES[result.state])}</p>}
        </div>
      )}
    </div>
  )
}
