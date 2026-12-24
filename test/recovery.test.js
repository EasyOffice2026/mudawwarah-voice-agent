import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { menu, settings, mockFetch, confirmId, checkouts } from './helpers.js';
import { config } from '../src/config.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as notices from '../src/notices.js';
import * as inbox from '../src/inbox.js';
import * as mdawra from '../src/mdawra.js';
import * as support from '../src/support.js';
import { handleInbound, recover } from '../src/flow.js';

/**
 * What survives a restart when the service has a DATA_DIR. A restart is stood in for by dropping everything held
 * in memory and reading it back from the files, the way the modules do when the process starts.
 */

const PHONE = '96550001111';
const KITCHEN = '96599990000';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mudawwarah-restart-'));
const snapshot = `${dir}-snapshot`;
after(() => {
  config.dataDir = null;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(snapshot, { recursive: true, force: true });
});

const restart = () => {
  sessions.load();
  checkouts.load();
  orders.load();
  notices.load();
  inbox.load();
};
const empty = (folder) => {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
};
const copyFiles = (from, to) => {
  empty(to);
  for (const name of fs.readdirSync(from)) fs.copyFileSync(path.join(from, name), path.join(to, name));
};

const turn = (reply, extra = {}) => ({ lang: 'en', reply, add: [], remove: [], photos: [], pickupBranch: null, locationBranch: null, customer: { name: null, area: null, block: null, street: null, building: null, notes: null }, orderType: null, paymentMethod: null, action: 'none', complaint: null, ...extra });
const deliverySession = () => ({ greeted: true, lang: 'en', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }], customer: { name: 'Sara', area: 'Salmiya', block: '3', street: '10', building: '5', notes: null }, orderType: 'DELIVERY', paymentMethod: 'CASH' });

let modelTurns;
let prompts;
let orderPosts;
let orderStatus;
let refuse;
let accepted;
// Called when an order reaches the website, before it answers.
let onOrderPost;

const textsTo = (to) => accepted.filter((m) => m.to === to).map((m) => m.text);
const quietly = async (run) => {
  const realError = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = realError;
  }
};

test('checkout never sends an order if its attempt cannot be written to disk', async () => {
  Object.assign(sessions.get(PHONE), deliverySession());
  modelTurns.push(turn('Review it.', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'complete my order' });
  const button = confirmId(PHONE);
  const blocked = path.join(dir, 'checkouts.json.tmp');
  fs.mkdirSync(blocked);
  await quietly(() => handleInbound({ phone: PHONE, replyId: button, text: 'Confirm order' }));
  assert.equal(orderPosts.length, 0);
  assert.equal(checkouts.openFor(PHONE), null);
  assert.match(textsTo(PHONE).at(-1), /I have not placed your order/);

  fs.rmdirSync(blocked);
  await handleInbound({ phone: PHONE, replyId: button, text: 'Confirm order' });
  assert.equal(orderPosts.length, 1);
});

beforeEach(() => {
  config.dataDir = dir;
  empty(dir);
  restart();
  mdawra.clearCache();
  modelTurns = [];
  prompts = [];
  orderPosts = [];
  orderStatus = 'PENDING';
  refuse = new Set();
  accepted = [];
  onOrderPost = null;
  mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: { ...settings, contactPhone: '+965 2200 1111' } }),
    'GET /pickup-locations': () => ({ json: [] }),
    'GET /zones': () => ({ json: [] }),
    'POST /orders': (_url, init) => {
      orderPosts.push(JSON.parse(init.body));
      onOrderPost?.();
      return { json: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4.000', orderType: 'DELIVERY', paymentMethod: 'CASH', items: [{ nameEn: 'Chicken Shawarma', quantity: 2 }] } };
    },
    'GET /orders/track/order-1': () => ({ json: { id: 'order-1', orderNumber: 'MD-1001', status: orderStatus, orderType: 'DELIVERY' } }),
    'POST /chat/completions': (_url, init) => {
      prompts.push(JSON.parse(init.body).messages.at(-1).content);
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
    'POST /12345/messages': (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.status === 'read') return { json: {} };
      if (refuse.has(body.to)) return { status: 500, json: { error: { message: 'WhatsApp is busy' } } };
      const id = `wamid.out-${accepted.length + 1}`;
      accepted.push({ to: body.to, type: body.type, text: body.text?.body ?? body.interactive?.body?.text ?? '', id });
      return { json: { messages: [{ id }] } };
    },
  });
});

