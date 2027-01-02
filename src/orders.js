import { config } from './config.js';
import * as mdawra from './mdawra.js';
import * as notices from './notices.js';
import { readJson, writeJson } from './storage.js';
import { t } from './copy.js';

/**
 * Everything that happens after an order is placed: waiting for the payment,
 * relaying kitchen status changes (preparing / ready / delivered) to the
 * customer, asking them to confirm receipt and collecting their feedback.
 *
 * The kitchen works in the Mdawra admin panel, so status is read from the
 * public tracking endpoint on a timer rather than pushed; a restaurant has
 * only a handful of live orders so polling is cheap.
 *
 * Two things are kept apart. What the website says about an order (`status`, `paid`) is recorded here as soon as
 * it is seen. Telling the customer or the team about it is a notice of its own (notices.js) that is retried until
 * WhatsApp takes it, so a message that fails once is not lost and the order's status never waits for a message.
 */

const FILE = 'orders.json';
const FEEDBACK_FILE = 'feedback.json';
const COMPLAINTS_FILE = 'complaints.json';
const tracked = new Map();
const feedback = [];
const complaints = [];

/** Reads what was saved (at start, and in tests that stand in for a restart). */
export const load = () => {
  tracked.clear();
  feedback.length = 0;
  complaints.length = 0;
  for (const [id, order] of Object.entries(readJson(FILE, {}))) tracked.set(id, order);
  feedback.push(...readJson(FEEDBACK_FILE, []));
  complaints.push(...readJson(COMPLAINTS_FILE, []));
};
load();

const persist = () => writeJson(FILE, Object.fromEntries(tracked));

/**
 * `paidThroughWebsite`: the order waits on the website's own payment page. The website keeps it from the kitchen
 * until it is paid, so the kitchen's copy (`kitchenText`) is held back here too and sent when the payment shows.
 */
export const track = ({ order, phone, lang, paymentMethod, paymentReference = null, paymentUrl = null, pickupBranch = null, paidThroughWebsite = false, kitchenText = null, paid = paymentMethod !== 'ONLINE', requestedTime = null }) => {
  const entry = {
    id: order.id,
    orderNumber: order.orderNumber,
    phone,
    lang: lang || 'en',
    orderType: order.orderType,
    total: Number(order.total),
    paymentMethod,
    paymentReference,
    paymentUrl,
    pickupBranch,
    paidThroughWebsite,
    kitchenText,
    paid,
    // The time the customer asked for ("17:00 on 2026-12-23"), or null for as soon as possible.
    requestedTime,
    status: order.status || 'PENDING',
    // When that status was last seen to change on the website.
    statusAt: Date.now(),
    receiptAsked: false,
    createdAt: Date.now(),
  };
  tracked.set(order.id, entry);
  persist();
  return entry;
};

export const get = (id) => tracked.get(id) || null;
export const forPhone = (phone) => [...tracked.values()].filter((o) => o.phone === phone).sort((a, b) => b.createdAt - a.createdAt);
export const byPaymentReference = (reference) => [...tracked.values()].find((o) => o.paymentReference === String(reference)) || null;
export const untrack = (id) => {
  tracked.delete(id);
  persist();
};
export const clearAll = () => {
  tracked.clear();
  feedback.length = 0;
  complaints.length = 0;
  notices.clearAll();
};

/** Saves changes made to a tracked entry. */
export const update = (entry) => {
  tracked.set(entry.id, entry);
  persist();
  return entry;
};

/** Whether the team (kitchen) number is set: new orders, payments, checks and ratings go to it (/health "team"). */
export const teamIsAlerted = () => Boolean(config.kitchen.whatsappNumber);

/**
 * The alerts that need a person for the customer: they go to the complaints number (COMPLAINTS_WHATSAPP_NUMBER)
 * when one is set, and to the team number otherwise. Every other alert (a new order, a payment, a total or price to
 * check, a switch to paying online, a rating) always goes to the team number.
 */
export const CUSTOMER_CARE_KINDS = new Set(['complaint', 'complaint-urgent', 'handoff', 'cancel', 'not-received']);

/** The number an alert of this kind goes to; '' when there is none. */
export const alertNumberFor = (kind) => (CUSTOMER_CARE_KINDS.has(kind) && config.complaints.whatsappNumber) || config.kitchen.whatsappNumber || '';

