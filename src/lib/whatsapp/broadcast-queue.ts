// ============================================================
// Persistent server-side broadcast queue — contract requirement 4.
//
// A broadcast is "queued" when its status is 'sending' (or 'scheduled'
// and due) and it has 'pending' recipient rows. drainBroadcast() sends
// them from the server, so nothing depends on a browser tab staying open:
//
//  * Lease  — broadcasts.delivery_locked_at is claimed with a short lease
//             and renewed while working, so two workers never send the
//             same campaign; a crashed worker's lease simply expires.
//  * Pacing — at most 15 recipients per pass, at least 1.2 s apart.
//             A sender lease serializes campaigns for one account.
//  * Retry  — Meta rate-limit / temporary errors and network failures are
//             retried with growing back-off (up to MAX_ATTEMPTS); permanent
//             errors fail at once with Meta's message. A rate-limit error
//             also pauses the sender across campaigns and worker ticks.
//  * Crash recovery — a row still marked attempt_started_at when a new
//             lease is taken was in flight when the previous worker died.
//             Meta may have delivered it, so it is not resent (no
//             duplicates): it's failed with that reason, and can be
//             retried deliberately ("Retry failed").
//  * Consent — re-checked for every pass (contract requirement 3).
//  * Kill switch — BROADCAST_SENDING_PAUSED=true stops all sending.
//
// Entry points: the dashboard's "Send now" (POST .../[id]/queue) runs one
// pass immediately; /api/broadcasts/worker (every minute) is the safety
// net that resumes anything left — retries, interrupted passes, scheduled
// campaigns.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

import { loadBroadcastEligibility } from '@/lib/contacts/consent-server';
import { decrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError, sendTemplateMessage } from '@/lib/whatsapp/meta-api';
import { RATE_LIMIT_CODES, TEMPORARY_CODES, UNDELIVERABLE_CODE } from '@/lib/whatsapp/meta-error-explain';
import {
  isValidE164,
  sanitizePhoneForMeta,
} from '@/lib/whatsapp/phone-utils';
import { getDailyMessageCap } from '@/lib/whatsapp/broadcast-daily-cap';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { ensureTemplateHeaderMedia } from '@/lib/whatsapp/template-header-media';
import { getOutboundQualityHold, type QualityHold } from '@/lib/whatsapp/outbound-quality';
import { loadBroadcastReadiness, RECIPIENT_PREFLIGHT_MESSAGES, UNKNOWN_OUTCOME_PREFIX } from '@/lib/whatsapp/recipient-preflight';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import { finalizeBroadcastStatus } from '@/lib/whatsapp/broadcast-core';

export const QUEUE_LEASE_MS = 2 * 60 * 1000;
export const LEASE_RENEW_MS = 30 * 1000;
export const MAX_ATTEMPTS = 3;
export const RATE_LIMIT_BACKOFF_SECONDS = [900, 1800, 3600, 7200];
const MAX_RATE_LIMIT_ATTEMPTS = RATE_LIMIT_BACKOFF_SECONDS.length + 1;
export const QUEUE_BATCH_SIZE = 15;
const FIRST_SENDS_PER_PASS = 5;
const MIN_PACING_MS = 1200;
const META_REQUEST_TIMEOUT_MS = 10_000;
/** Wait before attempt 2, 3, … */
export const RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];

export const INTERRUPTED_MESSAGE =
  `${UNKNOWN_OUTCOME_PREFIX} sending was interrupted mid-send. Not resent automatically to avoid a duplicate — use "Retry failed" to send again.`;

const SEND_BLOCK_MESSAGES = {
  excluded: 'Not sent: number is on the opt-out / exclusion list',
  no_consent: 'Not sent: no recorded consent for this contact',
  undeliverable: RECIPIENT_PREFLIGHT_MESSAGES.undeliverable,
  unverified: 'Not sent: record the source and date of the contact’s opt-in before starting a first WhatsApp broadcast.',
  awaiting_delivery: 'Not sent: an earlier send has no confirmed delivery. Wait for a delivery receipt or ask the contact to message your business number.',
  template_not_approved: 'Not sent: sync and select a Meta-approved template in the requested language for this first send.',
} as const;