test('a message taken in before the service stopped is answered after the restart, once, and stays known as received', async () => {
  assert.ok(inbox.accept({ id: 'wamid.A', phone: PHONE, input: { waName: 'Sara', text: 'hi' } }));
  assert.match(fs.readFileSync(path.join(dir, 'inbox.log'), 'utf8'), /"t":"in","id":"wamid\.A"/, 'on disk before anything else happens');

  restart();
  assert.equal(inbox.accept({ id: 'wamid.A', phone: PHONE, input: { text: 'hi' } }), null, 'Meta sending it again after the restart changes nothing');
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 1, askedAgain: 0 });
  assert.equal(accepted.length, 1);
  assert.match(accepted[0].text, /Welcome to Modawrah/);
  assert.deepEqual(inbox.waiting(), []);

  // Another restart finds nothing left to do, and still knows the message.
  restart();
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 0, askedAgain: 0 });
  assert.equal(inbox.accept({ id: 'wamid.A', phone: PHONE, input: { text: 'hi' } }), null);
  assert.equal(accepted.length, 1);
});

test('messages that were waiting are handled in the order they arrived', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  sessions.save(sessions.get(PHONE));
  sessions.flushNow();
  inbox.accept({ id: 'wamid.1', phone: PHONE, input: { text: 'first thing' }, at: Date.now() - 2000 });
  inbox.accept({ id: 'wamid.2', phone: PHONE, input: { text: 'second thing' }, at: Date.now() - 1000 });
  restart();
  modelTurns.push(turn('Answer one.'), turn('Answer two.'));
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 2, askedAgain: 0 });
  assert.deepEqual(prompts, ['first thing', 'second thing']);
  assert.deepEqual(textsTo(PHONE), ['Answer one.', 'Answer two.']);
});

test('a message that was being handled: done if it was saved to the end, handled again if nothing of it was saved, asked for again if it was saved halfway', async () => {
  // Saved to the end (only the log's last line is missing): nothing to do.
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', handled: 'wamid.done' });
  sessions.save(sessions.get(PHONE));
  sessions.flushNow();
  inbox.accept({ id: 'wamid.done', phone: PHONE, input: { text: 'add a cola' } });
  inbox.start('wamid.done');
  restart();
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 0, askedAgain: 0 });
  assert.equal(accepted.length, 0);

  // Nothing of it reached the saved conversation: it is handled as if it had just arrived.
  inbox.accept({ id: 'wamid.fresh', phone: PHONE, input: { text: 'add a cola' } });
  inbox.start('wamid.fresh');
  restart();
  modelTurns.push(turn('Added a Cola.', { add: [{ item: 2, quantity: 1, options: [] }] }));
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 1, askedAgain: 0 });
  assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-cola', quantity: 1, optionIds: [] }]);

  // Saved halfway (the cola is in the cart, the turn never finished): handling it again would add a second one,
  // so the customer is asked to send it again, and the message waiting behind it goes the same way.
  inbox.accept({ id: 'wamid.half', phone: PHONE, input: { text: 'one more cola' } });
  inbox.accept({ id: 'wamid.behind', phone: PHONE, input: { text: 'and that is all' } });
  inbox.start('wamid.half');
  sessions.get(PHONE).inFlight = 'wamid.half';
  sessions.save(sessions.get(PHONE));
  sessions.flushNow();
  restart();
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 0, askedAgain: 1 });
  assert.equal(textsTo(PHONE).at(-1), 'Sorry, I was restarted while reading your last message and may have missed it. Please send it again.');
  assert.equal(sessions.get(PHONE).cart.length, 1);
  assert.equal(prompts.length, 1, 'the model was not asked again');
  assert.deepEqual(inbox.waiting(), []);
});

