import { describe, expect, it } from 'vitest';

import { computeQueueSchedule, WORKER_WAKE_LEAD_MS } from './queue-schedule';

const NOW = Date.parse('2026-12-11T15:00:00.000Z');

function baseInput(overrides: Partial<Parameters<typeof computeQueueSchedule>[0]> = {}) {
  return {
    nowMs: NOW,
    campaignStatus: 'sending',
    scheduledAt: null,
    pendingCount: 50,
    processingCount: 0,
    isGloballyPaused: false,
    cooldownUntil: null,
    nextRetryAt: null,
    dailyRemaining: 100,
    nextSlotAt: null,
    forecastNextStartAt: null,
    ...overrides,
  };
}

describe('computeQueueSchedule', () => {
  it('shows a quality hold without promising an estimated resume time', () => {
    expect(computeQueueSchedule(baseInput({ isQualityHeld: true }))).toEqual({
      queueState: 'paused', pauseReason: 'quality', nextResumeAt: null, wakeAt: null, canSendNow: false,
    });
  });

  it('marks an eligible sending campaign active and allows Send now', () => {
    expect(computeQueueSchedule(baseInput())).toEqual({
      queueState: 'active',
      pauseReason: null,
      nextResumeAt: null,
      wakeAt: null,
      canSendNow: true,
    });
  });

  it('sleeps while waiting for rolling 24h quota and wakes 30 minutes before', () => {
    const nextSlot = '2026-12-11T18:00:00.000Z';
    expect(
      computeQueueSchedule(baseInput({ dailyRemaining: 0, nextSlotAt: nextSlot })),
    ).toEqual({
      queueState: 'sleeping',
      pauseReason: 'quota',
      nextResumeAt: nextSlot,
      wakeAt: new Date(Date.parse(nextSlot) - WORKER_WAKE_LEAD_MS).toISOString(),
      canSendNow: false,
    });
  });

  it('switches to warming_up exactly 30 minutes before nextResumeAt and still hides Send now', () => {
    const nextSlot = '2026-12-11T15:30:00.000Z';
    expect(
      computeQueueSchedule(baseInput({ dailyRemaining: 0, nextSlotAt: nextSlot })),
    ).toEqual({
      queueState: 'warming_up',
      pauseReason: 'quota',
      nextResumeAt: nextSlot,
      wakeAt: '2026-12-11T15:00:00.000Z',
      canSendNow: false,
    });
  });

  it('falls back to forecast start time when nextSlotAt is unavailable', () => {
    const forecastStart = '2026-12-12T04:00:00.000Z';
    expect(
      computeQueueSchedule(
        baseInput({ dailyRemaining: 0, nextSlotAt: null, forecastNextStartAt: forecastStart }),
      ),
    ).toEqual({
      queueState: 'sleeping',
      pauseReason: 'quota',
      nextResumeAt: forecastStart,
      wakeAt: '2026-12-12T03:30:00.000Z',
      canSendNow: false,
    });
  });

  it('stays sleeping with null timestamps when quota is full and no estimate exists yet', () => {
    expect(computeQueueSchedule(baseInput({ dailyRemaining: 0 }))).toEqual({
      queueState: 'sleeping',
      pauseReason: 'quota',
      nextResumeAt: null,
      wakeAt: null,
      canSendNow: false,
    });
  });

  it('uses the latest blocker when cooldown and quota both delay sending', () => {
    const cooldownUntil = '2026-12-11T16:00:00.000Z';
    const nextSlotAt = '2026-12-11T19:00:00.000Z';
    expect(
      computeQueueSchedule(baseInput({ dailyRemaining: 0, cooldownUntil, nextSlotAt })),
    ).toEqual({
      queueState: 'sleeping',
      pauseReason: 'quota',
      nextResumeAt: nextSlotAt,
      wakeAt: '2026-12-11T18:30:00.000Z',
      canSendNow: false,
    });
  });

  it('reports scheduled campaigns as sleeping until 30 minutes before scheduledAt', () => {
    const scheduledAt = '2026-12-11T17:00:00.000Z';
    expect(
      computeQueueSchedule(baseInput({ campaignStatus: 'scheduled', scheduledAt })),
    ).toEqual({
      queueState: 'sleeping',
      pauseReason: 'scheduled',
      nextResumeAt: scheduledAt,
      wakeAt: '2026-12-11T16:30:00.000Z',
      canSendNow: false,
    });

    expect(
      computeQueueSchedule(
        baseInput({ campaignStatus: 'scheduled', scheduledAt: '2026-12-11T15:20:00.000Z' }),
      ),
    ).toEqual({
      queueState: 'warming_up',
      pauseReason: 'scheduled',
      nextResumeAt: '2026-12-11T15:20:00.000Z',
      wakeAt: '2026-12-11T14:50:00.000Z',
      canSendNow: false,
    });
  });

  it('reports paused and idle states accurately', () => {
    expect(computeQueueSchedule(baseInput({ isGloballyPaused: true }))).toMatchObject({
      queueState: 'paused',
      pauseReason: 'global',
      canSendNow: false,
    });
    expect(computeQueueSchedule(baseInput({ campaignStatus: 'paused' }))).toMatchObject({
      queueState: 'paused',
      pauseReason: 'manual',
      canSendNow: false,
    });
    expect(computeQueueSchedule(baseInput({ pendingCount: 0, processingCount: 0 }))).toMatchObject({
      queueState: 'idle',
      pauseReason: null,
      canSendNow: false,
    });
  });
});
