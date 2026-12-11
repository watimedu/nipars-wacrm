import { createHash } from 'node:crypto';
import type { MessageTemplate } from '@/types';
import { getPhoneNumberQuality } from './meta-api';
import { parseQualityRating, type QualityRating } from './phone-health';

const QUALITY_TTL_MS = 60_000;
const MAX_CACHED_SENDERS = 256;
const cachedRatings = new Map<string, { expiresAt: number; result: Promise<QualityRating> }>();
const unavailableTemplateStatuses = new Set(['PAUSED', 'DISABLED', 'REJECTED', 'PENDING_DELETION']);

export type QualityHold = 'phone_quality' | 'phone_unverified' | 'template_quality' | 'template_unavailable';

export const QUALITY_HOLD_MESSAGES: Record<QualityHold, string> = {
  phone_quality: 'Outreach is on hold until Meta rates the sending number Green.',
  phone_unverified: 'Outreach is on hold while the sending number’s Green rating cannot be verified with Meta.',
  template_quality: 'This template is on hold until its Meta quality rating improves.',
  template_unavailable: 'This template is unavailable for sending in Meta.',
};

/** Unsynced templates cannot be identified as utility or authentication. */
export function requiresOutreachConsent(template: Pick<MessageTemplate, 'category'> | null): boolean {
  return template?.category !== 'Utility' && template?.category !== 'Authentication';
}

async function readSenderQuality(phoneNumberId: string, accessToken: string): Promise<QualityRating> {
  // Share an in-flight lookup and isolate the cache across numbers and token rotations.
  const key = `${phoneNumberId}:${createHash('sha256').update(accessToken).digest('hex')}`;
  const now = Date.now();
  const cached = cachedRatings.get(key);
  if (cached && cached.expiresAt > now) return cached.result;

  cachedRatings.delete(key);
  const oldest = cachedRatings.keys().next().value;
  if (cachedRatings.size >= MAX_CACHED_SENDERS && oldest !== undefined) cachedRatings.delete(oldest);
  const result = getPhoneNumberQuality({ phoneNumberId, accessToken })
    .then((value) => parseQualityRating(typeof value === 'string' ? value : null))
    .catch((): QualityRating => 'UNKNOWN');
  cachedRatings.set(key, { expiresAt: now + QUALITY_TTL_MS, result });
  return result;
}

/** Bulk sends and marketing require a recent Green rating on the actual sending number. */
export async function getOutboundQualityHold(
  phoneNumberId: string,
  accessToken: string,
  template: Pick<MessageTemplate, 'category' | 'quality_score' | 'status'> | null,
  bulk = false,
): Promise<QualityHold | null> {
  if (template?.status && unavailableTemplateStatuses.has(template.status)) return 'template_unavailable';
  if (template?.quality_score === 'YELLOW' || template?.quality_score === 'RED') return 'template_quality';
  if (!bulk && !requiresOutreachConsent(template)) return null;

  const rating = await readSenderQuality(phoneNumberId, accessToken);
  if (rating === 'GREEN') return null;
  return rating === 'UNKNOWN' ? 'phone_unverified' : 'phone_quality';
}
