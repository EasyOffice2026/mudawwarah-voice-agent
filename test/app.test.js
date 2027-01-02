import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
process.env.WHATSAPP_APP_SECRET = 'app-secret';
const { mockFetch, sentTexts, sentMessages, menu, settings } = await import('./helpers.js');
const { app } = await import('../src/app.js');
const orders = await import('../src/orders.js');
const wa = await import('../src/whatsapp.js');
const openai = await import('../src/openai.js');

let server;
let base;
let calls;
let realFetch;

before(async () => {
  realFetch = globalThis.fetch;
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

beforeEach(() => {
  orders.clearAll();
  openai.resetKeyCheck();
  const mocked = mockFetch({
    'GET /models': () => ({ json: { data: [] } }),
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: settings }),
    'POST /12345/messages': () => ({ json: {} }),
    'POST /chat/completions': () => ({ json: { choices: [{ message: { content: JSON.stringify({ lang: 'en', reply: 'Hello!', add: [], remove: [], customer: {}, orderType: null, paymentMethod: null, action: 'none' }) } }] } }),
  });
  calls = mocked;
  const mockedFetch = globalThis.fetch;
  // Requests to the app itself go to the real network; everything else is mocked.
  globalThis.fetch = (url, init) => (String(url).startsWith(base) ? realFetch(url, init) : mockedFetch(url, init));
});

const sign = (body) => `sha256=${crypto.createHmac('sha256', 'app-secret').update(body).digest('hex')}`;
const webhookBody = (message) =>
  JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '12345', display_phone_number: '965 2200 8080' }, contacts: [{ wa_id: '96555', profile: { name: 'Ali' } }], messages: [message] } }] }] });

test('health reports what is configured', async () => {
  const res = await fetch(`${base}/health`);
  assert.deepEqual(await res.json(), { ok: true, whatsapp: true, openai: true, payment: 'mock', team: true, complaints: false, tenant: 'mdawra' });
});

test("health says openai: false, with OpenAI's reason, when the key is set but refused", async () => {
  const mockedFetch = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    String(url).endsWith('/models')
      ? Promise.resolve(new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 }))
      : mockedFetch(url, init);
  const body = await (await fetch(`${base}/health`)).json();
  assert.equal(body.ok, true, 'the server itself is up');
  assert.equal(body.openai, false);
  assert.equal(body.openaiError, 'Incorrect API key provided');
});

test('the catalogue feed lists every menu item with photo and KWD price, CSV-escaped', async () => {
  const res = await fetch(`${base}/catalog/feed.csv`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const lines = (await res.text()).replace(/^﻿/, '').trim().split('\n');
  assert.equal(lines[0], 'id,title,description,availability,condition,price,link,image_link,brand,item_group_id');
  assert.equal(lines[1], 'item-shawarma,Chicken Shawarma,شاورما دجاج,in stock,new,1.500 KWD,https://www.madawarah.com/r/mdawra,https://cdn.test/shawarma.png,Mudawwarah,item-shawarma');
  assert.equal(lines.length, 2, 'items without a photo are left out');
});

test('webhook verification handshake', async () => {
  const ok = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42`);
  assert.equal(await ok.text(), '42');
  const bad = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42`);
  assert.equal(bad.status, 403);
});

test('the handshake echoes the challenge as plain text, and passes nothing while no verify token is set', async () => {
  const { config } = await import('../src/config.js');
  const echoed = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=${encodeURIComponent('<script>alert(1)</script>')}`);
  assert.match(echoed.headers.get('content-type'), /^text\/plain/);
  const token = config.whatsapp.verifyToken;
  config.whatsapp.verifyToken = '';
  try {
    const empty = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=&hub.challenge=42`);
    assert.equal(empty.status, 403);
  } finally {
    config.whatsapp.verifyToken = token;
  }
});

test('a body that is not JSON gets a short 400, never a stack trace', async () => {
  const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad request' });
});

test('webhook rejects bad signatures, accepts good ones and ignores duplicates', async () => {
  const body = webhookBody({ id: 'wamid.dup', from: '96555', type: 'text', text: { body: 'hi' } });
  const unsigned = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=bad' }, body });
  assert.equal(unsigned.status, 401);
  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) }, body });
    assert.equal(res.status, 200);
  }
  await new Promise((r) => setTimeout(r, 50));
  // A first "hi" is greeted with the welcome and the main menu list — once, despite the duplicate delivery.
  const replies = sentMessages(calls).filter((m) => m.to === '96555');
  assert.deepEqual(replies.map((m) => m.type), ['interactive']);
  assert.match(replies[0].text, /Welcome to Modawrah/);
  assert.equal(replies[0].body.interactive.type, 'list');
  assert.ok(wa.verifySignature(Buffer.from(body), sign(body)));
});

