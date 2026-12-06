import { after, NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { SCHEDULE_MAX_AHEAD_MS } from '@/lib/broadcast-schedule';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { supabaseServiceRole } from '@/lib/supabase/admin';
import {
  BroadcastError,
  createBroadcast,
  MAX_RECIPIENTS,
} from '@/lib/whatsapp/broadcast-core';
import {
  normalizeCampaignPhone,
  parseCampaignCsv,
} from '@/lib/whatsapp/queue-input';
import { startQueuePass } from '@/lib/whatsapp/start-broadcast-queue';
import { POST as queueExistingBroadcast } from '@/app/api/whatsapp/broadcast/[id]/queue/route';

export const maxDuration = 60;

function badRequest(error: string) {
  return NextResponse.json({ error }, { status: 400 });
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return badRequest('Invalid campaign data');
    if (typeof body.broadcastId === 'string') {
      return queueExistingBroadcast(
        new Request(request.url, {
          method: 'POST',
          body: JSON.stringify({ scheduledAt: body.scheduledAt }),
        }),
        { params: Promise.resolve({ id: body.broadcastId }) }
      );
    }

    const { accountId, userId } = await requireRole('agent');
    const budget = checkRateLimit(
      `broadcast-queue:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!budget.success) return rateLimitResponse(budget);

    const templateName =
      typeof body.templateName === 'string' ? body.templateName.trim() : '';
    if (!templateName) return badRequest('templateName is required');
    const delayMinutes = body.delayStartMinutes ?? 0;
    if (
      !Number.isInteger(delayMinutes) ||
      delayMinutes < 0 ||
      delayMinutes * 60_000 > SCHEDULE_MAX_AHEAD_MS
    ) {
      return badRequest(
        'delayStartMinutes must be a whole number from 0 to 129600'
      );
    }
    const scheduledAt = delayMinutes
      ? new Date(Date.now() + delayMinutes * 60_000).toISOString()
      : null;

    const source =
      typeof body.csvText === 'string'
        ? parseCampaignCsv(body.csvText)
        : body.recipients;
    if (
      !Array.isArray(source) ||
      source.length === 0 ||
      source.length > MAX_RECIPIENTS
    ) {
      return badRequest(
        `Provide recipients or valid CSV with 1–${MAX_RECIPIENTS} rows`
      );
    }

    const unique = new Map<string, string[]>();
    let invalidCount = 0;
    for (const item of source) {
      const phone = normalizeCampaignPhone(
        typeof item === 'string' ? item : item?.phone
      );
      if (!phone) {
        invalidCount++;
      } else if (!unique.has(phone)) {
        const variables: unknown[] = Array.isArray(item?.variables)
          ? item.variables
          : [];
        if (
          variables.some(
            (value) => !['string', 'number', 'boolean'].includes(typeof value)
          )
        ) {
          return badRequest(
            'Template variables must be strings, numbers, or booleans'
          );
        }
        unique.set(phone, variables.map(String));
      }
    }
    if (!unique.size) return badRequest('No valid recipient numbers');

    const admin = supabaseServiceRole();
    const campaign = await createBroadcast(admin, accountId, userId, {
      name: typeof body.name === 'string' ? body.name.trim() : undefined,
      templateName,
      templateLanguage:
        typeof body.languageCode === 'string' ? body.languageCode : 'en',
      recipients: Array.from(unique, ([to, params]) => ({ to, params })),
      scheduledAt,
    });
    if (!scheduledAt) after(() => startQueuePass(admin, campaign.broadcastId));

    return NextResponse.json(
      {
        success: true,
        broadcastId: campaign.broadcastId,
        scheduledAt,
        stats: {
          totalSubmitted: source.length,
          validUniqueQueued: campaign.planned.length,
          duplicatesRemoved:
            source.length -
            invalidCount -
            campaign.rejected -
            campaign.planned.length,
          invalidNumbersSkipped: invalidCount + campaign.rejected,
        },
      },
      { status: 202 }
    );
  } catch (error) {
    if (error instanceof BroadcastError)
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    return toErrorResponse(error);
  }
}