export function sendRatePerSecond(): number {
  const raw = Number(process.env.BROADCAST_MESSAGES_PER_SECOND);
  const ceiling = 1000 / MIN_PACING_MS;
  if (!Number.isFinite(raw) || raw <= 0) return ceiling;
  return Math.min(Math.max(raw, 0.1), ceiling);
}

export function isSendingPaused(): boolean {
  return (process.env.BROADCAST_SENDING_PAUSED ?? '').toLowerCase() === 'true';
}

export type SendErrorKind = 'rate_limited' | 'transient' | 'permanent';

/** Classify a send failure for the retry policy. */
export function classifySendError(err: unknown): SendErrorKind {
  if (err instanceof MetaApiError) {
    if (err.code === UNDELIVERABLE_CODE) return 'permanent';
    if (err.code !== null && RATE_LIMIT_CODES.has(err.code)) return 'rate_limited';
    if (err.httpStatus === 429) return 'rate_limited';
    if (err.code !== null && TEMPORARY_CODES.has(err.code)) return 'transient';
    if (err.httpStatus >= 500) return 'transient';
    return 'permanent';
  }
  // fetch() network failure, timeout, DNS — not an answer from Meta.
  return 'transient';
}

export function backoffFor(attempt: number): number {
  return RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length) - 1] ?? RETRY_BACKOFF_MS.at(-1)!;
}

export interface QueueDeps {
  send?: typeof sendTemplateMessage;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  batchSize?: number;
}

export interface DrainResult {
  broadcastId: string;
  accountId?: string;
  skipped?: 'locked' | 'not_due' | 'paused' | 'not_configured' | 'sender_unavailable' | 'quality_hold';
  qualityHold?: QualityHold;
  sent: number;
  claimed: number;
  failed: number;
  retrying: number;
  recoveredInterrupted: number;
  /** Pending rows left when the pass ended (retries + not reached). */
  remaining: number;
  finished: boolean;
}

export interface WorkerPlan {
  broadcastIds: string[];
  blockedQuotas: { accountId: string; used: number; cap: number; remaining: number }[];
  // Optional during a rolling deployment with the previous database function.
  nextWorkAt?: string | null;
  wakeAt?: string | null;
}

interface QueueRow {
  id: string;
  contact_id: string | null;
  attempt_count: number | null;
  template_params: unknown;
  contact: { phone?: string | null } | { phone?: string | null }[] | null;
}

function rowPhone(row: QueueRow): string {
  const c = Array.isArray(row.contact) ? row.contact[0] : row.contact;
  return sanitizePhoneForMeta(c?.phone ?? '');
}