test('mock payment link marks the order paid through the callback', async () => {
  orders.track({ order: { id: 'order-7', orderNumber: 'MD-7', status: 'PENDING', total: '5', orderType: 'PICKUP' }, phone: '96555', lang: 'en', paymentMethod: 'ONLINE', paymentReference: 'order-7' });
  const res = await fetch(`${base}/payments/mock/pay?ref=order-7`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Payment successful/);
  assert.equal(orders.get('order-7').paid, true);
  const texts = sentTexts(calls);
  assert.match(texts.find((m) => m.to === '96555').text, /Payment received for order MD-7/);
  assert.match(texts.find((m) => m.to === '96599990000').text, /MD-7 PAID online/);
});

test('feedback endpoint requires the admin token', async () => {
  assert.equal((await fetch(`${base}/feedback`)).status, 401);
  const res = await fetch(`${base}/feedback`, { headers: { authorization: 'Bearer admin-secret' } });
  assert.deepEqual(await res.json(), []);
});

test('/ping answers ok and calls nothing outside', async () => {
  const before = calls.length;
  const response = await fetch(`${base}/ping`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok');
  assert.equal(calls.length, before);
});

test('a 👍 reaction to one of our messages gets no reply and reaches neither the model nor the limit counter', async () => {
  const body = webhookBody({ id: 'wamid.react', from: '96555', type: 'reaction', reaction: { message_id: 'wamid.1', emoji: '👍' } });
  const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) }, body });
  assert.equal(res.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.filter((c) => c.url.includes('/12345/messages') || c.url.includes('/chat/completions')).length, 0);
});

test('a reply Meta could not deliver is written to the log with its reason, without the full number', async () => {
  const body = JSON.stringify({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '12345' }, statuses: [
    { id: 'wamid.a', status: 'delivered', recipient_id: '96555001234' },
    { id: 'wamid.b', status: 'failed', recipient_id: '96555001234', errors: [{ code: 131030, title: 'Recipient phone number not in allowed list' }] },
  ] } }] }] });
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) }, body });
    assert.equal(res.status, 200);
  } finally {
    console.error = realError;
  }
  assert.deepEqual(logged, ['[webhook] message to …1234 was not delivered: 131030 Recipient phone number not in allowed list']);
});

test('the number the bot answers on is learned from the webhook', async () => {
  const body = webhookBody({ id: 'wamid.own-number', from: '96555', type: 'sticker', sticker: {} });
  const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) }, body });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(wa.isOwnNumber('+965 22008080'), true);
  assert.equal(wa.isOwnNumber('22008080'), true, 'without the country code');
  assert.equal(wa.isOwnNumber('+965 22001111'), false);
  assert.equal(wa.isOwnNumber(''), false);
});

// ---- Webhook: signed by Meta or refused, written down before it is acknowledged ----

const post = (body, signature = sign(body)) => fetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { 'x-hub-signature-256': signature } : {}) }, body });
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const silenced = async (run) => {
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await run();
  } finally {
    console.error = realError;
  }
  return logged;
};
const outbound = () => calls.filter((c) => c.url.includes('/12345/messages') || c.url.includes('/chat/completions'));

test('without a signing secret the webhook refuses every request, signed or not, and handles nothing', async () => {
  const { config } = await import('../src/config.js');
  const body = webhookBody({ id: 'wamid.no-secret', from: '96566', type: 'text', text: { body: 'hi' } });
  const emptyKey = `sha256=${crypto.createHmac('sha256', '').update(body).digest('hex')}`;
  config.whatsapp.appSecret = '';
  let logged;
  try {
    logged = await silenced(async () => {
      for (const signature of [null, 'sha256=bad', sign(body), emptyKey]) {
        const res = await post(body, signature);
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { error: 'webhook signing secret is not configured' });
      }
    });
    assert.equal(wa.verifySignature(Buffer.from(body), emptyKey), false);
  } finally {
    config.whatsapp.appSecret = 'app-secret';
  }
  await settle();
  assert.equal(outbound().length, 0, 'nothing was handled');
  assert.match(logged[0], /WHATSAPP_APP_SECRET is not set/);

  // With the secret set: an unsigned request is refused, and the message Meta sends again is taken in as new
  // (nothing was remembered of the copies that were turned away).
  assert.equal((await silenced(async () => assert.equal((await post(body, null)).status, 401))).length, 1);
  assert.equal((await post(body)).status, 200);
  await settle();
  assert.equal(sentMessages(calls).filter((m) => m.to === '96566').length, 1);
});

