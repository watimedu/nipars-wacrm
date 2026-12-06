import type { SupabaseClient } from '@supabase/supabase-js';

import { getDailyMessageCap } from './broadcast-daily-cap';
import { isSendingPaused, QUEUE_BATCH_SIZE, sendRatePerSecond } from './broadcast-queue';
import { DELIVERY_TIME_ZONE, type DeliveryPlan } from './delivery-plan';

const ROLLING_WINDOW = 24 * 60 * 60_000;
const ESTIMATE_LIMIT = 20_000;
const day = new Intl.DateTimeFormat('sv-SE', {
  timeZone: DELIVERY_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

export interface ForecastInputs {
  observedAt: string;
  campaigns: { accountId: string; id: string; sendingNow: number; pending: number }[];
  entries: { campaignId: string; portfolioId: string; readyAt: string; count: number }[];
  portfolios: { id: string; cap: number; expiries: string[] }[];
}

interface PortfolioQueue {
  cap: number;
  existing: number[];
  projected: number[];
  nextProjected: number;
  entries: { campaignId: string; readyAt: number; count: number; priority: number }[];
  nextEntry: number;
}

// Estimates reserve one slot per pending message. Actual sending can use
// fewer slots when several campaigns send to the same recipient.
function nextSlot(queue: PortfolioQueue, earliest: number) {
  while (queue.existing.at(-1)! <= earliest) queue.existing.pop();
  while (queue.projected[queue.nextProjected] <= earliest) queue.nextProjected++;
  const occupied = queue.existing.length + queue.projected.length - queue.nextProjected;
  if (occupied < queue.cap) return earliest;
  return Math.min(queue.existing.at(-1) ?? Infinity, queue.projected[queue.nextProjected] ?? Infinity);
}

export function estimateDeliveryPlans(inputs: ForecastInputs, spacing: number, paused = false) {
  const plans = new Map<string, DeliveryPlan>(inputs.campaigns.map((campaign) => [campaign.id, {
    sendingNow: campaign.sendingNow, pending: campaign.pending, undated: campaign.pending, days: [],
  }]));
  if (paused) return plans;

  const queues = new Map<string, PortfolioQueue>(inputs.portfolios.map((portfolio) => [portfolio.id, {
    cap: portfolio.cap, existing: portfolio.expiries.map(Date.parse), projected: [], nextProjected: 0,
    entries: [], nextEntry: 0,
  }]));
  for (const [priority, entry] of inputs.entries.entries()) {
    queues.get(entry.portfolioId)?.entries.push({
      campaignId: entry.campaignId, count: entry.count, readyAt: Date.parse(entry.readyAt), priority,
    });
  }

  let availableAt = Math.ceil(Date.parse(inputs.observedAt) / 60_000) * 60_000;
  for (let i = 0; i < ESTIMATE_LIMIT; i++) {
    let selected: PortfolioQueue | undefined;
    let sendAt = Infinity;
    let priority = Infinity;
    for (const queue of queues.values()) {
      const entry = queue.entries[queue.nextEntry];
      if (!entry) continue;
      const candidate = nextSlot(queue, Math.max(availableAt, entry.readyAt));
      if (candidate < sendAt || (candidate === sendAt && entry.priority < priority)) {
        selected = queue;
        sendAt = candidate;
        priority = entry.priority;
      }
    }
    if (!selected) break;
    const entry = selected.entries[selected.nextEntry];
    const plan = plans.get(entry.campaignId)!;
    const date = day.format(sendAt);
    const last = plan.days.at(-1);
    if (last?.date === date) last.count++;
    else plan.days.push({ date, count: 1, startsAt: new Date(sendAt).toISOString() });
    plan.undated--;

    selected.projected.push(sendAt + ROLLING_WINDOW);
    entry.count--;
    if (entry.count === 0) selected.nextEntry++;
    availableAt = sendAt + spacing;
  }
  return plans;
}

export async function loadDeliveryPlans(db: SupabaseClient) {
  const { data, error } = await db.rpc('get_whatsapp_delivery_forecast_inputs', {
    p_default_cap: getDailyMessageCap(),
  });
  if (error || !data) throw new Error('Could not load the delivery forecast');
  const inputs = data as ForecastInputs;
  const spacing = Math.max(60_000 / QUEUE_BATCH_SIZE, 1000 / sendRatePerSecond());
  const campaigns = estimateDeliveryPlans(inputs, spacing, isSendingPaused());
  const clients = new Map<string, DeliveryPlan>();
  for (const campaign of inputs.campaigns) {
    const source = campaigns.get(campaign.id)!;
    const summary = clients.get(campaign.accountId) ?? { sendingNow: 0, pending: 0, undated: 0, days: [] };
    summary.sendingNow += source.sendingNow;
    summary.pending += source.pending;
    summary.undated += source.undated;
    for (const entry of source.days) {
      const existing = summary.days.find((item) => item.date === entry.date);
      if (existing) {
        existing.count += entry.count;
        if (entry.startsAt < existing.startsAt) existing.startsAt = entry.startsAt;
      } else {
        summary.days.push({ ...entry });
      }
    }
    clients.set(campaign.accountId, summary);
  }
  for (const summary of clients.values()) summary.days.sort((a, b) => a.date.localeCompare(b.date));
  return { campaigns, clients };
}
