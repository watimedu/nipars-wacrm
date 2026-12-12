import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MetaAnalyticsError } from '@/lib/whatsapp/meta-analytics'
import { GET } from './route'

const h = vi.hoisted(() => ({
  from: vi.fn(), select: vi.fn(), eq: vi.fn(), not: vi.fn(), in: vi.fn(),
  loadConfig: vi.fn(), compare: vi.fn(),
}))

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({ accountId: 'college-a', supabase: { from: h.from } }),
  toErrorResponse: () => new Response(null, { status: 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }), rateLimitResponse: vi.fn(), RATE_LIMITS: {},
}))
vi.mock('@/lib/whatsapp/analytics-config', () => ({ loadWhatsAppAnalyticsConfig: h.loadConfig }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'meta-token' }))
vi.mock('@/lib/whatsapp/meta-analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/meta-analytics')>()),
  readWhatsAppTemplateComparison: h.compare,
}))

const FIRST = '11111111-1111-4111-8111-111111111111'
const SECOND = '22222222-2222-4222-8222-222222222222'
const request = () => new Request(`http://localhost/api/whatsapp/analytics/templates?first=${FIRST}&second=${SECOND}&days=7`)

beforeEach(() => {
  vi.clearAllMocks()
  h.from.mockReturnValue({ select: h.select })
  h.select.mockReturnValue({ eq: h.eq })
  h.eq.mockReturnValue({ eq: h.eq, not: h.not })
  h.not.mockReturnValue({ in: h.in })
  h.loadConfig.mockResolvedValue({ access_token: 'encrypted' })
  h.in.mockResolvedValue({ data: [
    { id: FIRST, meta_template_id: '10001' }, { id: SECOND, meta_template_id: '10002' },
  ], error: null })
})

describe('Dashboard WhatsApp template comparison', () => {
  it('uses only approved templates for the authenticated account and returns CRM template IDs', async () => {
    h.compare.mockResolvedValue({ lowerBlockRateId: '10002', reasons: { '10001': 'SPAM' } })

    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(h.eq).toHaveBeenCalledWith('account_id', 'college-a')
    expect(h.eq).toHaveBeenCalledWith('status', 'APPROVED')
    expect(h.loadConfig).toHaveBeenCalledWith('college-a')
    expect(h.compare).toHaveBeenCalledWith('meta-token', ['10001', '10002'], 7)
    await expect(response.json()).resolves.toEqual({
      state: 'ready', lowerBlockRateId: SECOND, reasons: { [FIRST]: 'SPAM', [SECOND]: null },
    })
  })

  it('keeps Meta credentials and requests out of a comparison with a foreign template', async () => {
    h.in.mockResolvedValue({ data: [{ id: FIRST, meta_template_id: '10001' }], error: null })

    expect((await GET(request())).status).toBe(404)
    expect(h.loadConfig).not.toHaveBeenCalled()
    expect(h.compare).not.toHaveBeenCalled()
  })

  it('distinguishes Meta’s volume threshold from a comparison result', async () => {
    h.compare.mockRejectedValue(new MetaAnalyticsError(400, 2388133))

    await expect((await GET(request())).json()).resolves.toEqual({ state: 'insufficient_volume' })
  })
})
