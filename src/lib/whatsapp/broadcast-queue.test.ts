import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { QualityHold } from '@/lib/whatsapp/outbound-quality';

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => `dec:${v}` }));
const templateBody = vi.hoisted(() => ({
  resolveTemplateRow: vi.fn(async (): Promise<{ row: unknown; language: string; malformed: boolean }> => ({
    row: null, language: 'en', malformed: false,
  })),
}));
vi.mock('@/lib/whatsapp/template-body', () => templateBody);
const getOutboundQualityHold = vi.hoisted(() => vi.fn<() => Promise<QualityHold | null>>());
vi.mock('@/lib/whatsapp/outbound-quality', () => ({ getOutboundQualityHold }));
const loadBroadcastReadiness = vi.hoisted(() => vi.fn<typeof import('./recipient-preflight').loadBroadcastReadiness>());
vi.mock('@/lib/whatsapp/recipient-preflight', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./recipient-preflight')>()),
  loadBroadcastReadiness,
}));

const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
const {
  drainBroadcast, runQueueTick, INTERRUPTED_MESSAGE, MAX_ATTEMPTS, QUEUE_BATCH_SIZE, QUEUE_LEASE_MS,
} = await import('./broadcast-queue');

// ------------------------------------------------------------
// In-memory PostgREST-ish fake: enough of the builder for the queue,
// consent-server and finalizeBroadcastStatus.
// ------------------------------------------------------------
type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>, optimizedSends = true) {
  const cmp = (a: unknown, b: unknown) => String(a ?? '').localeCompare(String(b ?? ''));
  function parseOr(expr: string): (r: Row) => boolean {
    const parts = expr.split(',').map((p) => {
      const [col, op, ...rest] = p.split('.');
      const val = rest.join('.');
      if (op === 'is' && val === 'null') return (r: Row) => r[col] == null;
      if (op === 'eq') return (r: Row) => String(r[col]) === val;
      if (op === 'lt') return (r: Row) => r[col] != null && cmp(r[col], val) < 0;
      if (op === 'lte') return (r: Row) => r[col] != null && cmp(r[col], val) <= 0;
      throw new Error(`unsupported or(): ${p}`);
    });
    return (r) => parts.some((f) => f(r));
  }
  const db = {
    rpc(name: string, args: Record<string, unknown>) {
      if (name === 'get_broadcast_worker_plan') {
        const broadcastIds = (tables.broadcasts ?? [])
          .filter((row) => row.status === 'sending' || (row.status === 'scheduled' &&
            (row.scheduled_at == null || Date.parse(String(row.scheduled_at)) <= now())))
          .sort((a, b) => cmp(a.updated_at, b.updated_at)).slice(0, 25).map((row) => row.id);
        return Promise.resolve({ data: { broadcastIds, blockedQuotas: [] }, error: null });
      }
      if (name === 'claim_whatsapp_batch') {
        const used = new Set((tables.whatsapp_queue_daily_usage ?? [])
          .filter((row) => Date.parse(String(row.used_at)) > now() - 86_400_000)
          .map((row) => row.phone)).size;
        const due = (tables.broadcast_recipients ?? []).filter((row) => row.broadcast_id === args.p_broadcast_id &&
          row.status === 'pending' && (row.next_attempt_at == null || Date.parse(String(row.next_attempt_at)) <= now()));
        const slots = Math.max(0, Number(args.daily_cap) - used);
        return Promise.resolve({ data: due.slice(0, Math.min(Number(args.batch_limit), slots)).map((row) => ({
          id: row.id, phone: tables.contacts?.find((c) => c.id === row.contact_id)?.phone_normalized ?? '',
        })), error: null });
      }
      if (name === 'prepare_whatsapp_queue_send' || name === 'begin_whatsapp_queue_send') {
        const prepare = name === 'prepare_whatsapp_queue_send';
        if (prepare && !optimizedSends) return Promise.resolve({ data: null, error: { code: 'PGRST202' } });
        const row = tables.broadcast_recipients?.find((row) => row.id === args.p_recipient_id && row.status === 'pending');
        if (prepare && row) {
          const accountId = tables.broadcasts?.find((b) => b.id === row.broadcast_id)?.account_id;
          const samePhone = (contact: Row) => contact.account_id === accountId && contact.phone_normalized === args.p_phone;
          if (tables.contact_exclusions?.some(samePhone)) return Promise.resolve({ data: 'excluded', error: null });
          if (!tables.contacts?.some((c) => samePhone(c) && c.consent_status === 'granted')) {
            return Promise.resolve({ data: 'no_consent', error: null });
          }
        }
        if (row) {
          row.attempt_started_at = new Date(now()).toISOString();
          row.attempt_count = Number(row.attempt_count) + 1;
          (tables.whatsapp_queue_daily_usage ??= []).push({
            recipient_id: row.id, claim_token: args.p_claim_token, phone: args.p_phone,
            used_at: new Date(now()).toISOString(),
          });
        }
        return Promise.resolve({ data: prepare ? (row ? 'started' : 'unavailable') : Boolean(row), error: null });
      }
      if (name === 'confirm_whatsapp_queue_send') {
        if (!optimizedSends) return Promise.resolve({ data: null, error: { code: 'PGRST202' } });
        const row = tables.broadcast_recipients?.find((r) => r.id === args.p_recipient_id && r.status === 'pending');
        const usage = tables.whatsapp_queue_daily_usage?.find((u) => u.recipient_id === args.p_recipient_id && u.claim_token === args.p_claim_token);
        if (!usage) throw new Error('Expected the quota reservation');
        usage.used_at = args.p_sent_at;
        if (row) Object.assign(row, {
          status: 'sent', sent_at: args.p_sent_at, whatsapp_message_id: args.p_message_id,
          error_message: null, attempt_started_at: null, next_attempt_at: null,
          queue_rate_limited: false, queue_error_at: null,
        });
        return Promise.resolve({ data: null, error: null });
      }
      if (name !== 'claim_broadcast_queue_sender') throw new Error(`Unsupported RPC: ${name}`);
      const senders = (tables.broadcast_queue_senders ??= []);
      let sender = senders.find((row) => row.account_id === args.p_account_id);
      if (!sender) {
        sender = { account_id: args.p_account_id, rate_limit_count: 0 };
        senders.push(sender);
      }
      if ([sender.locked_until, sender.cooldown_until].some((date) => Date.parse(String(date)) > now())) {
        return { maybeSingle: async () => ({ data: null, error: null }) };
      }
      Object.assign(sender, { lease_token: args.p_token, locked_until: args.p_locked_until });
      return { maybeSingle: async () => ({ data: { rate_limit_count: sender.rate_limit_count }, error: null }) };
    },
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let mode: 'select' | 'update' | 'delete' = 'select';
      let payload: Row = {};
      let cols = '*';
      let head = false;
      let count = false;
      let returning = false;
      let limitN = Infinity;
      const orders: string[] = [];
      const rowsOf = () => (tables[table] ??= []);
      const project = (r: Row): Row => {
        if (!cols.includes('contact:contacts')) return r;
        const contact = (tables.contacts ?? []).find((c) => c.id === r.contact_id) ?? null;
        return { ...r, contact: contact ? { phone: contact.phone } : null };
      };
      const exec = () => {
        let matched = rowsOf().filter((r) => filters.every((f) => f(r)));
        if (mode === 'update') {
          for (const r of matched) Object.assign(r, payload);
          return { data: returning ? matched.map((r) => ({ ...r })) : null, error: null };
        }
        if (mode === 'delete') {
          tables[table] = rowsOf().filter((r) => !matched.includes(r));
          return { data: null, error: null };
        }
        for (const o of [...orders].reverse()) matched = [...matched].sort((a, b) => cmp(a[o], b[o]));
        const total = matched.length;
        if (head) return { data: null, count: total, error: null };
        return { data: matched.slice(0, limitN).map(project), count: count ? total : null, error: null };
      };
      const b = {
        select(c = '*', opts?: { count?: string; head?: boolean }) {
          if (mode === 'update') returning = true; else cols = c;
          head = !!opts?.head; count = opts?.count === 'exact';
          return b;
        },
        update(p: Row) { mode = 'update'; payload = p; return b; },
        delete() { mode = 'delete'; return b; },
        eq(c: string, v: unknown) { filters.push((r) => r[c] === v); return b; },
        is(c: string, v: null) { filters.push((r) => r[c] === v); return b; },
        in(c: string, vs: unknown[]) { const s = new Set(vs); filters.push((r) => s.has(r[c])); return b; },
        not(c: string, op: string, v: unknown) {
          if (op === 'is' && v === null) filters.push((r) => r[c] != null);
          return b;
        },
        or(expr: string) { filters.push(parseOr(expr)); return b; },
        order(c: string) { orders.push(c); return b; },
        limit(n: number) { limitN = n; return b; },
        maybeSingle: () => { const r = exec(); return Promise.resolve({ data: (r.data as Row[] | null)?.[0] ?? null, error: null }); },
        then: (resolve: (x: unknown) => unknown) => Promise.resolve(resolve(exec())),
      };
      return b;
    },
  } as unknown as SupabaseClient;
  return db;
}

