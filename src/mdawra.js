import { config } from './config.js';
import { withoutCopies } from './menuCopies.js';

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

/** A list endpoint must answer with a list: anything else is treated as an outage, never cached as the menu. */
const list = async (path) => {
  const body = await request(path);
  if (!Array.isArray(body)) {
    const error = new Error(`Mdawra API ${path} did not answer with a list`);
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
    console.error(`[mdawra] ${key} could not be refreshed, using the last copy: ${error.message}`);
    return hit.value;
  }
  if (asOf === cleared) cache.set(key, { value, expires: Date.now() + config.mdawra.cacheSeconds * 1000 });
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
 */
export const getMenu = () => cached('menu', async () => withoutCopies(await list('/categories')));

export const getSettings = () => cached('settings', () => request('/settings'));

/** Active pickup branches with their weekly hours, as the website's checkout shows them. */
export const getPickupLocations = () => cached('pickup-locations', () => request('/pickup-locations'));

/** Delivery zones (area → branch, fee, minimum, ETA, branch open now), as the website's checkout uses them. */
export const getZones = () => cached('zones', () => request('/zones'));

/** Promo codes running right now (code, type, value, minimum order), as the website's offer strip shows them. */
export const getPromotions = () => cached('promotions', () => request('/promotions'));

export const createOrder = (payload) => request('/orders', { method: 'POST', body: JSON.stringify(payload) }, ORDER_TIMEOUT_MS);

export const trackOrder = (id) => request(`/orders/track/${id}`);