/** Claim the queue lease; true when this worker now owns the broadcast. */
export async function claimQueueLease(db: SupabaseClient, broadcastId: string, nowMs: number): Promise<boolean> {
  const cutoff = new Date(nowMs - QUEUE_LEASE_MS).toISOString();
  const { data, error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: new Date(nowMs).toISOString() })
    .eq('id', broadcastId)
    .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${cutoff}`)
    .select('id');
  if (error) throw new Error(`lease claim failed: ${error.message}`);
  return (data ?? []).length > 0;
}

async function setLease(db: SupabaseClient, broadcastId: string, value: string | null) {
  const { error } = await db.from('broadcasts').update({ delivery_locked_at: value }).eq('id', broadcastId);
  if (error) throw new Error(`lease update failed: ${error.message}`);
}

type SenderUpdate = { cooldown_until: string | null; rate_limit_code: number | null; rate_limit_count: number };

async function updateRecipient(db: SupabaseClient, id: string, values: Record<string, unknown>): Promise<boolean> {
  const { data, error } = await db.from('broadcast_recipients')
    .update(values).eq('id', id).eq('status', 'pending').select('id');
  if (error) throw new Error(`recipient update failed: ${error.message}`);
  return (data ?? []).length > 0;
}

type SendPreparation = 'started' | 'unavailable' | 'excluded' | 'no_consent';

function rpcMissing(code: string | undefined): boolean {
  return code === 'PGRST202' || code === '42883';
}

async function prepareQueueSend(db: SupabaseClient, accountId: string, args: {
  p_recipient_id: string;
  p_claim_token: string;
  p_phone: string;
  p_default_cap: number;
}): Promise<SendPreparation> {
  const { data, error } = await db.rpc('prepare_whatsapp_queue_send', args);
  if (!error) return data as SendPreparation;
  if (!rpcMissing(error.code)) throw new Error(`recipient attempt reservation failed: ${error.message}`);

  // A copied CRM can deploy shared code before applying its own migration.
  const eligibility = await loadBroadcastEligibility(db, accountId, [args.p_phone], { checkDeliveryHistory: false });
  const allowed = eligibility(args.p_phone);
  if (!allowed.eligible) return allowed.reason === 'excluded' ? 'excluded' : 'no_consent';
  const { data: started, error: startError } = await db.rpc('begin_whatsapp_queue_send', args);
  if (startError) throw new Error(`recipient attempt reservation failed: ${startError.message}`);
  return started ? 'started' : 'unavailable';
}

async function confirmQueueSend(db: SupabaseClient, id: string, token: string, messageId: string, sentAt: string) {
  const { error } = await db.rpc('confirm_whatsapp_queue_send', {
    p_recipient_id: id, p_claim_token: token, p_message_id: messageId, p_sent_at: sentAt,
  });
  if (!error) return;
  if (!rpcMissing(error.code)) throw new Error(`recipient send confirmation failed: ${error.message}`);

  const { error: usageError } = await db.from('whatsapp_queue_daily_usage').update({ used_at: sentAt })
    .eq('recipient_id', id).eq('claim_token', token);
  if (usageError) console.error('[broadcast-queue] usage confirmation failed:', usageError.message);
  await updateRecipient(db, id, {
    status: 'sent', sent_at: sentAt, whatsapp_message_id: messageId,
    error_message: null, attempt_started_at: null, next_attempt_at: null,
    queue_rate_limited: false, queue_error_at: null,
  });
}

/**
 * Send what is due for one broadcast until `deadlineMs`. Safe to call
 * concurrently from anywhere — only the lease holder sends.
 */
export async function drainBroadcast(
  db: SupabaseClient,
  broadcastId: string,
  deadlineMs: number,
  deps: QueueDeps = {},
): Promise<DrainResult> {
  const send = deps.send ?? sendTemplateMessage;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const result: DrainResult = {
    broadcastId, sent: 0, claimed: 0, failed: 0, retrying: 0, recoveredInterrupted: 0, remaining: 0, finished: false,
  };

  if (isSendingPaused()) return { ...result, skipped: 'paused' };
  const { data: broadcast, error: bcErr } = await db
    .from('broadcasts')
    .select('id, account_id, status, scheduled_at, template_name, template_language, send_params')
    .eq('id', broadcastId)
    .maybeSingle();
  if (bcErr || !broadcast) throw new Error(`broadcast ${broadcastId} not loadable`);
  result.accountId = broadcast.account_id;
  if (broadcast.status === 'scheduled') {
    if (broadcast.scheduled_at && Date.parse(broadcast.scheduled_at) > now()) {
      return { ...result, skipped: 'not_due' };
    }
  } else if (broadcast.status !== 'sending') {
    return { ...result, skipped: 'not_due', finished: true };
  }

  const { data: config } = await db
    .from('whatsapp_config')
    .select('phone_number_id, access_token')
    .eq('account_id', broadcast.account_id)
    .maybeSingle();
  if (!config) return { ...result, skipped: 'not_configured' };
  const accessToken = decrypt(config.access_token);
  const resolved = await resolveTemplateRow(db, broadcast.account_id, broadcast.template_name, broadcast.template_language, { loadHeaderMedia: false });
  if (resolved.malformed) return { ...result, skipped: 'not_configured' };
  // Check before leasing or updating any rows so a quality hold leaves the queue intact.
  const qualityHold = await getOutboundQualityHold(config.phone_number_id, accessToken, resolved.row, true);
  if (qualityHold) return { ...result, skipped: 'quality_hold', qualityHold };
  if (now() >= deadlineMs) return result;
  if (!(await claimQueueLease(db, broadcastId, now()))) return { ...result, skipped: 'locked' };

  let senderAccount: string | null = null;
  let senderUpdate: SenderUpdate | null = null;
  const senderToken = randomUUID();
  try {
    if (broadcast.status === 'scheduled') {
      const transition = db.from('broadcasts').update({ status: 'sending' })
        .eq('id', broadcastId).eq('status', 'scheduled');
      if (broadcast.scheduled_at) transition.eq('scheduled_at', broadcast.scheduled_at);
      else transition.is('scheduled_at', null);
      const { data, error } = await transition.select('id');
      if (error) throw new Error(`scheduled broadcast transition failed: ${error.message}`);
      if (!data?.length) return { ...result, skipped: 'not_due' };
    }

    const { data: sender, error: senderError } = await db.rpc('claim_broadcast_queue_sender', {
      p_account_id: broadcast.account_id,
      p_token: senderToken,
      p_locked_until: new Date(deadlineMs + META_REQUEST_TIMEOUT_MS).toISOString(),
    }).maybeSingle();
    if (senderError) throw new Error(`sender lease claim failed: ${senderError.message}`);
    if (!sender) return { ...result, skipped: 'sender_unavailable' };
    senderAccount = broadcast.account_id;
    const rateLimitCount = Number((sender as { rate_limit_count: number }).rate_limit_count);

    // Crash recovery: rows a dead worker left mid-send.
    const { data: interrupted, error: interruptedError } = await db
      .from('broadcast_recipients')
      .update({ status: 'failed', error_message: INTERRUPTED_MESSAGE, attempt_started_at: null,
        next_attempt_at: null, queue_rate_limited: false, queue_error_at: new Date(now()).toISOString() })
      .eq('broadcast_id', broadcastId)
      .eq('status', 'pending')
      .not('attempt_started_at', 'is', null)
      .select('id');
    if (interruptedError) throw new Error(`recipient recovery failed: ${interruptedError.message}`);
    result.recoveredInterrupted = interrupted?.length ?? 0;

    const template = resolved.row ? await ensureTemplateHeaderMedia(resolved.row) : undefined;
    const messageParams = (broadcast.send_params ?? undefined) as SendTimeParams | undefined;

    const pacingMs = Math.ceil(1000 / sendRatePerSecond());
    const dailyCap = getDailyMessageCap();
    let lastRenew = now();
    if (now() < deadlineMs) {
      const { data: claims, error: claimError } = await db.rpc('claim_whatsapp_batch', {
        batch_limit: deps.batchSize ?? QUEUE_BATCH_SIZE, daily_cap: dailyCap,
        p_broadcast_id: broadcastId, p_claim_token: senderToken,
      });
      if (claimError) throw new Error(`batch claim failed: ${claimError.message}`);
      const claimed = (claims ?? []) as { id: string; phone: string }[];
      const ids = claimed.map((row) => row.id);
      result.claimed = ids.length;
      const recipientsById = new Map<string, QueueRow>();
      if (ids.length > 0) {
        const { data: rows, error: rowsErr } = await db.from('broadcast_recipients')
          .select('id, contact_id, attempt_count, template_params, contact:contacts(phone)')
          .eq('broadcast_id', broadcastId).eq('status', 'pending').in('id', ids);
        if (rowsErr) throw new Error(`recipient load failed: ${rowsErr.message}`);
        for (const row of (rows ?? []) as QueueRow[]) recipientsById.set(row.id, row);
      }
      const readiness = await loadBroadcastReadiness(db, broadcast.account_id,
        [...recipientsById.values()].flatMap((row) => row.contact_id ? [row.contact_id] : []));
      const firstSendPhones = new Set<string>();
      const approvedTemplate = resolved.row?.status === 'APPROVED'
        && resolved.row.language?.toLowerCase() === resolved.language.toLowerCase();
      for (const claim of claimed) {
        const row = recipientsById.get(claim.id);
        if (!row) continue;
        if (now() >= deadlineMs || isSendingPaused()) break;
        if (now() - lastRenew > LEASE_RENEW_MS) {
          await setLease(db, broadcastId, new Date(now()).toISOString());
          lastRenew = now();
        }

        const phone = rowPhone(row);
        // A contact can change between claiming the batch and loading it.
        // The next batch can reserve the new number after this lease ends.
        if (phone !== claim.phone) continue;
        if (!isValidE164(phone)) {
          if (await updateRecipient(db, row.id, { status: 'failed', error_message: 'No valid phone number on contact',
            next_attempt_at: null, queue_rate_limited: false, queue_error_at: new Date(now()).toISOString() })) result.failed++;
          continue;
        }
        const status = (row.contact_id && readiness.get(row.contact_id)) || 'unverified';
        const firstSend = status === 'first_send';
        let blocked: keyof typeof SEND_BLOCK_MESSAGES | undefined;
        if (firstSend) {
          if (!approvedTemplate) blocked = 'template_not_approved';
          else if (firstSendPhones.size >= FIRST_SENDS_PER_PASS || firstSendPhones.has(phone)) continue;
        } else if (status !== 'verified') {
          blocked = status;
        }
        const preparation = blocked ?? await prepareQueueSend(db, broadcast.account_id, {
          p_recipient_id: row.id, p_claim_token: senderToken, p_phone: phone, p_default_cap: dailyCap,
        });
        if (preparation !== 'started' && preparation !== 'unavailable') {
          if (await updateRecipient(db, row.id, {
            status: 'failed',
            error_message: SEND_BLOCK_MESSAGES[preparation],
            next_attempt_at: null,
            queue_skipped_opt_out: preparation === 'excluded',
            queue_rate_limited: false,
            queue_error_at: new Date(now()).toISOString(),
          })) result.failed++;
          continue;
        }

        if (preparation !== 'started') continue;
        const attempt = (row.attempt_count ?? 0) + 1;
        if (now() >= deadlineMs) {
          await updateRecipient(db, row.id, { attempt_started_at: null, attempt_count: attempt - 1 });
          const { error } = await db.from('whatsapp_queue_daily_usage').delete()
            .eq('recipient_id', row.id).eq('claim_token', senderToken);
          if (error) throw new Error(`unused quota release failed: ${error.message}`);
          break;
        }

        if (firstSend) firstSendPhones.add(phone);
        const params = Array.isArray(row.template_params)
          ? row.template_params.filter((p): p is string => typeof p === 'string')
          : [];
        let messageId: string | null = null;
        let lastErr: unknown = null;
        const signal = AbortSignal.timeout(Math.max(1, Math.min(META_REQUEST_TIMEOUT_MS, deadlineMs - now())));
        try {
          const res = await send({
            accountId: broadcast.account_id,
            phoneNumberId: config.phone_number_id,
            accessToken,
            to: phone,
            templateName: broadcast.template_name,
            language: resolved.language,
            template,
            params,
            messageParams,
            signal,
          });
          messageId = res.messageId;
        } catch (err) {
          lastErr = err;
        }

        if (messageId) {
          const sentAt = new Date(now()).toISOString();
          await confirmQueueSend(db, row.id, senderToken, messageId, sentAt);
          result.sent++;
        } else {
          const kind = classifySendError(lastErr);
          const message = lastErr instanceof Error ? lastErr.message : 'Unknown error';
          const undeliverable = lastErr instanceof MetaApiError && lastErr.code === UNDELIVERABLE_CODE;
          const rateLimited = kind === 'rate_limited';
          const unknownOutcome = signal.aborted || (firstSend && kind === 'transient'
            && (!(lastErr instanceof MetaApiError) || lastErr.httpStatus >= 500));
          const maxAttempts = rateLimited ? MAX_RATE_LIMIT_ATTEMPTS : MAX_ATTEMPTS;
          const errorAt = new Date(now()).toISOString();
          let rateLimitedUntil: string | null = null;
          if (rateLimited) {
            const backoff = RATE_LIMIT_BACKOFF_SECONDS[Math.min(rateLimitCount, RATE_LIMIT_BACKOFF_SECONDS.length - 1)] * 1000;
            rateLimitedUntil = new Date(now() + backoff).toISOString();
            senderUpdate = {
              cooldown_until: rateLimitedUntil,
              rate_limit_code: lastErr instanceof MetaApiError ? lastErr.code ?? lastErr.httpStatus : null,
              rate_limit_count: Math.min(rateLimitCount + 1, 4),
            };
            // Persist the pause even if the process dies while saving the recipient outcome.
            const { error } = await db.from('broadcast_queue_senders').update(senderUpdate)
              .eq('account_id', broadcast.account_id).eq('lease_token', senderToken);
            if (error) throw new Error(`sender cooldown update failed: ${error.message}`);
            senderUpdate = null;
          }
          if (kind !== 'permanent' && !unknownOutcome && attempt < maxAttempts) {
            await updateRecipient(db, row.id, {
              error_message: `Retrying (attempt ${attempt} of ${maxAttempts} failed): ${message}`,
              attempt_started_at: null,
              next_attempt_at: rateLimitedUntil ?? new Date(now() + backoffFor(attempt)).toISOString(),
              queue_rate_limited: rateLimited, queue_error_at: errorAt,
            });
            result.retrying++;
          } else {
            const errorMessage = undeliverable
              ? `[${UNDELIVERABLE_CODE}] ${message.replace(/^\(#131026\)\s*/, '')}`
              : unknownOutcome ? INTERRUPTED_MESSAGE : message;
            await updateRecipient(db, row.id, {
              status: 'failed', error_message: errorMessage,
              attempt_started_at: null, next_attempt_at: null,
              queue_rate_limited: rateLimited, queue_error_at: errorAt,
            });
            result.failed++;
          }
          // Meta's explicit undeliverable code is definitive regardless of
          // HTTP status. Keep reservations for ambiguous send outcomes.
          if (undeliverable || (!signal.aborted && lastErr instanceof MetaApiError && lastErr.httpStatus >= 400 && lastErr.httpStatus < 500)) {
            const { error } = await db.from('whatsapp_queue_daily_usage').delete()
              .eq('recipient_id', row.id).eq('claim_token', senderToken);
            if (error) throw new Error(`rejected message quota release failed: ${error.message}`);
          }
          if (rateLimited) break;
        }

        await sleep(Math.min(pacingMs, Math.max(0, deadlineMs - now())));
      }
    }

    if (!senderUpdate && rateLimitCount > 0 && result.sent > 0 && result.failed + result.retrying === 0) {
      senderUpdate = { cooldown_until: null, rate_limit_code: null, rate_limit_count: 0 };
    }

    const { count, error: countError } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', 'pending');
    if (countError) throw new Error(`pending recipient count failed: ${countError.message}`);
    result.remaining = count ?? 0;
    if (result.remaining === 0) {
      await finalizeBroadcastStatus(db, broadcastId);
      result.finished = true;
    }
    return result;
  } finally {
    try {
      if (senderAccount) {
        const { error: releaseError } = await db.from('whatsapp_message_queue')
          .update({ status: 'pending', claim_token: null, claimed_until: null })
          .eq('broadcast_id', broadcastId).eq('claim_token', senderToken).eq('status', 'processing');
        const { error } = await db.from('broadcast_queue_senders')
          .update({ ...senderUpdate, lease_token: null, locked_until: null })
          .eq('account_id', senderAccount).eq('lease_token', senderToken);
        if (error) throw new Error(`sender lease release failed: ${error.message}`);
        if (releaseError) throw new Error(`batch release failed: ${releaseError.message}`);
      }
    } finally {
      await setLease(db, broadcastId, null);
    }
  }
}

