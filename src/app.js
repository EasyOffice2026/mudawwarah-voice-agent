import crypto from 'node:crypto';
import express from 'express';
import { config, isWhatsappConfigured } from './config.js';
import { checkKey } from './openai.js';
import * as wa from './whatsapp.js';
import * as orders from './orders.js';
import * as payment from './payment.js';
import { handleInbound, resolveCheckout, reconcilingState, staffReply, releaseToBot } from './flow.js';
import * as support from './support.js';
import * as checkouts from './checkouts.js';
import * as inbox from './inbox.js';
import * as notices from './notices.js';
import * as storage from './storage.js';
import * as mdawra from './mdawra.js';
import * as sessions from './sessions.js';
import { catalogFeedCsv } from './catalog.js';
import { isMenuPageEnabled, readMenuToken, submissionId, renderMenuPage, cartFromPage } from './menuPage.js';

export const app = express();
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

// Liveness. For a keep-awake monitor and the host's health check: answers at once and calls nothing outside, so
// pinging it every few minutes costs no OpenAI or Meta request. It says only "the process is up": the host
// restarts the service when this fails, and a restart fixes none of the things /ready and /health report.
app.get('/ping', (_req, res) => res.type('text').send('ok'));

/** Whether a timed worker does its rounds: started, and a pass finished not long ago. */
const workerState = (state, now) => {
  const every = config.kitchen.pollSeconds * 1000;
  let reason = null;
  if (!(every > 0)) reason = 'switched off (ORDER_POLL_SECONDS is 0)';
  else if (!state.running) reason = 'not started';
  else if (now - (state.lastPassAt || state.startedAt) > Math.max(3 * every, 120_000)) reason = `no pass has finished since ${new Date(state.lastPassAt || state.startedAt).toISOString()}`;
  return { ready: reason === null, reason, lastPassAt: state.lastPassAt ? new Date(state.lastPassAt).toISOString() : null, lastError: state.lastError };
};

// Readiness: can the service do its work right now? Three parts, each with its own answer, and 503 when any is not
// ready. Calls nothing outside (OpenAI and the rest are /health's job), so it can be asked often.
// - webhook: Meta's messages can be checked (signing secret), the address can be verified, replies can be sent.
// - storage: what must outlive a restart can be written. `durable: false` (no DATA_DIR) is ready, but volatile.
// - workers: order status updates and the settling of uncertain orders run on their timers.
app.get('/ready', (_req, res) => {
  const now = Date.now();
  const webhook = { ready: false, signingSecret: Boolean(config.whatsapp.appSecret), verifyToken: Boolean(config.whatsapp.verifyToken), sendCredentials: isWhatsappConfigured() };
  webhook.ready = webhook.signingSecret && webhook.verifyToken && webhook.sendCredentials;
  const disk = storage.status();
  // Kept in memory only, everything in flight (an order being sent, a payment being waited on, a queued message) is
  // lost on a restart: that is not ready for customers, unless ALLOW_VOLATILE_STORAGE says it is a trial run.
  const store = {
    ready: disk.durable ? disk.writable === true : config.allowVolatileStorage,
    durable: disk.durable,
    volatile: !disk.durable,
    writable: disk.writable,
    error: disk.error || (disk.durable ? null : 'DATA_DIR is not set: conversations, checkouts, payments being waited on and queued messages are lost on a restart or deploy'),
  };
  const orderStatus = workerState(orders.pollingState(), now);
  const uncertainOrders = workerState(reconcilingState(), now);
  const workers = {
    ready: orderStatus.ready && uncertainOrders.ready,
    orderStatus,
    uncertainOrders,
    // What is waiting on them right now.
    // liveOrders is what a deploy waits for: trackedOrders also counts delivered orders only awaiting the customer's
    // "did you receive it?" answer (awaitingReceipt), kept up to 3 days.
    waiting: { trackedOrders: orders.pollingState().tracked, liveOrders: orders.pollingState().live, awaitingReceipt: orders.pollingState().awaitingReceipt, ordersToCheck: checkouts.uncertain().length, inboundMessages: inbox.waiting().length, notices: notices.queued().length, noticesGivenUp: notices.failed().length, inboxCopies: support.queued().length },
  };
  const ready = webhook.ready && store.ready && workers.ready;
  res.status(ready ? 200 : 503).json({ ready, webhook, storage: store, workers });
});