// ------------------------------------------------------------
const T0 = Date.parse('2026-10-22T10:00:00Z');
let clock = T0;
const now = () => clock;
const sleep = vi.fn(async (ms: number) => { clock += ms; });

function world(opts: { recipients?: Partial<Row>[]; consent?: string; lockedAt?: string | null } = {}) {
  const contacts: Row[] = [];
  const recipients: Row[] = (opts.recipients ?? [{}, {}]).map((over, i) => {
    const phone = `+92300000000${i}`;
    contacts.push({
      id: `c${i}`, account_id: 'acc', phone, phone_normalized: phone.replace(/\D/g, ''),
      consent_status: opts.consent ?? 'granted',
    });
    return {
      id: `r${i}`, broadcast_id: 'b1', contact_id: `c${i}`, status: 'pending', attempt_count: 0,
      next_attempt_at: null, attempt_started_at: null, template_params: ['Ali'],
      created_at: `2026-10-22T09:00:0${i}Z`, ...over,
    };
  });
  const tables: Record<string, Row[]> = {
    broadcasts: [{
      id: 'b1', account_id: 'acc', status: 'sending', scheduled_at: null, template_name: 'tpl',
      template_language: 'en', send_params: null, delivery_locked_at: opts.lockedAt ?? null, updated_at: 'x',
    }],
    broadcast_recipients: recipients,
    contacts,
    contact_exclusions: [],
    whatsapp_config: [{ account_id: 'acc', phone_number_id: 'pn', access_token: 'enc' }],
  };
  return { db: fakeDb(tables), tables };
}

