import fs from 'fs';
import path from 'path';
import { config } from './config.js';

/**
 * Per-customer conversation state, keyed by WhatsApp number.
 *
 * Kept in memory and, when DATA_DIR is set, mirrored to a JSON file so a
 * restart does not lose a half-built order. A cart is small and the number
 * of concurrent conversations for one restaurant is tiny, so this is enough
 * without a database.
 */

const FILE = config.dataDir ? path.join(config.dataDir, 'sessions.json') : null;
const store = new Map();

const load = () => {
  if (!FILE || !fs.existsSync(FILE)) return;
  try {
    for (const [phone, session] of Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')))) store.set(phone, session);
  } catch (error) {
    console.error('[sessions] could not read persisted sessions', error.message);
  }
};

const write = () => {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(Object.fromEntries(store)));
  } catch (error) {
    console.error('[sessions] could not persist sessions', error.message);
  }
};
let flushTimer = null;
const flush = () => {
  if (!FILE) return;
  clearTimeout(flushTimer);
  flushTimer = setTimeout(write, 200);
};
/** Writes the conversations at once (before an order goes out), instead of a moment later. */
export const flushNow = () => {
  if (!FILE) return;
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
  lastOrderId: null,
  lastOrderNumber: null,
  history: [],
  updatedAt: Date.now(),
});

const isExpired = (session) => Date.now() - session.updatedAt > config.whatsapp.sessionTtlMinutes * 60 * 1000;

/** What is kept of a conversation that went quiet: who the customer is and their last order, not the chat or the cart. */
const renewed = (existing, waName) => ({
  ...blank(existing.phone, waName || existing.waName),
  lang: existing.lang,
  customer: { ...existing.customer, notes: null },
  lastOrderId: existing.lastOrderId,
  lastOrderNumber: existing.lastOrderNumber,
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
  return save(session);
};

/** The stored conversation exactly as it is, without renewing an expired one (diagnostics and tests). */
export const peek = (phone) => store.get(phone) || null;

export const clearAll = () => store.clear();