// ok stays true while the server runs (a host restarting it would not fix a bad key); openai is whether OpenAI
// really accepts the key, with its reason when not, since without it every customer gets "assistant offline".
app.get('/health', async (_req, res) => {
  const ai = await checkKey();
  res.json({
    ok: true,
    whatsapp: isWhatsappConfigured(),
    openai: ai.ok,
    ...(ai.ok ? {} : { openaiError: ai.error }),
    // "website": the restaurant's website takes the payment; whether it is on is the website's own setting.
    payment: payment.viaWebsite() || payment.isOnlinePaymentEnabled() ? config.payment.provider : 'none',
    // false: no team number is set (new orders, payments, checks and ratings; complaints too without the next one).
    team: orders.teamIsAlerted(),
    // true: complaints, "talk to our team", cancels the bot cannot do and "order not received" go to their own number.
    complaints: orders.complaintsNumberSet(),
    tenant: config.mdawra.tenant,
  });
});

// Meta webhook verification handshake. Without a verify token set nothing passes (an empty token would match an
// empty one), and the challenge goes back as plain text: it is whatever the caller sent.
app.get('/webhook', (req, res) => {
  const token = config.whatsapp.verifyToken;
  if (token && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === token) {
    return res.status(200).type('text').send(String(req.query['hub.challenge'] ?? ''));
  }
  return res.sendStatus(403);
});

/**
 * Meta's webhook. In this order:
 * 1. No signing secret, no entry: without WHATSAPP_APP_SECRET nobody can tell Meta's requests from anyone else's,
 *    so every request is refused (503: Meta keeps the messages and sends them again once the secret is set).
 * 2. Each new message is written to the inbound log (inbox.js) before Meta is told "received". A message id is
 *    taken in once, also across restarts (with DATA_DIR): Meta repeats webhooks, and a customer's message must
 *    never be acted on twice. If the log cannot be written, the answer is 503 and Meta sends the webhook again.
 * 3. 200, and only then the messages are handled: one customer's messages one after another, in the order they
 *    were sent (flow.js, handleInbound).
 */
app.post('/webhook', (req, res) => {
  if (!config.whatsapp.appSecret) {
    console.error('[webhook] refused: WHATSAPP_APP_SECRET is not set, so requests cannot be checked to be from Meta');
    return res.status(503).json({ error: 'webhook signing secret is not configured' });
  }
  if (!wa.verifySignature(req.rawBody, req.get('x-hub-signature-256'))) {
    console.error('[webhook] rejected: invalid signature (check WHATSAPP_APP_SECRET)');
    return res.sendStatus(401);
  }
  const fields = (req.body?.entry || []).flatMap((e) => (e.changes || []).map((c) => c.field));
  console.log('[webhook] received', fields.join(',') || '(no changes)');
  const accepted = [];
  let lost = false;
  let undelivered = false;
  for (const entry of req.body?.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      if (config.whatsapp.phoneNumberId && value.metadata?.phone_number_id && value.metadata.phone_number_id !== config.whatsapp.phoneNumberId) continue;
      for (const status of value.statuses || []) {
        // The report is matched to the notice it belongs to (an order update, a team alert): delivered ones are
        // marked so, failed ones are tried again or given up on (notices.js).
        const notice = notices.onStatus(status);
        if (status.status !== 'failed') continue;
        undelivered = undelivered || Boolean(notice);
        // A reply Meta could not deliver (number not on the test list, 24-hour window closed, payment problem) is
        // only reported here, after the send itself succeeded: without this line "I got no reply" leaves no trace.
        const why = (status.errors || []).map((e) => `${e.code} ${e.title || ''}${e.error_data?.details ? ` (${e.error_data.details})` : ''}`.trim()).join('; ');
        console.error(`[webhook] message to …${String(status.recipient_id || '').slice(-4)} was not delivered: ${why || 'no reason given'}`);
        if (notice) console.error(`[webhook] it was the ${notice.kind} notice; ${notice.state === 'QUEUED' ? 'it will be sent again' : 'it will not be sent again'}`);
      }
      wa.noteOwnNumber(value.metadata?.display_phone_number);
      const contacts = value.contacts || [];
      // Oldest first: two messages in one webhook are handled in the order the customer sent them.
      const messages = [...(value.messages || [])].sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
      for (const message of messages) {
        const waName = contacts.find((c) => c.wa_id === message.from)?.profile?.name;
        const input = wa.extractInput(message);
        if (input.ignore) continue;
        try {
          const event = inbox.accept({ id: message.id, phone: message.from, input: { waName, ...input, mimeType: message.audio?.mime_type } });
          if (event) accepted.push(event);
        } catch (error) {
          lost = true;
          console.error('[webhook] could not write a message to the inbound log; asking Meta to send it again', error.message);
        }
      }
    }
  }
  res.sendStatus(lost ? 503 : 200);
  // A notice reported as not delivered may have left something to send at once (the customer's correction after a
  // team alert that never arrived); the rest waits for its next try.
  if (undelivered) notices.deliverDue().catch((error) => console.error('[webhook] could not send the notices that are due', error.message));
  for (const event of accepted) {
    wa.markAsRead(event.id);
    handleInbound({ ...event.input, phone: event.phone, eventId: event.id }).catch((error) => console.error('[webhook] failed handling message', event.id, error));
  }
});