/**
 * Whether anyone on the restaurant's side hears about a complaint, a "talk to the team" request or a missing order
 * here. Without it the customer is given the restaurant's phone instead of "someone will get back to you".
 */
export const careIsAlerted = () => Boolean(alertNumberFor('complaint'));

/** Whether a complaints number of its own is set (/health "complaints"). */
export const complaintsNumberSet = () => Boolean(config.complaints.whatsappNumber);

/**
 * Sends the team a notice: to the complaints number or the team number, as `alertNumberFor(kind)` says. It is
 * recorded first and tried again later when WhatsApp refuses it, so it never throws. `outcome` is what is known
 * right now: 'none' (no number is set for this kind), 'sent' (WhatsApp accepted it;
 * whether it was delivered is reported later by webhook) or 'failed' (refused for now, kept for another try).
 * `fallback` ({ to, message }) is what a customer is sent if the notice is given up on after all, so "I have
 * passed this to our team" is corrected when it turns out not to be true.
 */
export const notifyKitchen = async (text, { id, kind = 'team', subject = null, fallback = null } = {}) => {
  const to = alertNumberFor(kind);
  if (!to) return { outcome: 'none', notice: null };
  const notice = await notices.send({ id, to, audience: 'team', kind, subject, message: { type: 'text', text }, fallback });
  const outcome = ['QUEUED', 'FAILED'].includes(notice.state) ? 'failed' : 'sent';
  if (outcome === 'failed') {
    if (notice.error) console.error('[orders] kitchen notification failed', notice.error);
    // The caller already knows and words its reply accordingly: no second message about it later.
    notice.fallback = null;
  }
  return { outcome, notice };
};

export const orderSummaryForKitchen = (order, customer, location = null) => {
  const lines = (order.items || []).map((i) => `${i.quantity} × ${i.nameEn}${i.customizations?.length ? ` (${i.customizations.map((c) => c.nameEn).join(', ')})` : ''}`);
  const where = order.orderType === 'PICKUP' ? `PICKUP${order.pickupLocation?.nameEn ? ` — ${order.pickupLocation.nameEn} branch` : ''}` :`Delivery: ${order.address || [customer.area, customer.block, customer.street, customer.building].filter(Boolean).join(', ')}`;
  return [
    `New WhatsApp order ${order.orderNumber}`,
    ...lines,
    `Total: KWD ${Number(order.total).toFixed(3)} — ${order.paymentMethod}`,
    where,
    location && order.orderType !== 'PICKUP' ? `Map: https://maps.google.com/?q=${location.lat},${location.lng}` : null,
    `${order.customerName} — ${order.customerPhone}`,
    order.notes ? `Notes: ${order.notes}` : null,
  ]
    .filter(Boolean)
    .join('\n');
};

export const markPaid = async (entry) => {
  if (entry.paid) return;
  // Two notices with ids of their own, recorded before the order is marked paid: neither can be lost between the
  // two steps, a failed message to the customer does not hold up the kitchen's, and each is retried by itself.
  const customer = { id: `paid:${entry.id}`, to: entry.phone, kind: 'payment-received', subject: entry.id, message: { type: 'text', text: t(entry.lang).paymentReceived(entry.orderNumber) } };
  // An order paid on the website's page was held back from the kitchen until now: this is its first notice.
  const team = entry.kitchenText ? `${entry.kitchenText}\nPAID online — start preparing.` : `Order ${entry.orderNumber} PAID online — start preparing.`;
  notices.queue(customer);
  if (config.kitchen.whatsappNumber) notices.queue({ id: `team-paid:${entry.id}`, to: config.kitchen.whatsappNumber, audience: 'team', kind: 'order-paid', subject: entry.id, message: { type: 'text', text: team } });
  entry.paid = true;
  entry.paidAt = Date.now();
  persist();
  const sent = await notices.send(customer);
  if (sent.state === 'QUEUED') console.error('[orders] could not tell the customer the payment arrived yet', entry.orderNumber, sent.error);
  await notifyKitchen(team, { id: `team-paid:${entry.id}`, kind: 'order-paid', subject: entry.id });
};