test('a message too old to answer after a long stop is asked for again, not answered late', async () => {
  inbox.accept({ id: 'wamid.old', phone: PHONE, input: { text: 'is my order on its way?' }, at: Date.now() - 20 * 60 * 1000 });
  restart();
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 0, askedAgain: 1 });
  assert.match(textsTo(PHONE).at(-1), /Please send it again\.$/);
  assert.equal(prompts.length, 0);
});

test('the service stops while an order is on its way to the website: after the restart it is held as unknown, both sides are told, and it is not sent again', async () => {
  Object.assign(sessions.get(PHONE), deliverySession());
  modelTurns.push(turn('ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'that is all' });
  const button = confirmId();
  const event = inbox.accept({ id: 'wamid.yes', phone: PHONE, input: { replyId: button, text: 'Confirm order' } });
  // The files as they are at the moment the request is out: this is what a restart would find.
  onOrderPost = () => copyFiles(dir, snapshot);
  await handleInbound({ ...event.input, phone: PHONE, eventId: event.id });
  assert.equal(orderPosts.length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(snapshot, 'checkouts.json'), 'utf8'));
  assert.deepEqual(Object.values(saved).map((a) => [a.state, a.key === orderPosts[0].clientReference]), [['SUBMITTING', true]], 'the attempt and its key were on disk before the request');

  copyFiles(snapshot, dir);
  restart();
  accepted = [];
  const [attempt] = checkouts.uncertain();
  assert.equal(attempt.key, orderPosts[0].clientReference);
  assert.match(attempt.reason, /restarted while the order was being sent/);
  assert.deepEqual(await quietly(() => recover()), { ordersToCheck: 1, replayed: 0, askedAgain: 0 });
  assert.equal(textsTo(PHONE).length, 1, 'one message, about the order');
  assert.match(textsTo(PHONE)[0], /cannot tell yet whether your order went through/);
  assert.match(textsTo(KITCHEN)[0], /^CHECK NEEDED: the website did not answer when Sara \(96550001111\) placed a WhatsApp order of 4\.000\u00A0KWD/);

  // The same tap arriving again, and a new attempt to order: nothing more is sent to the website.
  assert.equal(inbox.accept({ id: 'wamid.yes', phone: PHONE, input: { replyId: button, text: 'Confirm order' } }), null);
  await handleInbound({ phone: PHONE, replyId: button, text: 'Confirm order' });
  assert.match(textsTo(PHONE).at(-1), /^I am still checking whether your earlier order went through/);
  assert.equal(orderPosts.length, 1);

  // Told once: one more restart does not repeat it.
  restart();
  accepted = [];
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 0, askedAgain: 0 });
  assert.equal(accepted.length, 0);
  assert.equal(checkouts.uncertain().length, 1, 'still held until it is settled');
});

test('tracked orders and messages still to be sent come back after a restart', async () => {
  orders.track({ order: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'CASH' });
  refuse.add(PHONE);
  orderStatus = 'PREPARING';
  await quietly(() => orders.pollOnce());
  assert.deepEqual(textsTo(PHONE), []);

  restart();
  assert.equal(orders.get('order-1').status, 'PREPARING');
  assert.equal(notices.get('status:order-1:PREPARING').state, 'QUEUED');
  refuse.clear();
  await notices.deliverDue({ now: Date.now() + 31_000 });
  assert.deepEqual(textsTo(PHONE), ['Order MD-1001 is being prepared.']);
  // The order is still followed: the next status reaches the customer as usual.
  orderStatus = 'OUT_FOR_DELIVERY';
  await orders.pollOnce();
  assert.deepEqual(textsTo(PHONE), ['Order MD-1001 is being prepared.', 'Order MD-1001 is out for delivery 🛵']);
  restart();
  assert.equal(notices.get('status:order-1:OUT_FOR_DELIVERY').state, 'SENT');
});