// Payment gateway return / webhook. The result is always re-checked with the
// provider before an order is treated as paid.
app.all('/payments/callback', async (req, res) => {
  // Paid through the website, the gateway reports to the website, never here.
  if (payment.viaWebsite() || !payment.isOnlinePaymentEnabled()) return res.status(404).send('Online payment is not enabled');
  try {
    const status = await payment.getPaymentStatus({ ...req.query, ...(req.body || {}) });
    const entry = orders.byPaymentReference(status.reference);
    if (entry) {
      if (status.paid) await orders.markPaid(entry);
      else if (status.failed) await orders.markPaymentFailed(entry);
    }
    const lang = entry?.lang || 'en';
    const text = status.paid ? (lang === 'ar' ? 'تم الدفع بنجاح، ارجع إلى واتساب.' : 'Payment successful — you can return to WhatsApp.') : lang === 'ar' ? 'لم يتم الدفع.' : 'Payment was not completed.';
    return res.status(200).type('html').send(`<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:3rem"><h2>${text}</h2></body>`);
  } catch (error) {
    console.error('[payments] callback failed', error.message);
    return res.status(502).send('Could not verify payment');
  }
});

// Demo gateway: opening the link pays the invoice.
app.get('/payments/mock/pay', (req, res) => {
  if (config.payment.provider !== 'mock') return res.sendStatus(404);
  payment.markMockPaid(String(req.query.ref || ''));
  return res.redirect(`/payments/callback?ref=${encodeURIComponent(String(req.query.ref || ''))}`);
});

const requireAdmin = (req, res, next) => {
  if (!config.adminToken) return res.status(404).json({ error: 'ADMIN_TOKEN not configured' });
  if (req.get('authorization') !== `Bearer ${config.adminToken}`) return res.sendStatus(401);
  return next();
};

/** The website's support inbox, by the key both share (SUPPORT_INBOX_KEY here, WHATSAPP_BOT_KEY there). */
const requireSupportKey = (req, res, next) => {
  if (!support.isEnabled()) return res.status(404).json({ error: 'SUPPORT_INBOX_KEY not configured' });
  const given = Buffer.from(String(req.get('x-support-key') || ''));
  const expected = Buffer.from(config.support.key);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return res.sendStatus(401);
  return next();
};
const customerNumber = (value) => {
  const digits = String(value ?? '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
};

// A staff answer from the dashboard's inbox: sent to the customer from this number; the bot then keeps quiet for
// that customer for a while. 502 with WhatsApp's code when WhatsApp refuses it (131047: outside 24 hours).
app.post('/support/reply', requireSupportKey, async (req, res) => {
  const phone = customerNumber(req.body?.phone);
  const text = String(req.body?.text ?? '').trim();
  const author = String(req.body?.author ?? '').trim().slice(0, 80) || 'Staff';
  if (!phone || !text) return res.status(400).json({ error: 'phone and text are required' });
  try {
    return res.json(await staffReply({ phone, text: text.slice(0, 4096), author }));
  } catch (error) {
    console.error('[support] a staff answer could not be sent', error.message);
    return res.status(502).json({ error: error.message, code: error.code ?? null });
  }
});

// "Hand back to the bot": the bot answers this customer again.
app.post('/support/release', requireSupportKey, async (req, res) => {
  const phone = customerNumber(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'phone is required' });
  return res.json(await releaseToBot(phone));
});

// Customer comments on order, food and service, newest first.
app.get('/feedback', requireAdmin, (_req, res) => res.json(orders.listFeedback()));

// Complaints customers logged from the WhatsApp menu or by describing a problem, newest first.
app.get('/complaints', requireAdmin, (_req, res) => res.json(orders.listComplaints()));

// Orders whose outcome is unknown (the website did not answer clearly), and settling one by hand after looking in
// the dashboard: { "placed": true, "orderId": "<id from the dashboard>" } or { "placed": false }.
const attemptView = (a) => ({ key: a.key, state: a.state, phone: a.phone, customer: a.payload?.customerName, total: a.terms?.total, reason: a.reason, tries: a.tries, createdAt: new Date(a.createdAt).toISOString(), orderNumber: a.orderNumber });
app.get('/checkouts', requireAdmin, (req, res) => res.json((req.query.all === 'true' ? checkouts.list() : checkouts.uncertain()).map(attemptView)));
app.post('/checkouts/:key/resolve', requireAdmin, async (req, res) => {
  const placed = req.body?.placed === true;
  if (req.body?.placed !== true && req.body?.placed !== false) return res.status(400).json({ error: 'placed must be true or false' });
  if (placed && !req.body?.orderId) return res.status(400).json({ error: 'orderId is required when placed is true' });
  try {
    const attempt = await resolveCheckout(req.params.key, { placed, orderId: String(req.body?.orderId || '') });
    return attempt ? res.json(attemptView(attempt)) : res.status(404).json({ error: 'no uncertain order with this key' });
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ error: 'the returned order could not be matched to this checkout' });
    return res.status(error.status === 404 ? 404 : 502).json({ error: error.status === 404 ? 'the website has no order with this id' : 'the website could not be reached' });
  }
});

