import { config } from './config.js';
import { fileFor, readJson, writeJson } from './storage.js';

/**
 * Per-customer conversation state, keyed by WhatsApp number.
 *
 * Kept in memory and, when DATA_DIR is set, mirrored to a JSON file so a
 * restart does not lose a half-built order. A cart is small and the number
 * of concurrent conversations for one restaurant is tiny, so this is enough
 * without a database.
 */

const NAME = 'sessions.json';
const store = new Map();

/** Reads the saved conversations (at start, and in tests that stand in for a restart). */
export const load = () => {
  store.clear();
  for (const [phone, session] of Object.entries(readJson(NAME, {}))) store.set(phone, session);
};

const write = () => writeJson(NAME, Object.fromEntries(store));
let flushTimer = null;
const flush = () => {
  if (!fileFor(NAME)) return;
  clearTimeout(flushTimer);
  flushTimer = setTimeout(write, 200);
};
/** Writes the conversations at once (before an order goes out, after a message is handled), instead of a moment later. */
export const flushNow = () => {
  if (!fileFor(NAME)) return;
  clearTimeout(flushTimer);
  write();
};

load();

export const blank = (phone, waName) => ({
  phone,
  waName: waName || null,
  lang: null,
  cart: [],
  customer: { name: null, phone: null, area: null, block: null, street: null, building: null, notes: null },
  paymentMethod: null,
  promoCode: null,
  orderType: null,
  pickupLocationId: null,
  location: null,
  // The order summary waiting for the customer's yes: { id, key, terms, createdAt, shownSeq } (see flow.js, reviewOrder).
  review: null,
  // Counts the replies sent in this chat: a typed "yes" counts only when the summary was the last thing said.
  replySeq: 0,
  // The inbound message being handled now, and the last one handled to the end (ids from inbox.js). After a
  // restart they tell whether a message that was under way left anything behind in this saved conversation.
  inFlight: null,
  handled: null,
  lastOrderId: null,
  lastOrderNumber: null,
  // How the last order is paid (CASH, CARD, ONLINE), for "where is my order" once it is no longer tracked.
  lastOrderPayment: null,
  // What the last order held and where it went, for "Order again" (flow.js, orderAgainReply): its lines with menu
  // ids and options, the order type, the branch or the address and pin. Saved when the order is placed.
  lastOrder: null,
  // "Order again" asked whether to use last time's address or branch: { orderId, askedSeq } (flow.js).
  again: null,
  // Catalogue item ids whose price this chat has shown (a quote, a menu, a list, a photo): an item is added to the
  // cart only after its price was shown (flow.js, priceGate). `pendingAdd`: { lines, askedSeq } waiting for a yes.
  pricesShown: [],
  pendingAdd: null,
  // A time the customer asked for ("at 5:00"): HH:MM in Kuwait time and the moment it stands for (flow.js).
  requestedTime: null,
  requestedAt: null,
  // While closed: { at } is when the kept order is sent to the customer to confirm (flow.js, scheduledOnce).
  scheduled: null,
  // What was last said about the branch being closed, so it is said once per closing (flow.js, closedNotice).
  closedNotice: null,
  // Delivery areas the customer has said yes to in this chat: never asked about again (flow.js, runAgent).
  confirmedZones: [],
  // The last complaint logged in this chat: { ref, at, text }, so the customer is not asked to describe it again,
  // and more about it goes into the same ticket while it is open (flow.js, logComplaint). `at`: its last message.
  lastComplaint: null,
  // "Do you want to cancel order N?" was asked: { orderId, orderNumber, askedSeq } (flow.js, cancelOrderReply).
  cancelAsk: null,
  // When the customer last wrote: a message to them outside WhatsApp's 24-hour window is refused.
  lastInboundAt: null,
  // The customer asked for a person and the team was told: { at, remindedAt } (flow.js, handoffReply). Cleared when
  // staff answer from the inbox.
  handoff: null,
  history: [],
  updatedAt: Date.now(),
});

// A kept order waiting to be sent at opening (`scheduled`) keeps its conversation until then.
const isExpired = (session) =>
  Date.now() - session.updatedAt > config.whatsapp.sessionTtlMinutes * 60 * 1000 && !(session.scheduled && session.scheduled.at + 3600 * 1000 > Date.now());

/** What is kept of a conversation that went quiet: who the customer is and their last order, not the chat or the cart. */
const renewed = (existing, waName) => ({
  ...blank(existing.phone, waName || existing.waName),
  lang: existing.lang,
  customer: { ...existing.customer, notes: null },
  lastOrderId: existing.lastOrderId,
  lastOrderNumber: existing.lastOrderNumber,
  lastOrderPayment: existing.lastOrderPayment ?? null,
  lastOrder: existing.lastOrder ?? null,
  // A request for a person outlives a quiet spell (the team may be away all night).
  handoff: existing.handoff ?? null,
  // So is an open complaint: more about it after a quiet spell still goes into the same ticket.
  lastComplaint: existing.lastComplaint ?? null,
});

export const get = (phone, waName) => {
  const existing = store.get(phone);
  if (!existing) {
    const session = blank(phone, waName);
    store.set(phone, session);
    return session;
  }
  if (isExpired(existing)) {
    const fresh = renewed(existing, waName);
    store.set(phone, fresh);
    return fresh;
  }
  if (waName && waName !== existing.waName) existing.waName = waName;
  return existing;
};

// Conversations that went quiet are cut down to what is kept of them (see `renewed`) every so often, so the chat
// history of every customer who ever wrote does not stay in memory, and in the saved file, for ever.
const SWEEP_EVERY = 200;
let savesSinceSweep = 0;
const sweep = () => {
  for (const [phone, session] of store) {
    if (session.history?.length && isExpired(session)) store.set(phone, { ...renewed(session), updatedAt: session.updatedAt });
  }
};

export const save = (session) => {
  session.updatedAt = Date.now();
  store.set(session.phone, session);
  savesSinceSweep += 1;
  if (savesSinceSweep >= SWEEP_EVERY) {
    savesSinceSweep = 0;
    sweep();
  }
  flush();
  return session;
};

export const remember = (session, role, content) => {
  if (!content) return;
  session.history.push({ role, content: String(content).slice(0, 1500) });
  if (session.history.length > config.openai.historyLimit) session.history.splice(0, session.history.length - config.openai.historyLimit);
};

/**
 * Empties the cart and order draft but keeps what we know about the customer: name, number and address. The notes
 * belonged to that order ("no onions", "ring the bell"), so they do not travel to the next one.
 */
export const resetOrder = (session) => {
  session.cart = [];
  session.customer = { ...session.customer, notes: null };
  session.promoCode = null;
  session.paymentMethod = null;
  session.paymentRefused = null;
  session.orderType = null;
  session.pickupLocationId = null;
  session.location = null;
  session.review = null;
  session.areaCheck = null;
  session.again = null;
  session.pendingAdd = null;
  session.requestedTime = null;
  session.requestedAt = null;
  session.scheduled = null;
  session.closedNotice = null;
  return save(session);
};

/** Every stored conversation (the worker that sends kept orders at opening). */
export const all = () => [...store.values()];

/** The stored conversation exactly as it is, without renewing an expired one (diagnostics and tests). */
export const peek = (phone) => store.get(phone) || null;

export const clearAll = () => store.clear();