test('an order waiting on the website\'s payment page is still waited on after a restart: paid later, the kitchen gets it then, once', async () => {
  orders.track({ order: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'ONLINE', paymentUrl: 'https://pay.test/order-1', paidThroughWebsite: true, kitchenText: 'New WhatsApp order MD-1001\n2 × Chicken Shawarma' });
  await orders.pollOnce();
  assert.deepEqual(textsTo(KITCHEN), [], 'unpaid: the kitchen has not heard of it');

  restart();
  const entry = orders.get('order-1');
  assert.deepEqual([entry.paid, entry.paidThroughWebsite, entry.paymentUrl], [false, true, 'https://pay.test/order-1']);
  orderStatus = 'CONFIRMED';
  await orders.pollOnce();
  assert.deepEqual(textsTo(KITCHEN), ['New WhatsApp order MD-1001\n2 × Chicken Shawarma\nPAID online — start preparing.']);
  assert.match(textsTo(PHONE).at(-1), /Payment received for order MD-1001/);

  restart();
  await orders.pollOnce();
  await notices.deliverDue({ now: Date.now() + 60_000 });
  assert.equal(textsTo(KITCHEN).length, 1, 'not announced again after a second restart');
});

test('copies for the dashboard inbox that were waiting when the service stopped are sent after the restart', async () => {
  const before = config.support.key;
  config.support.key = 'inbox-key';
  const delivered = [];
  let websiteUp = false;
  const mocked = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (!String(url).endsWith('/support/log')) return mocked(url, init);
    if (!websiteUp) return Promise.reject(new TypeError('fetch failed'));
    delivered.push(...JSON.parse(init.body).entries);
    return Promise.resolve(new Response('{"accepted":1}', { status: 200, headers: { 'content-type': 'application/json' } }));
  };
  try {
    support.clearAll();
    support.record({ id: 'in:wamid.before-stop', phone: PHONE, body: 'hello, is anyone there?' });
    await quietly(() => support.flush());
    assert.equal(support.queued().length, 1, 'the website did not answer: still queued, and on disk');

    support.clearAll();
    websiteUp = true;
    assert.equal(support.resume(), 1, 'read back from DATA_DIR at start');
    for (let i = 0; i < 20 && !delivered.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await support.flush();
    assert.deepEqual(delivered.map((e) => [e.id, e.body]), [['in:wamid.before-stop', 'hello, is anyone there?']]);
    assert.equal(support.queued().length, 0);
  } finally {
    globalThis.fetch = mocked;
    config.support.key = before;
    support.clearAll();
  }
});

test('without a DATA_DIR nothing is on disk and nothing comes back: a restart starts empty', async () => {
  config.dataDir = null;
  empty(dir);
  restart();
  inbox.accept({ id: 'wamid.memory', phone: PHONE, input: { text: 'hi' } });
  orders.track({ order: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'CASH' });
  assert.equal(inbox.accept({ id: 'wamid.memory', phone: PHONE, input: { text: 'hi' } }), null, 'a second copy is still recognised while the service runs');
  assert.deepEqual(fs.readdirSync(dir), []);
  restart();
  assert.deepEqual(inbox.waiting(), []);
  assert.equal(orders.get('order-1'), null);
  assert.ok(inbox.accept({ id: 'wamid.memory', phone: PHONE, input: { text: 'hi' } }), 'after a restart the id is not known any more');
  assert.deepEqual(await recover(), { ordersToCheck: 0, replayed: 0, askedAgain: 0 });
  inbox.clearAll();
});
