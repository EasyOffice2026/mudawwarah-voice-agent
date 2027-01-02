import crypto from 'node:crypto';
import { config } from './config.js';
import * as storage from './storage.js';

/**
 * The support inbox in the restaurant's dashboard (on its website). Every message of a chat, each complaint and
 * each "talk to our team" request is copied there, so the call centre and the owner can read the conversations and
 * answer customers from the dashboard. Answers come back through POST /support/reply (app.js) and leave from this
 * WhatsApp number.
 *
 * Copies wait in a queue and go in small batches; when the website does not answer they are tried again later,
 * and with DATA_DIR the queue survives a restart. Nothing here ever holds up a reply to a customer.
 * Off until SUPPORT_INBOX_KEY is set (the same key as WHATSAPP_BOT_KEY on the website).
 */
const FILE = 'support-outbox.json';
const BATCH = 20;
const MAX_QUEUED = 2000;
const RETRY_MS = [5_000, 30_000, 120_000, 300_000];

let queue = null;
let timer = null;
let sending = null;
let failures = 0;

export const isEnabled = () => Boolean(config.support.key);

const digits = (value) => String(value ?? '').replace(/\D/g, '');
// Within what the website accepts (its supportLogSchema), which refuses a whole batch over one field too long.
const short = (value, max) => (value == null || value === '' ? null : String(value).trim().slice(0, max) || null);
// The website takes an entry only with an id of 1 to 200 characters (once trimmed), and refuses the whole batch
// over one without. A missing, blank or non-text id gets a new one; one too long becomes a hash of itself, so a
// copy sent twice keeps one id and is still taken once.
const safeId = (value) => {
  const id = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!id) return crypto.randomUUID();
  return id.length <= 200 ? id : `h:${crypto.createHash('sha256').update(id).digest('hex')}`;
};
const load = () => {
  if (!queue) {
    const saved = storage.readJson(FILE, []);
    // Copies saved before every entry had an id get one here, before they are ever sent.
    let fixed = false;
    queue = (Array.isArray(saved) ? saved : []).filter((entry) => entry && typeof entry === 'object').map((entry) => {
      const id = safeId(entry.id);
      if (id === entry.id) return entry;
      fixed = true;
      return { ...entry, id };
    });
    if (fixed) persist();
  }
  return queue;
};
const persist = () => storage.writeJson(FILE, queue);

const kick = (ms) => {
  if (timer || !isEnabled()) return;
  timer = setTimeout(() => {
    timer = null;
    flush().catch(() => {});
  }, ms);
  timer.unref?.();
};

/**
 * Queues one entry for the inbox: { phone, name, direction: INBOUND | OUTBOUND, kind: MESSAGE | NOTE | COMPLAINT |
 * HANDOFF, body, waMessageId, author, ref, orderNumber }. The id lets the website take a copy sent twice once; every
 * entry has one (safeId), also when the caller passes none or an undefined one.
 */
export const record = (entry) => {
  if (!isEnabled() || !entry?.phone) return;
  load().push({
    at: new Date().toISOString(),
    direction: 'INBOUND',
    kind: 'MESSAGE',
    ...entry,
    // After the spread: { id: undefined } from a caller must not wipe it out.
    id: safeId(entry.id),
    phone: digits(entry.phone),
    body: String(entry.body ?? '').slice(0, 4000),
    name: short(entry.name, 120),
    author: short(entry.author, 80),
    ref: short(entry.ref, 40),
    orderNumber: short(entry.orderNumber, 40),
    waMessageId: short(entry.waMessageId, 200),
  });
  if (queue.length > MAX_QUEUED) queue.splice(0, queue.length - MAX_QUEUED);
  persist();
  kick(0);
};

/** Sends what is queued, a batch at a time. Returns whether the queue is empty now. One pass at a time. */
export const flush = () => {
  if (sending) return sending;
  sending = (async () => {
    load();
    let batchSize = BATCH;
    while (isEnabled() && queue.length) {
      const batch = queue.slice(0, batchSize);
      let response;
      try {
        response = await fetch(`${config.mdawra.apiUrl}/support/log`, {
          method: 'POST',
          signal: AbortSignal.timeout(10_000),
          headers: { 'Content-Type': 'application/json', 'X-Tenant': config.mdawra.tenant, 'X-Support-Key': config.support.key },
          body: JSON.stringify({ entries: batch }),
        });
      } catch (error) {
        response = { ok: false, status: 0, error };
      }
      // Isolate a malformed entry before discarding it, so unrelated messages still arrive.
      if (response.status === 400 && batch.length > 1) {
        batchSize = Math.ceil(batch.length / 2);
        continue;
      }
      if (!response.ok && response.status !== 400) {
        failures += 1;
        console.error('[support] the inbox copy did not reach the website:', response.error?.message || `status ${response.status}`);
        kick(RETRY_MS[Math.min(failures - 1, RETRY_MS.length - 1)]);
        return false;
      }
      if (response.status === 400) console.error(`[support] the website refused ${batch.length} inbox copies as malformed; they are dropped`);
      failures = 0;
      batchSize = BATCH;
      const done = new Set(batch.map((entry) => entry.id));
      queue = queue.filter((entry) => !done.has(entry.id));
      persist();
    }
    return !queue.length;
  })().finally(() => {
    sending = null;
  });
  return sending;
};

/** What a message sent to WhatsApp says, in a line staff can read. */
export const describeOutbound = (payload) => {
  const i = payload.interactive;
  if (payload.type === 'text') return payload.text?.body || '';
  if (payload.type === 'image') return `[Photo] ${payload.image?.caption || ''}`.trim();
  if (payload.type === 'audio') return '[Voice reply]';
  if (payload.type === 'location') return `[Location] ${payload.location?.name || ''}`.trim();
  if (payload.type === 'interactive' && i) {
    const buttons = i.type === 'button' ? ` [${(i.action?.buttons || []).map((b) => b.reply?.title).join(' | ')}]` : '';
    const extra = i.type === 'button' ? buttons : i.type === 'list' ? ` [Menu: ${i.action?.button || ''}]` : ` [${i.type}]`;
    return `${i.body?.text || ''}${extra}`.trim();
  }
  return `[${payload.type}]`;
};

/** Called by whatsapp.js after every message that went out. Messages to the team's own numbers are not copied. */
export const noteSent = (payload, waMessageId, { author = null } = {}) => {
  if (!isEnabled() || !payload?.to) return;
  const to = digits(payload.to);
  if ([config.kitchen.whatsappNumber, config.complaints.whatsappNumber].some((n) => n && digits(n) === to)) return;
  record({ id: waMessageId ? `wa:${waMessageId}` : undefined, phone: payload.to, direction: 'OUTBOUND', kind: 'MESSAGE', body: describeOutbound(payload), waMessageId, author });
};

/**
 * Reads the queue back from DATA_DIR (at start, and in tests that stand in for a restart) and sends what is still
 * waiting, so copies queued before a restart reach the inbox without waiting for the next message. Returns how many.
 */
export const resume = () => {
  queue = null;
  const waiting = load().length;
  if (waiting) kick(0);
  return waiting;
};

export const queued = () => [...load()];
export const clearAll = () => {
  queue = [];
  failures = 0;
  if (timer) clearTimeout(timer);
  timer = null;
};