test('a message is in the inbound log before the webhook answers; when it cannot be written, Meta is asked to send it again', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { config } = await import('../src/config.js');
  const inbox = await import('../src/inbox.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mudawwarah-inbox-'));
  const body = webhookBody({ id: 'wamid.kept', from: '96567', type: 'text', text: { body: 'hi' } });
  try {
    // A data folder that cannot be written (its path runs through a file).
    fs.writeFileSync(path.join(dir, 'a-file'), '');
    config.dataDir = path.join(dir, 'a-file', 'data');
    await silenced(async () => assert.equal((await post(body)).status, 503));
    await settle();
    assert.equal(outbound().length, 0, 'a message that could not be written down is not acted on');

    // Meta sends it again; this time it is written, acknowledged and handled.
    config.dataDir = dir;
    assert.equal((await post(body)).status, 200);
    assert.match(fs.readFileSync(path.join(dir, 'inbox.log'), 'utf8'), /"t":"in","id":"wamid\.kept","phone":"96567"/);
    await settle();
    assert.equal(sentMessages(calls).filter((m) => m.to === '96567').length, 1);
    assert.deepEqual(inbox.waiting(), [], 'handled to the end');

    // And a third copy is recognised from the log.
    assert.equal((await post(body)).status, 200);
    await settle();
    assert.equal(sentMessages(calls).filter((m) => m.to === '96567').length, 1);
  } finally {
    config.dataDir = null;
    await settle(250);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two messages in one webhook are handled in the order the customer sent them', async () => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '12345' }, contacts: [{ wa_id: '96568', profile: { name: 'Noor' } }], messages: [
    { id: 'wamid.second', from: '96568', timestamp: '1790000002', type: 'text', text: { body: 'second thing' } },
    { id: 'wamid.first', from: '96568', timestamp: '1790000001', type: 'text', text: { body: 'first thing' } },
  ] } }] }] });
  assert.equal((await post(body)).status, 200);
  await settle(120);
  const asked = calls.filter((c) => c.url.includes('/chat/completions')).map((c) => JSON.parse(c.init.body).messages.at(-1).content);
  assert.deepEqual(asked, ['first thing', 'second thing']);
});

test('a delivery report in the webhook is matched to the notice it is about, and the team can see what was not delivered', async () => {
  const notices = await import('../src/notices.js');
  const mocked = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = (url, init) => {
    if (!String(url).includes('/12345/messages')) return mocked(url, init);
    sent += 1;
    return Promise.resolve(new Response(JSON.stringify({ messages: [{ id: `wamid.notice-${sent}` }] }), { status: 200 }));
  };
  const one = await notices.send({ to: '96555001234', kind: 'status-preparing', message: { type: 'text', text: 'Order MD-1 is being prepared.' } });
  const two = await notices.send({ to: '96555001234', kind: 'status-delivered', message: { type: 'text', text: 'Order MD-1 has been delivered.' } });
  const report = (statuses) => JSON.stringify({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '12345' }, statuses } }] }] });
  assert.equal((await post(report([{ id: 'wamid.notice-1', status: 'delivered', recipient_id: '96555001234' }]))).status, 200);
  assert.equal(one.state, 'DELIVERED');
  const logged = await silenced(async () => {
    await post(report([{ id: 'wamid.notice-2', status: 'failed', recipient_id: '96555001234', errors: [{ code: 131047, title: 'Re-engagement message' }] }]));
  });
  assert.equal(two.state, 'FAILED');
  assert.ok(logged.includes('[webhook] it was the status-delivered notice; it will not be sent again'));

  assert.equal((await fetch(`${base}/notices`)).status, 401);
  const listed = await (await fetch(`${base}/notices`, { headers: { authorization: 'Bearer admin-secret' } })).json();
  assert.deepEqual(listed.map((n) => [n.kind, n.to, n.state, n.error]), [['status-delivered', '…1234', 'FAILED', '131047 Re-engagement message']]);
});

// ---- Liveness and readiness are two questions ----