export async function loadBroadcastWorkerPlan(db: SupabaseClient): Promise<WorkerPlan> {
  const { data, error } = await db.rpc('get_broadcast_worker_plan', { p_default_cap: getDailyMessageCap() });
  if (error) throw new Error(`queue scan failed: ${error.message}`);
  return data as WorkerPlan;
}

/**
 * One worker tick: drain every broadcast that has due work, oldest first,
 * until the deadline. Called by /api/broadcasts/worker.
 */
export async function runQueueTick(
  db: SupabaseClient,
  deadlineMs: number,
  deps: QueueDeps & { plan?: WorkerPlan } = {},
): Promise<{ results: DrainResult[]; blockedQuotas: WorkerPlan['blockedQuotas'] }> {
  const results: DrainResult[] = [];
  if (isSendingPaused()) return { results, blockedQuotas: [] };
  const now = deps.now ?? Date.now;
  const { broadcastIds, blockedQuotas } = deps.plan ?? await loadBroadcastWorkerPlan(db);

  let remainingBatch = QUEUE_BATCH_SIZE;
  for (const broadcastId of broadcastIds) {
    if (now() >= deadlineMs || remainingBatch === 0) break;
    try {
      const result = await drainBroadcast(db, broadcastId, deadlineMs, { ...deps, batchSize: remainingBatch });
      results.push(result);
      remainingBatch -= result.claimed;
    } catch (err) {
      console.error(`[broadcast-queue] drain ${broadcastId} failed:`, err);
    }
  }
  return { results, blockedQuotas };
}