const metaErr = (code: number, httpStatus = 400) => new MetaApiError(`meta ${code}`, { code, httpStatus });

beforeEach(() => {
  clock = T0;
  sleep.mockClear();
  getOutboundQualityHold.mockReset().mockResolvedValue(null);
  loadBroadcastReadiness.mockReset().mockImplementation(async (_db, _accountId, ids) =>
    new Map(ids.map((id) => [id, 'verified'])),
  );
  delete process.env.BROADCAST_SENDING_PAUSED;
});
afterEach(() => { delete process.env.BROADCAST_MESSAGES_PER_SECOND; vi.unstubAllEnvs(); });

describe('drainBroadcast', () => {
  it('blocks contacts without delivery evidence or with a prior 131026 before consuming quota', async () => {
    const { db, tables } = world();
    const send = vi.fn();
    loadBroadcastReadiness.mockResolvedValueOnce(new Map([['c0', 'unverified'], ['c1', 'undeliverable']]));

    expect(await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now }))
      .toMatchObject({ sent: 0, failed: 2, finished: true });
    expect(loadBroadcastReadiness).toHaveBeenCalledWith(db, 'acc', ['c0', 'c1']);
    expect(send).not.toHaveBeenCalled();
    expect(tables.whatsapp_queue_daily_usage ?? []).toHaveLength(0);
    expect(tables.broadcast_recipients).toMatchObject([
      { status: 'failed', attempt_count: 0, error_message: expect.stringContaining('record the source and date') },
      { status: 'failed', attempt_count: 0, error_message: expect.stringContaining('Meta previously could not deliver') },
    ]);
  });

  it('sends a limited first-contact batch with an approved template, then drains the remaining contacts', async () => {
    const { tables } = world({ recipients: Array.from({ length: 7 }, () => ({})) });
    const db = fakeDb(tables, false);
    const send = vi.fn(async () => ({ messageId: 'wamid.first' }));
    loadBroadcastReadiness.mockImplementation(async (_db, _accountId, ids) =>
      new Map(ids.map((id) => [id, 'first_send'])));
    const resolved = { row: { status: 'APPROVED', language: 'en' }, language: 'en', malformed: false };
    templateBody.resolveTemplateRow.mockResolvedValueOnce(resolved).mockResolvedValueOnce(resolved);

    expect(await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now }))
      .toMatchObject({ sent: 5, remaining: 2, failed: 0 });
    expect(await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now }))
      .toMatchObject({ sent: 2, remaining: 0, failed: 0, finished: true });
    expect(send).toHaveBeenCalledTimes(7);
  });

  it('holds a repeat while delivery is unconfirmed and refuses an unapproved first-send template', async () => {
    const { db, tables } = world();
    const send = vi.fn();
    loadBroadcastReadiness.mockResolvedValueOnce(new Map([['c0', 'awaiting_delivery'], ['c1', 'first_send']]));
    templateBody.resolveTemplateRow.mockResolvedValueOnce({
      row: { status: 'APPROVED', language: 'en_GB' }, language: 'en_US', malformed: false,
    });

    expect(await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now }))
      .toMatchObject({ sent: 0, failed: 2 });
    expect(send).not.toHaveBeenCalled();
    expect(tables.broadcast_recipients).toMatchObject([
      { attempt_count: 0, error_message: expect.stringContaining('no confirmed delivery') },
      { attempt_count: 0, error_message: expect.stringContaining('Meta-approved template in the requested language') },
    ]);
  });

  it('does not retry a first send automatically if Meta may have accepted it', async () => {
    const { db, tables } = world({ recipients: [{}] });
    const send = vi.fn().mockRejectedValue(new TypeError('connection reset'));
    loadBroadcastReadiness.mockResolvedValueOnce(new Map([['c0', 'first_send']]));
    templateBody.resolveTemplateRow.mockResolvedValueOnce({
      row: { status: 'APPROVED', language: 'en' }, language: 'en', malformed: false,
    });

    expect(await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now }))
      .toMatchObject({ sent: 0, failed: 1, retrying: 0 });
    expect(send).toHaveBeenCalledOnce();
    expect(tables.broadcast_recipients[0]).toMatchObject({
      status: 'failed', next_attempt_at: null, error_message: INTERRUPTED_MESSAGE,
    });
    expect(tables.whatsapp_queue_daily_usage).toHaveLength(1);
  });

  it('keeps the campaign and recipients untouched during a quality hold and resumes when cleared', async () => {
    const { db, tables } = world({ recipients: [{}] });
    tables.broadcasts[0].status = 'scheduled';
    tables.broadcasts[0].scheduled_at = new Date(T0).toISOString();
    const initial = structuredClone(tables);
    const send = vi.fn(async () => ({ messageId: 'wamid.green' }));
    getOutboundQualityHold.mockResolvedValueOnce('phone_quality');

    expect(await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now }))
      .toMatchObject({ skipped: 'quality_hold', claimed: 0, qualityHold: 'phone_quality' });
    expect(tables).toEqual(initial);
    expect(send).not.toHaveBeenCalled();

    expect(await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now }))
      .toMatchObject({ sent: 1, finished: true });
  });

  it('can still record an accepted send on a database awaiting its migration', async () => {
    const { tables } = world({ recipients: [{}] });
    const send = vi.fn(async () => ({ messageId: 'wamid.legacy' }));
    await drainBroadcast(fakeDb(tables, false), 'b1', T0 + 50_000, { send, sleep, now });
    expect(send).toHaveBeenCalledOnce();
    expect(tables.broadcast_recipients[0]).toMatchObject({ status: 'sent', whatsapp_message_id: 'wamid.legacy' });
    expect(tables.whatsapp_queue_daily_usage[0].used_at).toBe(tables.broadcast_recipients[0].sent_at);
  });

  it('releases the reserved slot when Meta returns a terminal 131026 even with a 5xx response', async () => {
    const { db, tables } = world();
    const send = vi.fn()
      .mockRejectedValueOnce(new MetaApiError('Message undeliverable', { code: 131026, httpStatus: 503 }))
      .mockResolvedValueOnce({ messageId: 'wamid.other' });

    expect(await drainBroadcast(db, 'b1', clock + 60_000, { send, sleep, now }))
      .toMatchObject({ failed: 1, sent: 1, retrying: 0 });
    expect(tables.broadcast_recipients[0]).toMatchObject({
      status: 'failed', error_message: '[131026] Message undeliverable',
      next_attempt_at: null, queue_rate_limited: false,
    });
    expect(tables.whatsapp_queue_daily_usage.map(({ recipient_id }) => recipient_id)).toEqual(['r1']);
  });

  it('waits for a rolling slot and resumes without manual action', async () => {
    vi.stubEnv('DAILY_MESSAGE_CAP', '1');
    const { db, tables } = world();
    const send = vi.fn(async () => ({ messageId: `wamid.${send.mock.calls.length}` }));

    expect(await drainBroadcast(db, 'b1', clock + 60_000, { send, sleep, now })).toMatchObject({ sent: 1, remaining: 1 });
    expect(await drainBroadcast(db, 'b1', clock + 60_000, { send, sleep, now })).toMatchObject({ sent: 0, remaining: 1 });
    expect(tables.broadcast_recipients[1].status).toBe('pending');
    clock = T0 + 86_400_000;
    expect(await drainBroadcast(db, 'b1', clock + 60_000, { send, sleep, now })).toMatchObject({ sent: 1, finished: true });
  });

  it('sends an image-header template to every recipient with the one stored image', async () => {
    const image = 'https://store.example/chat-media/acc/template-headers/mbbs.png';
    templateBody.resolveTemplateRow.mockResolvedValueOnce({
      row: { id: 't1', name: 'tpl', body_text: 'Dear {{1}}', header_type: 'image', header_media_url: image },
      language: 'en',
      malformed: false,
    });
    const { db } = world();
    const send = vi.fn(async () => ({ messageId: `wamid.${send.mock.calls.length}` }));
    await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now });

    expect(send).toHaveBeenCalledTimes(2);
    for (const call of send.mock.calls as unknown as [{ template?: { header_media_url?: string } }][]) {
      expect(call[0].template?.header_media_url).toBe(image);
    }
  });

  it('sends every pending recipient from the server, paced, then finalizes and releases the lease', async () => {
    const { db, tables } = world();
    const send = vi.fn(async () => ({ messageId: `wamid.${send.mock.calls.length}` }));
    const res = await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now });

    expect(res).toMatchObject({ sent: 2, failed: 0, retrying: 0, remaining: 0, finished: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect((send.mock.calls[0] as unknown[])[0]).toMatchObject({ phoneNumberId: 'pn', accessToken: 'dec:enc', to: '923000000000', params: ['Ali'] });
    expect(sleep).toHaveBeenCalledWith(1200);
    expect(tables.broadcast_recipients.map((r) => r.status)).toEqual(['sent', 'sent']);
    expect(tables.broadcast_recipients[0]).toMatchObject({ attempt_started_at: null, attempt_count: 1, whatsapp_message_id: 'wamid.1' });
    expect(tables.broadcasts[0]).toMatchObject({ status: 'sent', delivery_locked_at: null });
  });

  it('allows a slower configured send rate', async () => {
    process.env.BROADCAST_MESSAGES_PER_SECOND = '0.5';
    const { db } = world();
    await drainBroadcast(db, 'b1', T0 + 60_000, { send: async () => ({ messageId: 'w' }), sleep, now });
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('caps each pass at 15 recipients and keeps the rest queued', async () => {
    const { db, tables } = world({ recipients: Array.from({ length: QUEUE_BATCH_SIZE + 1 }, () => ({})) });
    const send = vi.fn(async () => ({ messageId: 'w' }));
    const res = await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now });
    expect(send).toHaveBeenCalledTimes(15);
    expect(res).toMatchObject({ sent: 15, remaining: 1, finished: false });
    expect(tables.broadcast_recipients.at(-1)?.status).toBe('pending');
  });

  it('does nothing while another worker holds a fresh lease', async () => {
    const { db } = world({ lockedAt: new Date(T0 - 10_000).toISOString() });
    const send = vi.fn();
    expect(await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now })).toMatchObject({ skipped: 'locked' });
    expect(send).not.toHaveBeenCalled();
  });

  it('takes over a crashed worker\'s expired lease and does not resend the in-flight row', async () => {
    const { db, tables } = world({
      lockedAt: new Date(T0 - QUEUE_LEASE_MS - 1).toISOString(),
      recipients: [{ attempt_started_at: new Date(T0 - 200_000).toISOString(), attempt_count: 1 }, {}],
    });
    const send = vi.fn(async () => ({ messageId: 'w' }));
    const res = await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now });
    expect(res).toMatchObject({ recoveredInterrupted: 1, sent: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(tables.broadcast_recipients[0]).toMatchObject({ status: 'failed', error_message: INTERRUPTED_MESSAGE });
    expect(tables.broadcast_recipients[1]).toMatchObject({ status: 'sent' });
  });

  it('retries a temporary Meta error later instead of failing it', async () => {
    const { db, tables } = world({ recipients: [{}] });
    const res = await drainBroadcast(db, 'b1', T0 + 60_000, { send: async () => { throw metaErr(131000, 500); }, sleep, now });
    expect(res).toMatchObject({ retrying: 1, failed: 0, remaining: 1, finished: false });
    const row = tables.broadcast_recipients[0];
    expect(row).toMatchObject({ status: 'pending', attempt_count: 1, attempt_started_at: null });
    expect(Date.parse(String(row.next_attempt_at))).toBe(T0 + 60_000);
    expect(tables.broadcasts[0].status).toBe('sending');
  });

  it('treats a network failure as retryable', async () => {
    const { db, tables } = world({ recipients: [{}] });
    await drainBroadcast(db, 'b1', T0 + 60_000, { send: async () => { throw new TypeError('fetch failed'); }, sleep, now });
    expect(tables.broadcast_recipients[0].status).toBe('pending');
    expect(tables.whatsapp_queue_daily_usage).toHaveLength(1);
  });

  it('fails a permanent Meta error immediately with Meta\'s message', async () => {
    const { db, tables } = world({ recipients: [{}] });
    const res = await drainBroadcast(db, 'b1', T0 + 60_000, { send: async () => { throw metaErr(132001); }, sleep, now });
    expect(res).toMatchObject({ failed: 1, retrying: 0, finished: true });
    expect(tables.broadcast_recipients[0]).toMatchObject({ status: 'failed', error_message: 'meta 132001' });
    expect(tables.broadcasts[0].status).toBe('failed');
  });

  it('stops the whole pass on a rate-limit error and backs off', async () => {
    const { db, tables } = world();
    const send = vi.fn(async () => { throw metaErr(130429, 429); });
    const res = await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now });
    expect(send).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ retrying: 1, remaining: 2 });
    expect(tables.broadcast_recipients[1]).toMatchObject({ status: 'pending', attempt_count: 0 });
    expect(tables.broadcast_queue_senders[0]).toMatchObject({
      cooldown_until: new Date(T0 + 15 * 60_000).toISOString(), rate_limit_code: 130429,
    });
    expect(tables.whatsapp_queue_daily_usage).toHaveLength(0);
  });

  it.each([131048, 130429, 80007])('holds all campaigns on the same sender after Meta %i', async (code) => {
    const { db, tables } = world();
    tables.broadcasts.push({ ...tables.broadcasts[0], id: 'b2' });
    const send = vi.fn(async () => { throw metaErr(code); });
    await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now });
    expect(await drainBroadcast(db, 'b2', T0 + 50_000, { send, sleep, now }))
      .toMatchObject({ skipped: 'sender_unavailable' });
    expect(send).toHaveBeenCalledTimes(1);

    clock += 15 * 60_000;
    await drainBroadcast(db, 'b1', clock + 50_000, { send, sleep, now });
    expect(tables.broadcast_queue_senders[0].cooldown_until).toBe(new Date(T0 + 45 * 60_000).toISOString());
  });

  it('checks consent again when the next recipient opts out during a pass', async () => {
    const { db, tables } = world();
    const send = vi.fn(async () => {
      tables.contact_exclusions.push({ account_id: 'acc', phone_normalized: tables.contacts[1].phone_normalized });
      return { messageId: 'w' };
    });
    await drainBroadcast(db, 'b1', T0 + 50_000, { send, sleep, now });
    expect(send).toHaveBeenCalledTimes(1);
    expect(tables.broadcast_recipients[1]).toMatchObject({ status: 'failed', queue_skipped_opt_out: true });
  });

  it('gives up after MAX_ATTEMPTS', async () => {
    const { db, tables } = world({ recipients: [{ attempt_count: MAX_ATTEMPTS - 1 }] });
    await drainBroadcast(db, 'b1', T0 + 60_000, { send: async () => { throw metaErr(131000, 500); }, sleep, now });
    expect(tables.broadcast_recipients[0]).toMatchObject({ status: 'failed', attempt_count: MAX_ATTEMPTS });
  });

  it('skips rows whose retry is not yet due', async () => {
    const { db } = world({ recipients: [{ next_attempt_at: new Date(T0 + 30_000).toISOString() }] });
    const send = vi.fn();
    const res = await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now });
    expect(send).not.toHaveBeenCalled();
    expect(res).toMatchObject({ remaining: 1, finished: false });
  });

  it('refuses contacts without recorded consent (requirement 3)', async () => {
    const { db, tables } = world({ recipients: [{}], consent: 'unknown' });
    const send = vi.fn();
    await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now });
    expect(send).not.toHaveBeenCalled();
    expect(tables.broadcast_recipients[0]).toMatchObject({ status: 'failed', error_message: 'Not sent: no recorded consent for this contact' });
  });

  it('stops at the deadline and leaves the rest pending for the next tick', async () => {
    const { db, tables } = world({ recipients: [{}, {}, {}] });
    const res = await drainBroadcast(db, 'b1', T0 + 1500, { send: async () => ({ messageId: 'w' }), sleep, now });
    expect(res.sent).toBe(2);
    expect(res).toMatchObject({ remaining: 1, finished: false });
    expect(tables.broadcasts[0]).toMatchObject({ status: 'sending', delivery_locked_at: null });
  });

  it('sends nothing while BROADCAST_SENDING_PAUSED=true', async () => {
    process.env.BROADCAST_SENDING_PAUSED = 'true';
    const { db } = world();
    const send = vi.fn();
    expect(await drainBroadcast(db, 'b1', T0 + 60_000, { send, sleep, now })).toMatchObject({ skipped: 'paused' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('runQueueTick', () => {
  it('shares the 15-message limit across campaigns in the same tick', async () => {
    const { db, tables } = world({ recipients: Array.from({ length: 20 }, () => ({})) });
    tables.broadcasts.push({ ...tables.broadcasts[0], id: 'b2' });
    for (const row of tables.broadcast_recipients.slice(10)) row.broadcast_id = 'b2';
    const send = vi.fn(async () => ({ messageId: 'w' }));
    const { results } = await runQueueTick(db, T0 + 50_000, { send, sleep, now });
    expect(results.map((result) => result.claimed)).toEqual([10, 5]);
    expect(send).toHaveBeenCalledTimes(15);
  });

  it('starts a scheduled broadcast once it is due, and leaves a future one alone', async () => {
    const { db, tables } = world({ recipients: [{}] });
    tables.broadcasts[0].status = 'scheduled';
    tables.broadcasts[0].scheduled_at = new Date(T0 + 3_600_000).toISOString();
    const send = vi.fn(async () => ({ messageId: 'w' }));
    expect((await runQueueTick(db, T0 + 50_000, { send, sleep, now })).results).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    tables.broadcasts[0].scheduled_at = new Date(T0 - 1).toISOString();
    const { results: [res] } = await runQueueTick(db, T0 + 50_000, { send, sleep, now });
    expect(res).toMatchObject({ sent: 1, finished: true });
    expect(tables.broadcasts[0].status).toBe('sent');
  });

  it('does not let campaigns scheduled for later crowd a due one out of the batch', async () => {
    const { db, tables } = world({ recipients: [{}] });
    tables.broadcasts[0].status = 'scheduled';
    tables.broadcasts[0].scheduled_at = new Date(T0 - 1).toISOString();
    tables.broadcasts[0].updated_at = '2026-10-22T09:59:00Z';
    for (let i = 0; i < 30; i++) {
      tables.broadcasts.push({
        id: `future${i}`, account_id: 'acc', status: 'scheduled',
        scheduled_at: new Date(T0 + 86_400_000).toISOString(), updated_at: '2026-10-01T00:00:00Z',
      });
    }
    const send = vi.fn(async () => ({ messageId: 'w' }));
    const { results } = await runQueueTick(db, T0 + 50_000, { send, sleep, now });
    expect(results.map((r) => r.broadcastId)).toEqual(['b1']);
    expect(tables.broadcasts[0].status).toBe('sent');
  });
});
