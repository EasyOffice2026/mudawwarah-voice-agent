import crypto from 'crypto';
import { config } from './config.js';
import { readJson, writeJson } from './storage.js';

/**
 * Checkout attempts: one record per order sent to the website, written to disk BEFORE the request goes out.
 *
 * Each attempt has its own idempotency key, sent with the request and with every later try of the same order. When
 * the website does not answer clearly (a timeout, a dropped connection, a gateway error, an answer that is not an
 * order), the order may or may not exist: the attempt stays UNCERTAIN, and no other order is sent for that
 * customer until its outcome is known (see `reconcileOnce` in flow.js and README, "Uncertain orders").
 *
 * States: SUBMITTING (the request is out) → PLACED | REJECTED (the website said no) | UNCERTAIN →
 * PLACED | REJECTED | RELEASED (given up after the hold, or settled by the team as not placed).
 * With DATA_DIR the file survives a restart; a request that was out when the process stopped is UNCERTAIN.
 */

const NAME = 'checkouts.json';
const attempts = new Map();
const OPEN = ['SUBMITTING', 'UNCERTAIN'];
// Settled attempts are kept a few days for looking into a complaint, then dropped.
const KEEP_SETTLED_MS = 3 * 24 * 60 * 60 * 1000;

const persist = () => {
  for (const [key, attempt] of attempts) {
    if (!OPEN.includes(attempt.state) && Date.now() - (attempt.settledAt || attempt.createdAt) > KEEP_SETTLED_MS) attempts.delete(key);
  }
  // Written in one piece and renamed (storage.js), so a crash mid-write cannot leave half a file.
  writeJson(NAME, Object.fromEntries(attempts));
};

/** Reads the saved attempts (at start, and in tests that stand in for a restart). */
export const load = () => {
  attempts.clear();
  let changed = false;
  for (const [key, attempt] of Object.entries(readJson(NAME, {}))) {
    // The process stopped while the request was out: nobody saw the answer, and nobody was told. `interrupted`
    // stays on the attempt until the customer and the team have been (see `recover` in flow.js).
    if (attempt.state === 'SUBMITTING') {
      Object.assign(attempt, { state: 'UNCERTAIN', reason: 'the service restarted while the order was being sent', interrupted: true });
      changed = true;
    }
    attempts.set(key, attempt);
  }
  if (changed) persist();
};
load();

/** Attempts cut off by a restart whose customer has not been told yet. */
export const interrupted = () => [...attempts.values()].filter((a) => a.state === 'UNCERTAIN' && a.interrupted);
export const noticed = (attempt) => {
  attempt.interrupted = false;
  persist();
};

/**
 * Records the order about to be sent. `terms` is what the customer agreed to (the review's snapshot), `payload`
 * the request body, `context` what is needed to finish the order without the chat (customer, pin, branch name).
 */
export const begin = ({ phone, lang, reviewId, terms, payload, context }) => {
  const now = Date.now();
  const attempt = { key: crypto.randomUUID(), phone, lang: lang || 'en', reviewId, terms, payload, context, state: 'SUBMITTING', reason: null, orderId: null, orderNumber: null, tries: 1, createdAt: now, lastTriedAt: now, settledAt: null };
  attempts.set(attempt.key, attempt);
  persist();
  return attempt;
};

export const get = (key) => attempts.get(key) || null;
/** The customer's attempt whose outcome is not known yet, if any: while there is one, no other order is sent. */
export const openFor = (phone) => [...attempts.values()].find((a) => a.phone === phone && OPEN.includes(a.state)) || null;
export const uncertain = () => [...attempts.values()].filter((a) => a.state === 'UNCERTAIN').sort((a, b) => a.createdAt - b.createdAt);
export const list = () => [...attempts.values()].sort((a, b) => b.createdAt - a.createdAt);

export const markUncertain = (attempt, reason) => {
  Object.assign(attempt, { state: 'UNCERTAIN', reason: String(reason || '').slice(0, 300) });
  persist();
  return attempt;
};

/** One more try of the same order with the same key (only when the website answers a repeated key with the first order). */
export const markRetried = (attempt) => {
  Object.assign(attempt, { tries: attempt.tries + 1, lastTriedAt: Date.now() });
  persist();
  return attempt;
};

/** PLACED, REJECTED or RELEASED: the outcome is known (or given up on), and the customer may order again. */
export const settle = (attempt, state, extra = {}) => {
  Object.assign(attempt, { state, settledAt: Date.now(), ...extra });
  persist();
  return attempt;
};

/**
 * How long an uncertain attempt blocks the customer's next order. Paid through the website's payment page, an
 * order that did go through is hidden from the kitchen and charges nothing until its link is paid, and the customer
 * never got that link: a second order cannot become a second delivery, so the hold is short. An order paid on
 * delivery goes straight to the kitchen, so there the hold is long, to leave time to check it by hand.
 */
export const holdMs = (attempt) => (attempt.context?.heldUnpaid ? config.checkout.holdMinutes : config.checkout.holdOnDeliveryMinutes) * 60 * 1000;

export const clearAll = () => attempts.clear();