// The statuses only a paid order can have on the website: it confirms an order the moment its payment arrives,
// and until then the order is hidden from the order desk, so nobody can move it along by hand.
const PAID_STATUSES = ['CONFIRMED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY', 'REACHED', 'DELIVERED'];

/**
 * An order waiting on the website's payment page, read from its status there: still PENDING means not paid yet;
 * the website confirms it the moment the payment arrives, and cancels it when the payment fails or is given up.
 * Only one of the paid statuses counts as proof of payment: any other answer (a status this service does not
 * know) leaves the order unpaid and the kitchen's notice held back.
 * Returns true when this pass has said all there is to say about the new status.
 */
const settleWebsitePayment = async (entry, status) => {
  if (status === 'CANCELLED') {
    await notices.send({ id: `unpaid-cancelled:${entry.id}`, to: entry.phone, kind: 'unpaid-cancelled', subject: entry.id, message: { type: 'text', text: t(entry.lang).unpaidCancelled(entry.orderNumber) } });
    untrack(entry.id);
    return true;
  }
  if (!PAID_STATUSES.includes(status)) return true;
  await markPaid(entry);
  // "Payment received, the kitchen is starting" already covers the confirmation.
  return status === 'CONFIRMED';
};

export const markPaymentFailed = async (entry) => {
  await notices.send({ to: entry.phone, kind: 'payment-failed', subject: entry.id, message: { type: 'text', text: t(entry.lang).paymentFailed(entry.orderNumber) } });
};

/**
 * Records the customer's message for a new kitchen status, and the "did you receive it?" question after the last
 * one. Nothing is sent here: the notices go out, and are retried, on their own (notices.deliverDue). Each has an
 * id made from the order and the status, so recording the same status twice adds nothing, and a status message
 * that never got out is dropped when a newer status of the same order is known.
 */
export const announceStatus = (entry, status) => {
  const copy = t(entry.lang);
  const message = copy.status[status];
  if (message) {
    notices.queue({ id: `status:${entry.id}:${status}`, to: entry.phone, kind: `status-${status.toLowerCase()}`, subject: entry.id, replaces: `status:${entry.id}`, message: { type: 'text', text: message(entry.orderNumber, entry.orderType, entry.pickupBranch) } });
  }
  if (status === 'DELIVERED' || (status === 'READY' && entry.orderType === 'PICKUP')) {
    const buttons = [
      { id: `received:${entry.id}`, title: copy.received },
      { id: `notreceived:${entry.id}`, title: copy.notReceived },
    ];
    notices.queue({ id: `receipt:${entry.id}`, to: entry.phone, kind: 'receipt-question', subject: entry.id, message: { type: 'buttons', text: copy.askReceipt(entry.orderNumber), buttons } });
    entry.receiptAsked = true;
  }
};

// Timed from when the link was last sent, so a cash order switched to online later is not dropped at once.
const isAbandoned = (entry) => !entry.paid && Date.now() - (entry.paymentRequestedAt || entry.createdAt) > config.kitchen.paymentTimeoutMinutes * 60 * 1000;
// Nothing more is said about an order after three days: one whose "did you receive it?" was never answered, or
// that the kitchen never closed, would otherwise be kept (and polled) for ever.
const STALE_MS = 3 * 24 * 60 * 60 * 1000;
const isStale = (entry) => Date.now() - entry.createdAt > STALE_MS;

const pollPass = async () => {
  for (const entry of [...tracked.values()]) {
    if (isAbandoned(entry) || isStale(entry)) {
      untrack(entry.id);
      continue;
    }
    if (entry.receiptAsked) continue;
    let current;
    try {
      current = await mdawra.trackOrder(entry.id);
    } catch (error) {
      if (error.status === 404) untrack(entry.id);
      else console.error('[orders] poll failed for', entry.orderNumber, error.message);
      continue;
    }
    if (current.status === entry.status) continue;
    // What the website says is taken down as it is. The messages about it are recorded before the new status is
    // saved, under ids of their own: a stop between the two steps repeats the step, never the message.
    entry.status = current.status;
    entry.statusAt = Date.now();
    try {
      if (entry.paidThroughWebsite && !entry.paid && (await settleWebsitePayment(entry, current.status))) {
        if (tracked.has(entry.id)) persist();
        continue;
      }
      announceStatus(entry, current.status);
      if (current.status === 'CANCELLED') untrack(entry.id);
      else persist();
    } catch (error) {
      console.error('[orders] status notification failed', error.message);
    }
  }
  // Everything due goes out now: the notices just recorded, and earlier ones WhatsApp refused.
  await notices.deliverDue();
};

