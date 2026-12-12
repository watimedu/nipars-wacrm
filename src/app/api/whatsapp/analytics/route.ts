import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadWhatsAppAnalyticsConfig } from '@/lib/whatsapp/analytics-config'
import { decrypt } from '@/lib/whatsapp/encryption'
import { isAnalyticsMetaId, readWhatsAppDeliveryAnalytics, type WhatsAppAnalyticsResponse } from '@/lib/whatsapp/meta-analytics'

export const maxDuration = 15

function reply(body: WhatsAppAnalyticsResponse) {
  return NextResponse.json(body, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function GET(request: Request) {
  try {
    const { accountId } = await getCurrentAccount()
    const start = Number(new URL(request.url).searchParams.get('start'))
    const end = Math.floor(Date.now() / 1000)
    if (!Number.isSafeInteger(start) || start <= 0 || start > end || end - start > 91 * 86_400) {
      return NextResponse.json({ error: 'Invalid analytics period' }, { status: 400 })
    }

    const limit = checkRateLimit(`whatsapp-analytics:${accountId}`, RATE_LIMITS.whatsappAnalytics)
    if (!limit.success) return rateLimitResponse(limit)
    const config = await loadWhatsAppAnalyticsConfig(accountId)
    if (!config) return reply({ state: 'disconnected', delivery: null, managerUrl: null })

    const managerUrl = 'https://business.facebook.com/wa/manage/home/'
    if (!isAnalyticsMetaId(config.waba_id)) return reply({ state: 'unavailable', delivery: null, managerUrl })
    const accountManagerUrl = `${managerUrl}?waba_id=${config.waba_id}`
    try {
      const delivery = start === end ? null : await readWhatsAppDeliveryAnalytics({
        wabaId: config.waba_id,
        phoneNumberId: config.phone_number_id,
        accessToken: decrypt(config.access_token),
      }, start, end)
      return reply({ state: delivery ? 'ready' : 'no_data', delivery, managerUrl: accountManagerUrl })
    } catch {
      return reply({ state: 'unavailable', delivery: null, managerUrl: accountManagerUrl })
    }
  } catch (error) {
    return toErrorResponse(error)
  }
}
