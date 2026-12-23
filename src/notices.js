import crypto from 'crypto';
import * as wa from './whatsapp.js';
import { readJson, writeJson } from './storage.js';

/**
 * Notices: the messages this service sends on its own, outside a chat turn. Order status updates, "payment
 * received", "did you receive it?", and everything sent to the team number.
 *
 * What is known about an order (its status on the website) is kept on the order. Whether the customer or the
 * team was told is kept here, one record per message, so a message WhatsApp refused is tried again without the
 * order's status having to change again, and the customer's and the team's notices never wait for each other.
 *
 * QUEUED (to send, or to send again) → SENT (WhatsApp accepted it; its message id is kept) → DELIVERED / READ
 * (reported by Meta's delivery webhook for that id), or back to QUEUED when the report says it failed and another
 * try can help. FAILED: given up. SUPERSEDED: a newer notice made it pointless (an older status of the same order).
 */

const NAME = 'notices.json';
const notices = new Map();
// Message id at WhatsApp → notice id, for the delivery reports.
const byMessage = new Map();
// The order notices were queued in (two can share a millisecond).
let counter = 0;

// Waits before the 2nd, 3rd… try. After the last one the notice is given up on.
const RETRY_MS = [30, 60, 120, 300, 600, 1200, 1800].map((s) => s * 1000);
const MAX_TRIES = RETRY_MS.length + 1;
const KEEP_MS = 3 * 24 * 60 * 60 * 1000;
// Delivery errors another try cannot fix: the 24-hour window is closed (131047), the number cannot be reached
// (131026), is not on the test list (131030), blocked or limited by Meta (131031, 131049, 131050, 130472, 368),
// or the message itself is not accepted (131051, 131021).
const PERMANENT = new Set([131026, 131047, 131030, 131031, 131049, 131050, 130472, 131051, 131021, 368]);
// The number has not written in the last 24 hours: only an approved template reaches it.
const WINDOW_CLOSED = 131047;

const tail = (number) => `…${String(number || '').slice(-4)}`;

const persist = () => {
  const now = Date.now();
  for (const [id, n] of notices) {
    if (!['QUEUED', 'SENT'].includes(n.state) && now - (n.settledAt || n.createdAt) > KEEP_MS) {
      notices.delete(id);
      if (n.waId) byMessage.delete(n.waId);
    } else if (n.state === 'SENT' && now - n.sentAt > KEEP_MS) {
      // No delivery report ever came (they are not always sent): nothing more will be learned about it.
      notices.delete(id);
      if (n.waId) byMessage.delete(n.waId);
    }
  }
  writeJson(NAME, [...notices.values()]);
};

export const load = () => {
  notices.clear();
  byMessage.clear();
  counter = 0;
  for (const n of readJson(NAME, [])) {
    notices.set(n.id, n);
    if (n.waId) byMessage.set(n.waId, n.id);
    counter = Math.max(counter, n.seq || 0);
  }
};
load();

const giveUp = (notice, why, codes = []) => {
  Object.assign(notice, { state: 'FAILED', settledAt: Date.now(), error: why || notice.error });
  console.error(`[notices] gave up on the ${notice.kind} notice to ${notice.audience === 'team' ? 'the team' : tail(notice.to)}: ${notice.error || 'no reason given'}`);
  // What the customer is told when the team could not be reached after all.
  if (notice.fallback) queue({ ...notice.fallback, id: `fallback:${notice.id}`, audience: 'customer', kind: 'team-unreachable' });
  // Refused because the 24-hour window is closed: the same news once more, as the approved template given for it.
  if (notice.windowFallback && codes.includes(WINDOW_CLOSED)) {
    console.log(`[notices] the 24-hour window to ${tail(notice.to)} is closed: sending the ${notice.kind} notice as its template`);
    queue({ id: `${notice.id}:template`, to: notice.to, audience: notice.audience, kind: notice.kind, message: notice.windowFallback });
  }
};

/**
 * Records a notice to send. `id` makes it idempotent: queueing the same id again changes nothing. `subject` is
 * what it is about (an order id): notices to one number about one subject go out in the order they were queued.
 * `replaces`: older notices with the same key that were never sent are dropped (the status they announce is over).
 * `fallback`: { to, message } for the customer, sent if this notice (to the team) is given up on.
 * `windowFallback`: a template message ({ type: 'template', template }) sent instead when WhatsApp refuses this one
 * because the number has not written in the last 24 hours.
 */