let pass = null;
const worker = { startedAt: null, lastPassAt: null, lastError: null };
/**
 * One polling pass; exported so tests can drive it without timers. A pass that is still running (a slow website,
 * a slow WhatsApp) is never joined by a second one: a call made meanwhile gets the pass already under way.
 */
export const pollOnce = () => {
  if (pass) return pass;
  pass = pollPass()
    .then(() => {
      worker.lastPassAt = Date.now();
      worker.lastError = null;
    })
    .finally(() => {
      pass = null;
    });
  return pass;
};

let timer = null;
export const startPolling = () => {
  if (timer || config.kitchen.pollSeconds <= 0) return;
  worker.startedAt = Date.now();
  timer = setInterval(
    () =>
      pollOnce().catch((error) => {
        worker.lastError = error.message;
        console.error('[orders] poll error', error.message);
      }),
    config.kitchen.pollSeconds * 1000,
  );
  timer.unref?.();
};
export const stopPolling = () => {
  clearInterval(timer);
  timer = null;
};
/** For the readiness check: whether the status worker runs, and when it last finished a pass. */
// `awaitingReceipt`: delivered (or ready for pickup), only the customer's "did you receive it?" answer is awaited;
// nothing is checked for it any more, so a restart cannot lose anything about it. `live`: every other order.
export const pollingState = () => {
  const awaitingReceipt = [...tracked.values()].filter((entry) => entry.receiptAsked).length;
  return { running: Boolean(timer), busy: Boolean(pass), tracked: tracked.size, live: tracked.size - awaitingReceipt, awaitingReceipt, ...worker };
};

export const recordFeedback = ({ entry, rating, comment }) => {
  const record = { orderId: entry.id, orderNumber: entry.orderNumber, phone: entry.phone, rating, comment: comment || null, createdAt: new Date().toISOString() };
  feedback.push(record);
  writeJson(FEEDBACK_FILE, feedback);
  untrack(entry.id);
  return record;
};

export const listFeedback = () => [...feedback].reverse();

/**
 * A complaint's reference: C-MMDD-HHMM in Kuwait time (C-1209-0742), with a letter added for a second one in the
 * same minute. A running number (C-0001) started again at 1 with every restart on a host without a disk, so
 * nearly every complaint carried the same reference.
 */
const complaintRef = (now) => {
  const local = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  const two = (n) => String(n).padStart(2, '0');
  const base = `C-${two(local.getUTCMonth() + 1)}${two(local.getUTCDate())}-${two(local.getUTCHours())}${two(local.getUTCMinutes())}`;
  let ref = base;
  for (let i = 0; complaints.some((c) => c.ref === ref); i += 1) ref = `${base}${String.fromCharCode(98 + i)}`;
  return ref;
};

/** Logs a customer complaint for the team; returns the record with its reference (see `complaintRef`). */
export const recordComplaint = ({ phone, name, orderNumber, text, now = new Date() }) => {
  const record = {
    ref: complaintRef(now),
    phone,
    name: name || null,
    orderNumber: orderNumber || null,
    text,
    status: 'OPEN',
    createdAt: new Date().toISOString(),
  };
  complaints.push(record);
  writeJson(COMPLAINTS_FILE, complaints);
  return record;
};

/**
 * More from the customer about a complaint already logged: kept on the same record (one ticket per problem).
 * Returns the record, or null when there is no complaint with that reference.
 */
export const addToComplaint = (ref, text, now = new Date()) => {
  const record = complaints.find((c) => c.ref === ref);
  if (!record) return null;
  record.followUps = [...(record.followUps || []), { text, at: now.toISOString() }];
  writeJson(COMPLAINTS_FILE, complaints);
  return record;
};

/** The customer's order that is still on its way: placed, not delivered and not cancelled. Newest first. */
export const liveFor = (phone) => forPhone(phone).find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) || null;

export const listComplaints = () => [...complaints].reverse();
