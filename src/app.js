import express from 'express';
import { config, isWhatsappConfigured } from './config.js';
import { checkKey } from './openai.js';
import * as wa from './whatsapp.js';
import * as orders from './orders.js';
import * as payment from './payment.js';
import { handleInbound, resolveCheckout } from './flow.js';
import * as checkouts from './checkouts.js';
import * as mdawra from './mdawra.js';
import * as sessions from './sessions.js';
import { catalogFeedCsv } from './catalog.js';
import { verifyMenuToken, renderMenuPage, cartFromPage } from './menuPage.js';

export const app = express();
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

// For a keep-awake monitor and the host's health check: answers at once and calls nothing outside, so
// pinging it every few minutes costs no OpenAI or Meta request. /health is the full check.
app.get('/ping', (_req, res) => res.type('text').send('ok'));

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
    // false: no team number is set, so complaints and "talk to our team" requests alert nobody on WhatsApp.
    team: orders.teamIsAlerted(),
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

// Meta retries a webhook it did not get a 200 for, and a customer sends the
// same voice note twice occasionally; remembering recent ids avoids double
// orders. Bounded so it cannot grow forever.
const seen = new Map();
const isDuplicate = (id) => {
  if (!id) return false;
  if (seen.has(id)) return true;
  seen.set(id, Date.now());
  if (seen.size > 5000) for (const key of [...seen.keys()].slice(0, 1000)) seen.delete(key);
  return false;
};

app.post('/webhook', (req, res) => {
  if (!wa.verifySignature(req.rawBody, req.get('x-hub-signature-256'))) {
    console.error('[webhook] rejected: invalid signature (check WHATSAPP_APP_SECRET)');
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  const fields = (req.body?.entry || []).flatMap((e) => (e.changes || []).map((c) => c.field));
  console.log('[webhook] received', fields.join(',') || '(no changes)');
  for (const entry of req.body?.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      if (config.whatsapp.phoneNumberId && value.metadata?.phone_number_id && value.metadata.phone_number_id !== config.whatsapp.phoneNumberId) continue;
      // A reply Meta could not deliver (number not on the test list, 24-hour window closed, payment problem) is
      // only reported here, after the send itself succeeded: without this line "I got no reply" leaves no trace.
      for (const status of value.statuses || []) {
        if (status.status !== 'failed') continue;
        const why = (status.errors || []).map((e) => `${e.code} ${e.title || ''}${e.error_data?.details ? ` (${e.error_data.details})` : ''}`.trim()).join('; ');
        console.error(`[webhook] message to …${String(status.recipient_id || '').slice(-4)} was not delivered: ${why || 'no reason given'}`);
      }
      wa.noteOwnNumber(value.metadata?.display_phone_number);
      const contacts = value.contacts || [];
      for (const message of value.messages || []) {
        if (isDuplicate(message.id)) continue;
        const waName = contacts.find((c) => c.wa_id === message.from)?.profile?.name;
        const input = wa.extractInput(message);
        if (input.ignore) continue;
        wa.markAsRead(message.id);
        handleInbound({ phone: message.from, waName, ...input, mimeType: message.audio?.mime_type }).catch((error) =>
          console.error('[webhook] failed handling message', message.id, error),
        );
      }
    }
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
    return res.status(error.status === 404 ? 404 : 502).json({ error: error.status === 404 ? 'the website has no order with this id' : 'the website could not be reached' });
  }
});

// The web menu page a customer opens from the chat. The link is signed for their number and expires.
const expiredPage = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><body style="font-family:system-ui,sans-serif;text-align:center;padding:3rem 1.5rem"><h2>This link has expired · انتهت صلاحية الرابط</h2><p>Type "menu" in WhatsApp to get a new one.<br>اكتب "منيو" في الواتساب عشان يوصلك رابط جديد.</p></body>';

app.get('/m/:token', async (req, res) => {
  const phone = verifyMenuToken(req.params.token);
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

// "Send order" on the menu page: the cart goes to the customer's chat and the bot carries on there.
app.post('/m/:token/order', async (req, res) => {
  const phone = verifyMenuToken(req.params.token);
  if (!phone) return res.status(403).json({ error: 'expired' });
  try {
    const { lines, incomplete } = cartFromPage(req.body?.items, await mdawra.getMenu());
    if (!lines.length && !incomplete.length) return res.status(400).json({ error: 'empty' });
    await handleInbound({ phone, text: '', pageCart: lines, pageIncomplete: incomplete });
    return res.json({ ok: true, whatsapp: await wa.chatLink() });
  } catch (error) {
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
