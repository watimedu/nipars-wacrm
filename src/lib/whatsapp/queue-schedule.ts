export const WORKER_WAKE_LEAD_MS = 30 * 60 * 1000;

export type QueueState = 'paused' | 'sleeping' | 'warming_up' | 'active' | 'idle';

export type QueuePauseReason =
  | 'global'
  | 'manual'
  | 'quality'
  | 'quota'
  | 'rate_limit'
  | 'scheduled'
  | 'retry'
  | null;

export interface QueueScheduleInput {
  nowMs: number;
  campaignStatus: string;
  scheduledAt: string | null;
  pendingCount: number;
  processingCount: number;
  isGloballyPaused: boolean;
  isQualityHeld?: boolean;
  cooldownUntil: string | null;
  nextRetryAt: string | null;
  dailyRemaining: number | null;
  nextSlotAt: string | null;
  forecastNextStartAt: string | null;
}

export interface QueueScheduleSummary {
  queueState: QueueState;
  pauseReason: QueuePauseReason;
  nextResumeAt: string | null;
  wakeAt: string | null;
  canSendNow: boolean;
}

function parseFutureIso(value: string | null | undefined, nowMs: number): { iso: string; ms: number } | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= nowMs) return null;
  return { iso: new Date(ms).toISOString(), ms };
}

/**
 * Derive the user-facing delivery queue schedule for one broadcast.
 *
 * Mirrors the backend worker's 30-minute lead window: while a campaign is
 * waiting on the rolling 24-hour quota, a Meta rate-limit cooldown, a retry
 * backoff, or its scheduled start time, the system stays sleeping (paused)
 * until 30 minutes before `nextResumeAt`, wakes to verify quotas during that
 * 30-minute window (`warming_up`), and only offers active sending once due.
 */
export function computeQueueSchedule(input: QueueScheduleInput): QueueScheduleSummary {
  const {
    nowMs,
    campaignStatus,
    scheduledAt,
    pendingCount,
    processingCount,
    isGloballyPaused,
    isQualityHeld,
    cooldownUntil,
    nextRetryAt,
    dailyRemaining,
    nextSlotAt,
    forecastNextStartAt,
  } = input;

  if (campaignStatus === 'cancelled') {
    return {
      queueState: 'idle',
      pauseReason: null,
      nextResumeAt: null,
      wakeAt: null,
      canSendNow: false,
    };
  }

  if (isGloballyPaused) {
    return {
      queueState: 'paused',
      pauseReason: 'global',
      nextResumeAt: null,
      wakeAt: null,
      canSendNow: false,
    };
  }

  if (campaignStatus === 'paused') {
    return {
      queueState: 'paused',
      pauseReason: 'manual',
      nextResumeAt: null,
      wakeAt: null,
      canSendNow: false,
    };
  }

  if (pendingCount === 0 && processingCount === 0) {
    return {
      queueState: 'idle',
      pauseReason: null,
      nextResumeAt: null,
      wakeAt: null,
      canSendNow: false,
    };
  }

  if (isQualityHeld) {
    return { queueState: 'paused', pauseReason: 'quality', nextResumeAt: null, wakeAt: null, canSendNow: false };
  }

  const quotaBlocked = pendingCount > 0 && dailyRemaining === 0;
  const scheduledBlocker = campaignStatus === 'scheduled' ? parseFutureIso(scheduledAt, nowMs) : null;
  const cooldownBlocker = parseFutureIso(cooldownUntil, nowMs);
  const retryBlocker = parseFutureIso(nextRetryAt, nowMs);
  const quotaBlocker = quotaBlocked
    ? (parseFutureIso(nextSlotAt, nowMs) ?? parseFutureIso(forecastNextStartAt, nowMs))
    : null;

  const blockers: { reason: Exclude<QueuePauseReason, null>; iso: string; ms: number }[] = [];
  if (scheduledBlocker) blockers.push({ reason: 'scheduled', ...scheduledBlocker });
  if (cooldownBlocker) blockers.push({ reason: 'rate_limit', ...cooldownBlocker });
  if (quotaBlocker) blockers.push({ reason: 'quota', ...quotaBlocker });
  if (retryBlocker) blockers.push({ reason: 'retry', ...retryBlocker });

  if (blockers.length === 0 && !quotaBlocked) {
    return {
      queueState: 'active',
      pauseReason: null,
      nextResumeAt: null,
      wakeAt: null,
      canSendNow: campaignStatus === 'sending' && pendingCount > 0,
    };
  }

  let latest: (typeof blockers)[number] | null = null;
  for (const blocker of blockers) {
    if (!latest || blocker.ms > latest.ms) latest = blocker;
  }

  const nextResumeAt = latest?.iso ?? null;
  const wakeAtMs = latest ? latest.ms - WORKER_WAKE_LEAD_MS : null;
  const wakeAt = wakeAtMs !== null ? new Date(wakeAtMs).toISOString() : null;
  const pauseReason: QueuePauseReason = latest?.reason ?? (quotaBlocked ? 'quota' : null);

  const queueState: QueueState =
    wakeAtMs !== null && wakeAtMs <= nowMs ? 'warming_up' : 'sleeping';

  return {
    queueState,
    pauseReason,
    nextResumeAt,
    wakeAt,
    canSendNow: false,
  };
}
