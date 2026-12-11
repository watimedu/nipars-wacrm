import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOutboundQualityHold } from './outbound-quality';

const readQuality = vi.hoisted(() => vi.fn());
vi.mock('./meta-api', () => ({ getPhoneNumberQuality: readQuality }));

beforeEach(() => {
  readQuality.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-11T16:00:00Z'));
});

afterEach(() => vi.useRealTimers());

describe('outbound WhatsApp quality policy', () => {
  it('checks each sender independently and reopens a held sender after a fresh Green rating', async () => {
    readQuality.mockResolvedValueOnce('YELLOW').mockResolvedValueOnce('GREEN').mockResolvedValueOnce('GREEN');

    await expect(getOutboundQualityHold('100', 'token-a', null, true)).resolves.toBe('phone_quality');
    await expect(getOutboundQualityHold('200', 'token-b', null, true)).resolves.toBeNull();
    await expect(getOutboundQualityHold('100', 'token-a', null, true)).resolves.toBe('phone_quality');
    expect(readQuality).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(60_000);
    await expect(getOutboundQualityHold('100', 'token-a', null, true)).resolves.toBeNull();
  });

  it('holds marketing and unsynced templates if Meta cannot verify Green', async () => {
    readQuality.mockResolvedValueOnce('RED').mockRejectedValueOnce(new Error('Meta unavailable'));

    await expect(getOutboundQualityHold('300', 'token-c', { category: 'Marketing' })).resolves.toBe('phone_quality');
    await expect(getOutboundQualityHold('400', 'token-d', null)).resolves.toBe('phone_unverified');
  });

  it('holds degraded or unavailable templates and lets eligible individual utility messages through', async () => {
    await expect(getOutboundQualityHold('500', 'token-e', { category: 'Utility', quality_score: 'YELLOW' })).resolves.toBe('template_quality');
    await expect(getOutboundQualityHold('500', 'token-e', { category: 'Utility', status: 'PAUSED' })).resolves.toBe('template_unavailable');
    await expect(getOutboundQualityHold('500', 'token-e', { category: 'Utility', quality_score: 'GREEN' })).resolves.toBeNull();
    expect(readQuality).not.toHaveBeenCalled();
  });
});
