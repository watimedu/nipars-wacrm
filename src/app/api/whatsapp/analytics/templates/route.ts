import { NextResponse } from 'next/server'
import { isUuid } from '@/lib/api/v1/pagination'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { fetchAllPages } from '@/lib/supabase/paged-query'
import { loadWhatsAppAnalyticsConfig } from '@/lib/whatsapp/analytics-config'
import { decrypt } from '@/lib/whatsapp/encryption'
import { COMPARISON_RANGES, MetaAnalyticsError, readWhatsAppTemplateComparison, type ComparisonRange } from '@/lib/whatsapp/meta-analytics'

export const maxDuration = 15

function reply<T>(body: T, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await getCurrentAccount()
    const query = new URL(request.url).searchParams
    const first = query.get('first')?.toLowerCase() ?? null
    const second = query.get('second')?.toLowerCase() ?? null
    const templates = () => supabase.from('message_templates')
      .select('id, name, language, meta_template_id')
      .eq('account_id', accountId)
      .eq('status', 'APPROVED')
      .not('meta_template_id', 'is', null)

    if (first === null && second === null) {
      const data = await fetchAllPages((from, to) => templates().order('name').order('language').order('id').range(from, to))
      return reply({ templates: data.map(({ id, name, language }) => ({ id, name, language })) })
    }

    const days = Number(query.get('days')) as ComparisonRange
    if (!first || !second || !isUuid(first) || !isUuid(second) || first === second || !COMPARISON_RANGES.includes(days)) {
      return reply({ error: 'Invalid template comparison' }, 400)
    }
    const limit = checkRateLimit(`whatsapp-template-comparison:${accountId}`, RATE_LIMITS.whatsappTemplateComparison)
    if (!limit.success) return rateLimitResponse(limit)

    const { data, error } = await templates().in('id', [first, second])
    if (error) throw error
    const a = data?.find(({ id }) => id === first)
    const b = data?.find(({ id }) => id === second)
    if (!a?.meta_template_id || !b?.meta_template_id || a.meta_template_id === b.meta_template_id) {
      return reply({ error: 'Approved templates were not found in this account' }, 404)
    }
    const config = await loadWhatsAppAnalyticsConfig(accountId)
    if (!config) return reply({ state: 'unavailable' })

    try {
      const result = await readWhatsAppTemplateComparison(decrypt(config.access_token), [a.meta_template_id, b.meta_template_id], days)
      const lowerBlockRateId = result.lowerBlockRateId === a.meta_template_id ? first
        : result.lowerBlockRateId === b.meta_template_id ? second : null
      const reasons = {
        [first]: result.reasons[a.meta_template_id] ?? null,
        [second]: result.reasons[b.meta_template_id] ?? null,
      }
      return reply({ state: 'ready', lowerBlockRateId, reasons })
    } catch (error) {
      return reply({ state: error instanceof MetaAnalyticsError && error.subcode === 2388133 ? 'insufficient_volume' : 'unavailable' })
    }
  } catch (error) {
    return toErrorResponse(error)
  }
}
