import { afterEach, describe, expect, it, vi } from 'vitest'
import { readWhatsAppDeliveryAnalytics, readWhatsAppTemplateComparison } from './meta-analytics'

const CONFIG = { wabaId: '123', phoneNumberId: '456', accessToken: 'account-token' }

afterEach(() => vi.unstubAllGlobals())

describe('WhatsApp delivery analytics', () => {
  it('asks Meta for outbound data on the connected phone and divides the raw counts at the dashboard', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ display_phone_number: '+92 300 1234567' }))
      .mockResolvedValueOnce(Response.json({ analytics: {
        phone_numbers: ['923001234567'],
        data_points: [{ sent: 20, delivered: 16 }, { sent: 100, delivered: 70 }],
      } }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(readWhatsAppDeliveryAnalytics(CONFIG, 100, 90000)).resolves.toEqual({ sent: 120, delivered: 86 })
    const [url, options] = fetchMock.mock.calls[1]
    expect(url.origin).toBe('https://graph.facebook.com')
    expect(url.pathname).toBe('/v27.0/123')
    expect(url.searchParams.get('fields')).toBe('analytics.start(100).end(90000).granularity(DAY).phone_numbers(["923001234567"]).product_types([0,2])')
    expect(url.searchParams.has('access_token')).toBe(false)
    expect(options.headers.Authorization).toBe('Bearer account-token')
  })

  it('rejects returned analytics that include another phone number', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ display_phone_number: '+923001234567' }))
      .mockResolvedValueOnce(Response.json({ analytics: { phone_numbers: ['923001234567', '923001234568'], data_points: [] } })))
    await expect(readWhatsAppDeliveryAnalytics(CONFIG, 100, 90000)).rejects.toThrow('scope did not match')
  })

  it('distinguishes empty traffic from missing delivery counts', async () => {
    const phone = () => Response.json({ display_phone_number: '+923001234567' })
    const analytics = (data_points: unknown) => Response.json({ analytics: { phone_numbers: ['923001234567'], data_points } })
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(phone()).mockResolvedValueOnce(analytics([]))
      .mockResolvedValueOnce(phone()).mockResolvedValueOnce(analytics(undefined))
      .mockResolvedValueOnce(phone()).mockResolvedValueOnce(analytics([{ sent: 1 }])))
    await expect(readWhatsAppDeliveryAnalytics(CONFIG, 100, 1000)).resolves.toEqual({ sent: 0, delivered: 0 })
    await expect(readWhatsAppDeliveryAnalytics(CONFIG, 100, 1000)).resolves.toBeNull()
    await expect(readWhatsAppDeliveryAnalytics(CONFIG, 100, 1000)).rejects.toThrow('invalid delivery counts')
  })
})

describe('WhatsApp template comparison', () => {
  it('preserves Meta’s relative block ranking and spam as a block reason', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [
      { metric: 'BLOCK_RATE', type: 'RELATIVE', order_by_relative_metric: ['222', '111'] },
      { metric: 'TOP_BLOCK_REASON', type: 'STRING_VALUES', string_values: [
        { key: '111', value: 'SPAM' }, { key: '333', value: 'OTHER' },
      ] },
    ] }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(readWhatsAppTemplateComparison('token', ['111', '222'], 7, 1797009000000)).resolves.toEqual({
      lowerBlockRateId: '222', reasons: { '111': 'SPAM' },
    })
    const url = fetchMock.mock.calls[0][0] as URL
    expect(url.pathname).toBe('/v27.0/111/compare')
    expect(url.searchParams.get('template_ids')).toBe('["222"]')
    expect(Number(url.searchParams.get('end')) - Number(url.searchParams.get('start'))).toBe(7 * 86_400)
  })
})
