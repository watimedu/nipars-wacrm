const GRAPH_URL = 'https://graph.facebook.com/v27.0/'
const DAY_SECONDS = 86_400

export interface WhatsAppDeliveryAnalytics {
  sent: number
  delivered: number
}

export interface WhatsAppAnalyticsResponse {
  state: 'ready' | 'no_data' | 'disconnected' | 'unavailable'
  delivery: WhatsAppDeliveryAnalytics | null
  managerUrl: string | null
}

export const COMPARISON_RANGES = [7, 30, 90] as const
export type ComparisonRange = (typeof COMPARISON_RANGES)[number]

export interface AnalyticsTemplate {
  id: string
  name: string
  language: string | null
}

export interface WhatsAppTemplateComparison {
  lowerBlockRateId: string | null
  reasons: Record<string, string>
}

export class MetaAnalyticsError extends Error {
  constructor(readonly status: number, readonly subcode?: number) {
    super('Meta WhatsApp analytics request failed')
  }
}

export function isAnalyticsMetaId(id: unknown): id is string {
  return typeof id === 'string' && /^\d+$/.test(id)
}

async function readMeta<T>(path: string, accessToken: string, params: Record<string, string>, signal: AbortSignal): Promise<T> {
  const url = new URL(path, GRAPH_URL)
  url.search = new URLSearchParams(params).toString()
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new MetaAnalyticsError(response.status, body?.error?.error_subcode)
  }
  return (await response.json()) as T
}

export async function readWhatsAppDeliveryAnalytics(
  config: { wabaId: string; phoneNumberId: string; accessToken: string },
  start: number,
  end: number,
): Promise<WhatsAppDeliveryAnalytics | null> {
  const { wabaId, phoneNumberId, accessToken } = config
  if (!isAnalyticsMetaId(wabaId) || !isAnalyticsMetaId(phoneNumberId)) throw new Error('Invalid WhatsApp configuration')
  const signal = AbortSignal.timeout(7_000)
  const phone = await readMeta<{ display_phone_number?: string }>(phoneNumberId, accessToken, {
    fields: 'display_phone_number',
  }, signal)
  const number = phone?.display_phone_number?.replace(/\D/g, '')
  if (!number) throw new Error('Meta did not return the configured sender number')

  const granularity = end - start <= DAY_SECONDS ? 'HALF_HOUR' : 'DAY'
  // The analytics filter expects the dialable number, not its Graph node ID.
  const fields = `analytics.start(${start}).end(${end}).granularity(${granularity}).phone_numbers(${JSON.stringify([number])}).product_types([0,2])`
  const { analytics } = await readMeta<{ analytics?: { phone_numbers?: unknown[]; data_points?: { sent?: number; delivered?: number }[] } }>(
    wabaId, accessToken, { fields }, signal,
  )
  const returnedPhone = analytics?.phone_numbers?.[0]
  if (analytics?.phone_numbers?.length !== 1 || typeof returnedPhone !== 'string' || returnedPhone.replace(/\D/g, '') !== number) {
    throw new Error('Meta analytics scope did not match the connected sender')
  }
  // Meta may return the requested scope before publishing any time buckets.
  if (analytics.data_points === undefined) return null
  if (!Array.isArray(analytics.data_points)) throw new Error('Meta did not return delivery counts')

  let sent = 0
  let delivered = 0
  for (const point of analytics.data_points) {
    if (!point || typeof point.sent !== 'number' || typeof point.delivered !== 'number' ||
        !Number.isSafeInteger(point.sent) || !Number.isSafeInteger(point.delivered) || point.sent < 0 || point.delivered < 0) {
      throw new Error('Meta returned invalid delivery counts')
    }
    sent += point.sent
    delivered += point.delivered
  }
  return { sent, delivered }
}

interface MetaComparisonMetric {
  metric?: string
  type?: string
  order_by_relative_metric?: unknown[]
  string_values?: { key?: string; value?: string }[]
}

export async function readWhatsAppTemplateComparison(
  accessToken: string,
  templates: readonly [string, string],
  days: ComparisonRange,
  now = Date.now(),
): Promise<WhatsAppTemplateComparison> {
  const [first, second] = templates
  if (!isAnalyticsMetaId(first) || !isAnalyticsMetaId(second) || first === second) throw new Error('Invalid template pair')
  const end = Math.floor(now / (DAY_SECONDS * 1000)) * DAY_SECONDS
  const { data } = await readMeta<{ data?: MetaComparisonMetric[] }>(`${first}/compare`, accessToken, {
    template_ids: JSON.stringify([second]),
    start: String(end - days * DAY_SECONDS),
    end: String(end),
  }, AbortSignal.timeout(7_000))
  if (!Array.isArray(data)) throw new Error('Meta did not return template comparison data')

  const relative = data.find((row) => row.metric === 'BLOCK_RATE' && row.type === 'RELATIVE')?.order_by_relative_metric
  const lowerBlockRateId = Array.isArray(relative) && relative.length === 2 &&
    ((relative[0] === first && relative[1] === second) || (relative[0] === second && relative[1] === first))
    ? relative[0] : null
  const reasons: Record<string, string> = {}
  const values = data.find((row) => row.metric === 'TOP_BLOCK_REASON')?.string_values
  if (Array.isArray(values)) {
    for (const { key, value } of values) {
      if ((key === first || key === second) && typeof value === 'string' && /^[A-Z_]{1,64}$/.test(value)) reasons[key] = value
    }
  }
  return { lowerBlockRateId, reasons }
}