export function queue({ id = crypto.randomUUID(), to, audience = 'customer', kind, subject = null, message, replaces = null, fallback = null, windowFallback = null }) {
  if (notices.has(id)) return notices.get(id);
  const now = Date.now();
  if (replaces) {
    for (const older of notices.values()) {
      if (older.state === 'QUEUED' && older.to === to && older.replaces === replaces) Object.assign(older, { state: 'SUPERSEDED', settledAt: now });
    }
  }
  counter += 1;
  const notice = { id, seq: counter, to, audience, kind, subject, message, replaces, fallback, windowFallback, state: 'QUEUED', tries: 0, nextTryAt: now, waId: null, error: null, createdAt: now, sentAt: null, settledAt: null };
  notices.set(id, notice);
  persist();
  return notice;
}

/** text (`inbox: false` keeps it out of the dashboard's inbox), buttons, or an approved template. */
const deliver = (to, message) => {
  if (message.type === 'buttons') return wa.sendButtons(to, message.text, message.buttons);
  if (message.type === 'template') return wa.sendTemplate(to, message.template);
  return wa.sendText(to, message.text, { inbox: message.inbox !== false });
};

const attempt = async (notice, now) => {
  notice.tries += 1;
  try {
    const body = await deliver(notice.to, notice.message);
    const waId = body?.messages?.[0]?.id || null;
    Object.assign(notice, { state: 'SENT', sentAt: now, waId, error: null });
    if (waId) byMessage.set(waId, notice.id);
    persist();
    return true;
  } catch (error) {
    notice.error = String(error.message || error).slice(0, 300);
    // Refused at once for a closed window: another try of the same message cannot help, its template can.
    if (notice.windowFallback && Number(error.code) === WINDOW_CLOSED) giveUp(notice, null, [WINDOW_CLOSED]);
    else if (notice.tries >= MAX_TRIES) giveUp(notice);
    else notice.nextTryAt = now + RETRY_MS[notice.tries - 1];
    persist();
    return false;
  }
};

/** Queues a notice and tries it at once. The returned notice says how it went (`state`: SENT, or QUEUED for a later try). */
export const send = async (spec, { now = Date.now() } = {}) => {
  const notice = queue(spec);
  if (notice.state === 'QUEUED' && notice.tries === 0 && !heldBack(notice)) await attempt(notice, now);
  return notice;
};

/** True while an older notice to the same number about the same subject has not gone out: it goes first. */
const heldBack = (notice) =>
  notice.subject !== null && [...notices.values()].some((o) => o.state === 'QUEUED' && o.to === notice.to && o.subject === notice.subject && o.seq < notice.seq);

let pass = null;
/** Sends every notice that is due. One pass at a time: a second call while one runs joins it. */
export const deliverDue = ({ now = Date.now() } = {}) => {
  if (pass) return pass;
  pass = (async () => {
    const due = [...notices.values()].filter((n) => n.state === 'QUEUED').sort((a, b) => a.seq - b.seq);
    const blocked = new Set();
    for (const notice of due) {
      const lane = notice.subject === null ? null : `${notice.to}|${notice.subject}`;
      if (notice.state !== 'QUEUED' || (lane && blocked.has(lane))) continue;
      if (notice.nextTryAt > now || !(await attempt(notice, now))) {
        if (lane) blocked.add(lane);
      }
    }
  })().finally(() => {
    pass = null;
  });
  return pass;
};

/**
 * A delivery report from Meta's webhook ({ id, status, errors }) for a message sent earlier. Returns the notice it
 * belongs to, or null when the message was not a notice (a chat reply).
 */
export const onStatus = ({ id, status, errors = [] }, { now = Date.now() } = {}) => {
  const notice = notices.get(byMessage.get(id));
  if (!notice) return null;
  if (status === 'delivered' || status === 'read') {
    const state = status === 'read' || notice.state === 'READ' ? 'READ' : 'DELIVERED';
    Object.assign(notice, { state, settledAt: notice.settledAt || now });
  } else if (status === 'failed' && notice.state === 'SENT') {
    const codes = errors.map((e) => Number(e.code));
    notice.error = errors.map((e) => `${e.code} ${e.title || ''}`.trim()).join('; ') || 'not delivered';
    byMessage.delete(id);
    notice.waId = null;
    if (codes.some((c) => PERMANENT.has(c)) || notice.tries >= MAX_TRIES) giveUp(notice, null, codes);
    else Object.assign(notice, { state: 'QUEUED', nextTryAt: now + RETRY_MS[notice.tries - 1] });
  }
  persist();
  return notice;
};

export const get = (id) => notices.get(id) || null;
export const list = () => [...notices.values()].sort((a, b) => b.createdAt - a.createdAt);
/** Still to send (or to send again). */
export const queued = () => list().filter((n) => n.state === 'QUEUED');
export const failed = () => list().filter((n) => n.state === 'FAILED');
export const clearAll = () => {
  notices.clear();
  byMessage.clear();
};
