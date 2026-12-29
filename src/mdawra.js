import { config } from './config.js';
import { withoutCopies } from './menuCopies.js';
import { arrangeMenu, hideCategories } from './menuOrder.js';

/**
 * Client for the Mdawra ordering API — the restaurant website's backend. The
 * agent never touches the database: the menu, settings and order creation all
 * go through the same public endpoints the customer site uses.
 */

// The website can take most of a minute to wake up after a quiet spell; past that a customer's chat must not hang.
const TIMEOUT_MS = 45_000;
// Placing an order is given longer: giving up on a slow website does not stop it from finishing the order, and the
// customer, told it failed, would order a second time.
const ORDER_TIMEOUT_MS = 120_000;

/** True when a request was given up on for taking too long: the website may still have carried it out. */
export const timedOut = (error) => error?.name === 'TimeoutError' || error?.name === 'AbortError';

const request = async (path, init = {}, timeoutMs = TIMEOUT_MS) => {
  const response = await fetch(`${config.mdawra.apiUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'Content-Type': 'application/json', 'X-Tenant': config.mdawra.tenant, ...(init.headers || {}) },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.error || body?.message || `Mdawra API ${path} failed with status ${response.status}`);
    error.status = response.status;
    // Whether the website itself answered (its errors are JSON) or something in front of it did (a gateway page).
    error.fromWebsite = body !== null;
    // The website's own reason, when it gives one in a form a program can read ({ details: { code } }).
    error.code = body?.details?.code || null;
    error.details = body?.details && typeof body.details === 'object' && !Array.isArray(body.details) ? body.details : null;
    // The whole answer, for an endpoint whose refusal is itself an answer (cancel-unpaid's 409 "not_cancellable").
    error.body = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    throw error;
  }
  // "200" with a page that is not JSON (a host's "starting up" page) is an outage, not an answer.
  if (body === null) {
    const error = new Error(`Mdawra API ${path} did not answer with JSON`);
    error.status = 502;
    throw error;
  }
  return body;
};

/**
 * A list endpoint must answer with a list: anything else is treated as an outage, never cached as the menu. An
 * empty list is an answer like any other ("no delivery areas are set up"); it is not the same as no answer.
 */
const list = async (path) => {
  const body = await request(path);
  if (!Array.isArray(body)) {
    const error = new Error(`Mdawra API ${path} did not answer with a list`);
    error.status = 502;
    throw error;
  }
  return body;
};

/** The settings are one object of named values; a list or a bare value in their place is an outage. */
const object = async (path, init) => {
  const body = await request(path, init);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const error = new Error(`Mdawra API ${path} did not answer with settings`);
    error.status = 502;
    throw error;
  }
  return body;
};

const cache = new Map();
// Requests under way, by key: customers writing at the same moment share one request instead of each sending their own.
const loading = new Map();
// Counts the times the cache was cleared: an answer that was asked for before a clear is not kept after it.
let cleared = 0;
const refresh = async (key, loader, hit) => {
  const asOf = cleared;
  let value;
  try {
    value = await loader();
  } catch (error) {
    // The website did not answer: the last copy (a few minutes old) keeps customers served. An order placed from
    // it is still checked by the website itself. A 4xx is an answer, not an outage, so it is passed on.
    if (!hit || (error.status && error.status < 500)) throw error;
    // Only so long, though: prices and areas from a copy older than MENU_STALE_SECONDS are not trusted any more.
    const age = Date.now() - hit.fetchedAt;
    if (age > config.mdawra.staleSeconds * 1000) {
      console.error(`[mdawra] ${key} could not be refreshed and the last copy is ${Math.round(age / 60000)} min old, too old to use: ${error.message}`);
      throw error;
    }
    console.error(`[mdawra] ${key} could not be refreshed, using the last copy: ${error.message}`);
    return hit.value;
  }
  if (asOf === cleared) cache.set(key, { value, fetchedAt: Date.now(), expires: Date.now() + config.mdawra.cacheSeconds * 1000 });
  return value;
};
const cached = (key, loader) => {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit.value);
  if (loading.has(key)) return loading.get(key);
  const pending = refresh(key, loader, hit).finally(() => {
    if (loading.get(key) === pending) loading.delete(key);
  });
  loading.set(key, pending);
  return pending;
};
/** Forgets everything, or one cached answer ('menu', 'settings', 'pickup-locations', 'zones', 'promotions'). */
export const clearCache = (key) => {
  cleared += 1;
  if (key) {
    cache.delete(key);
    loading.delete(key);
  } else {
    cache.clear();
    loading.clear();
  }
};

/**
 * Visible categories with their available items and customization options. A dish the website lists twice
 * (see menuCopies.js) is in it once, so every WhatsApp menu, the catalogue feed and the agent show it once.
 * Categories come in the website's order with Drinks and Ice Cream moved to the end (menuOrder.js), so every
 * WhatsApp menu lists them the same way. Categories not sold on WhatsApp (Ice Cream, `MENU_HIDDEN_CATEGORIES`) are
 * left out, so no menu, feed, agent or WhatsApp cart offers them.
 */
export const getMenu = () =>
  cached('menu', async () => arrangeMenu(hideCategories(withoutCopies(await list('/categories')), config.menuHidden), config.menuLast));

export const getSettings = () => cached('settings', () => object('/settings'));

/** Active pickup branches with their weekly hours, as the website's checkout shows them. */
export const getPickupLocations = () => cached('pickup-locations', () => list('/pickup-locations'));

/** Delivery zones (area → branch, fee, minimum, ETA, branch open now), as the website's checkout uses them. */
export const getZones = () => cached('zones', () => list('/zones'));

/** Promo codes running right now (code, type, value, minimum order), as the website's offer strip shows them. */
export const getPromotions = () => cached('promotions', () => list('/promotions'));

/**
 * Places an order. The idempotency key travels as a header and as `clientReference`, the same on every try of the
 * same order, and the payload carries `expectedTotal`, the total the customer agreed to. A website that honours
 * them (README, "What the website needs") answers a repeat with the first order and refuses a changed price with
 * PRICE_CHANGED; one that does not ignores them, so nothing here relies on them: see `orderFailure`.
 */
export const createOrder = (payload, { idempotencyKey } = {}) =>
  request(
    '/orders',
    { method: 'POST', headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}, body: JSON.stringify(idempotencyKey ? { ...payload, clientReference: idempotencyKey } : payload) },
    ORDER_TIMEOUT_MS,
  );

/** An answer to POST /orders that really is an order: an id, a number and a total. */
export const isOrder = (body) => Boolean(body && typeof body === 'object' && body.id && body.orderNumber && body.total !== null && body.total !== '' && Number.isFinite(Number(body.total)));

/**
 * What a failed POST /orders means for the order:
 * - 'price_changed': the website priced the order differently from the agreed total and placed nothing.
 * - 'rejected': the website said no (4xx): nothing was placed. A 408 is a timeout by another name, so not this.
 * - 'payment_page_down': the website made the order, could not open its payment page and cancelled it (its own 502).
 * - 'uncertain': anything else (no answer in time, a dropped connection, a gateway error, a 5xx, an answer that
 *   is not an order). The order may exist, so it is never simply sent again.
 */
export const orderFailure = (error) => {
  const status = Number(error?.status);
  if (status === 409 && error.code === 'PRICE_CHANGED') return 'price_changed';
  // The same key is still being worked on, or was used for another checkout: an order may exist either way.
  if (error?.code === 'IDEMPOTENCY_IN_PROGRESS' || error?.code === 'IDEMPOTENCY_KEY_REUSED') return 'uncertain';
  if (status === 502 && error.fromWebsite && /payment page could not be opened/i.test(error.message || '')) return 'payment_page_down';
  if (status >= 400 && status < 500 && status !== 408) return 'rejected';
  return 'uncertain';
};

export const trackOrder = (id) => request(`/orders/track/${id}`);

/**
 * Asks the website to cancel an order its customer has not paid (POST /orders/:id/cancel-unpaid). The website asks
 * the payment gateway first and cancels only an order still waiting for its online payment, so a payment already
 * made is never lost. Only the bot may call it (X-Support-Key, the website's WHATSAPP_BOT_KEY), and only with the
 * phone the order was placed with. Answers { result: 'cancelled' | 'already_paid', paid, orderNumber, status, ... };
 * 409 with result 'not_cancellable' is an answer too (error.body), any other failure throws.
 */
export const cancelUnpaid = (id, phone) =>
  request(`/orders/${encodeURIComponent(id)}/cancel-unpaid`, { method: 'POST', headers: { 'X-Support-Key': config.support.key }, body: JSON.stringify({ phone: String(phone || '') }) });

/**
 * One day's report as a short message, all branches (GET /reports/daily/text, website feat/daily-report), by the
 * key the bot shares with the support inbox: { date, branchId, lang, text }. `date` is YYYY-MM-DD, the restaurant's
 * calendar day; `lang` en or ar. 401 without the right key, 400 for a bad or future date. An answer without a
 * text is an outage, never sent as an empty report.
 */
export const dailyReportText = async (date, lang = 'en') => {
  const body = await request(`/reports/daily/text?date=${encodeURIComponent(date)}&lang=${lang === 'ar' ? 'ar' : 'en'}`, {
    headers: { 'X-Support-Key': config.support.key },
  });
  if (typeof body?.text !== 'string' || !body.text.trim()) {
    const error = new Error('Mdawra API /reports/daily/text answered without a text');
    error.status = 502;
    throw error;
  }
  return body;
};

/**
 * The team's WhatsApp number and hours as the owner saved them (GET /settings/team, website Admin -> Settings ->
 * WhatsApp team alerts), by the key the bot shares with the support inbox: { teamWhatsappNumber, teamHours }, either
 * may be empty. Never cached here: teamSettings.js keeps the last answer. 401 without the right key, 404 on a website
 * that has no team settings yet. Not part of GET /settings, which answers anyone.
 */
export const getTeamSettings = () => object('/settings/team', { headers: { 'X-Support-Key': config.support.key } });