// Notices (order updates to customers, alerts to the team) that are still to be sent or were given up on.
const noticeView = (n) => ({ id: n.id, kind: n.kind, audience: n.audience, to: `…${String(n.to).slice(-4)}`, state: n.state, tries: n.tries, error: n.error, createdAt: new Date(n.createdAt).toISOString() });
app.get('/notices', requireAdmin, (req, res) => res.json((req.query.all === 'true' ? notices.list() : [...notices.queued(), ...notices.failed()]).map(noticeView)));

// The web menu page a customer opens from the chat. Both routes exist only while the feature is on and there is a
// secret to seal its links with (menuPage.js): otherwise they answer 404, like any address this service does not have.
const expiredPage = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><body style="font-family:system-ui,sans-serif;text-align:center;padding:3rem 1.5rem"><h2>This link has expired · انتهت صلاحية الرابط</h2><p>Type "menu" in WhatsApp to get a new one.<br>اكتب "منيو" في الواتساب عشان يوصلك رابط جديد.</p></body>';

app.get('/m/:token', async (req, res) => {
  if (!isMenuPageEnabled()) return res.sendStatus(404);
  const phone = readMenuToken(req.params.token)?.phone;
  if (!phone) return res.status(403).type('html').send(expiredPage);
  try {
    const [categories, settings] = await Promise.all([mdawra.getMenu(), mdawra.getSettings()]);
    const session = sessions.get(phone);
    res.set('Cache-Control', 'no-store');
    return res.type('html').send(
      renderMenuPage({ categories, cart: session.cart, lang: session.lang, token: req.params.token, minimumOrder: settings.minimumOrder, restaurantName: settings.restaurantNameEn || settings.restaurantName || 'Modawrah' }),
    );
  } catch (error) {
    console.error('[menu-page] could not render', error.message);
    return res.status(502).type('html').send('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;text-align:center;padding:3rem">Menu unavailable — please try again in a moment.</body>');
  }
});

// "Send order" on the menu page: the cart goes to the customer's chat and the bot carries on there. One press is
// one cart in the chat: the page sends an id with it, and a second request with the same id (a double tap, a
// retry after a lost answer) is answered as done without touching the chat again.
app.post('/m/:token/order', async (req, res) => {
  if (!isMenuPageEnabled()) return res.sendStatus(404);
  const link = readMenuToken(req.params.token);
  if (!link) return res.status(403).json({ error: 'expired' });
  let event = null;
  try {
    const { lines, incomplete } = cartFromPage(req.body?.items, await mdawra.getMenu());
    if (!lines.length && !incomplete.length) return res.status(400).json({ error: 'empty' });
    event = inbox.accept({ id: `page:${link.id}:${submissionId(req.body)}`, phone: link.phone, input: { text: '', pageCart: lines, pageIncomplete: incomplete } });
    if (event) await handleInbound({ ...event.input, phone: link.phone, eventId: event.id });
    return res.json({ ok: true, whatsapp: await wa.chatLink(), ...(event ? {} : { duplicate: true }) });
  } catch (error) {
    // It did not reach the chat: the same press may be sent again.
    if (event) inbox.forget(event.id);
    console.error('[menu-page] order failed', error.message);
    return res.status(502).json({ error: 'failed' });
  }
});

// The menu as a product data feed for the WhatsApp catalogue (Commerce Manager → Data sources → Scheduled feed).
// Public on purpose: it holds only what the website menu already shows.
app.get('/catalog/feed.csv', async (_req, res) => {
  try {
    res.type('text/csv; charset=utf-8').send(catalogFeedCsv(await mdawra.getMenu()));
  } catch (error) {
    console.error('[catalog] feed failed', error.message);
    res.status(502).send('Menu unavailable');
  }
});

// A body that is not JSON, or anything a route did not catch: a short answer and one log line, never a stack trace.
app.use((error, _req, res, _next) => {
  const status = error?.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) console.error('[app] request failed', error?.message);
  if (res.headersSent) return;
  res.status(status).json({ error: status === 500 ? 'failed' : 'bad request' });
});