test('/ready reports the webhook, storage and the workers each on their own; /ping stays a plain "the process is up"', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { config } = await import('../src/config.js');
  const flow = await import('../src/flow.js');
  const ready = async () => {
    const res = await fetch(`${base}/ready`);
    return { status: res.status, ...(await res.json()) };
  };
  const before = calls.length;

  // As the tests run: the timers are switched off, so the workers are not ready, and that alone makes it 503.
  let state = await ready();
  assert.equal(state.status, 503);
  assert.equal(state.ready, false);
  assert.deepEqual(state.webhook, { ready: true, signingSecret: true, verifyToken: true, sendCredentials: true });
  // Without DATA_DIR everything in flight is lost on a restart: said plainly, and not ready.
  assert.deepEqual({ ...state.storage, error: undefined }, { ready: false, durable: false, volatile: true, writable: null, error: undefined });
  assert.match(state.storage.error, /^DATA_DIR is not set: conversations, checkouts, payments being waited on and queued messages are lost/);
  assert.equal(state.workers.ready, false);
  assert.equal(state.workers.orderStatus.reason, 'switched off (ORDER_POLL_SECONDS is 0)');
  assert.deepEqual(state.workers.waiting, { trackedOrders: 0, liveOrders: 0, awaitingReceipt: 0, ordersToCheck: 0, inboundMessages: 0, notices: 0, noticesGivenUp: 0, inboxCopies: 0 });
  assert.equal((await fetch(`${base}/ping`)).status, 200, 'not ready is not "down": the host must not restart it for this');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mudawwarah-ready-'));
  config.kitchen.pollSeconds = 3600;
  try {
    // Switched on but not started yet.
    assert.equal((await ready()).workers.orderStatus.reason, 'not started');
    orders.startPolling();
    flow.startReconciling();
    state = await ready();
    assert.deepEqual([state.status, state.ready, state.storage.ready, state.workers.ready], [503, false, false, true], 'the workers run, but nothing would survive a restart');
    // A trial run says so on purpose (ALLOW_VOLATILE_STORAGE=true): then it is ready, and still marked volatile.
    config.allowVolatileStorage = true;
    state = await ready();
    assert.deepEqual([state.status, state.ready, state.storage.volatile, state.workers.ready, state.workers.orderStatus.reason, state.workers.uncertainOrders.reason], [200, true, true, true, null, null]);

    // Each part fails on its own.
    config.whatsapp.appSecret = '';
    state = await ready();
    assert.deepEqual([state.status, state.webhook.ready, state.webhook.signingSecret, state.storage.ready, state.workers.ready], [503, false, false, true, true]);
    config.whatsapp.appSecret = 'app-secret';

    config.dataDir = dir;
    state = await ready();
    assert.deepEqual([state.status, state.storage.ready, state.storage.durable, state.storage.volatile, state.storage.writable, state.storage.error], [200, true, true, false, true, null]);
    fs.writeFileSync(path.join(dir, 'a-file'), '');
    config.dataDir = path.join(dir, 'a-file', 'data');
    state = await ready();
    assert.deepEqual([state.status, state.storage.ready, state.storage.durable, state.storage.writable, state.webhook.ready, state.workers.ready], [503, false, true, false, true, true]);
    assert.ok(state.storage.error);
    config.dataDir = null;

    // Something waiting shows up, without making the service "not ready".
    orders.track({ order: { id: 'order-r', orderNumber: 'MD-R', status: 'PENDING', total: '1', orderType: 'PICKUP' }, phone: '96555', lang: 'en', paymentMethod: 'CASH' });
    state = await ready();
    assert.deepEqual([state.status, state.workers.waiting.trackedOrders, state.workers.waiting.liveOrders, state.workers.waiting.awaitingReceipt], [200, 1, 1, 0]);
    // Delivered and asked "did you receive it?": still kept, but no longer live, so it does not hold up a deploy.
    orders.update({ ...orders.get('order-r'), status: 'DELIVERED', receiptAsked: true });
    state = await ready();
    assert.deepEqual([state.workers.waiting.trackedOrders, state.workers.waiting.liveOrders, state.workers.waiting.awaitingReceipt], [1, 0, 1]);
  } finally {
    orders.stopPolling();
    flow.stopReconciling();
    config.kitchen.pollSeconds = 0;
    config.whatsapp.appSecret = 'app-secret';
    config.dataDir = null;
    config.allowVolatileStorage = false;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(calls.length, before, 'asking costs no call to Meta, OpenAI or the website');
});
