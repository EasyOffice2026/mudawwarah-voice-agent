// COMPLAINTS_WHATSAPP_NUMBER, as the client asked (2027-01-02): complaints, "talk to our team", a cancel the bot
// cannot do and "order not received" go to a number of their own; new orders, payments, checks and ratings stay on
// KITCHEN_WHATSAPP_NUMBER. Empty, everything is as before. What the customer is told follows what happened to the
// alert to the complaints number, and a refused alert is tried again there, as the team's always were.
// Every phone number, name, order and message here is made up.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { menu, settings as baseSettings, mockFetch, sentTexts } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as notices from '../src/notices.js';
import * as mdawra from '../src/mdawra.js';
import * as support from '../src/support.js';
import * as wa from '../src/whatsapp.js';
import { handleInbound } from '../src/flow.js';
import { config } from '../src/config.js';
import { app } from '../src/app.js';

const PHONE = '96550006666';
const KITCHEN = '96599990000';
const COMPLAINTS = '96550007777';
const ORDER = '5a1b2c3d-4e5f-4a61-8b72-9c83d4e5f601';
const NUMBER = 'TST-0077';

const turn = (lang, reply, extra = {}) => ({
  lang,
  reply,
  add: [],
  quote: [],
  remove: [],
  photos: [],
  pickupBranch: null,
  locationBranch: null,
  customer: { name: null, area: null, block: null, street: null, building: null, notes: null },
  orderType: null,
  paymentMethod: null,
  promoCode: null,
  requestedTime: null,
  action: 'none',
  complaint: null,
  newProblem: null,
  ...extra,
});

let calls;
let modelTurns;
let refuse;
// What WhatsApp accepted (a refused message is not in it).
let accepted;

beforeEach(() => {
  sessions.clearAll();
  orders.clearAll();
  notices.clearAll();
  support.clearAll();
  mdawra.clearCache();
  config.support.key = '';
  config.cancelUnpaid = false;
  config.kitchen.whatsappNumber = KITCHEN;
  config.complaints.whatsappNumber = COMPLAINTS;
  modelTurns = [];
  refuse = new Set();
  accepted = [];
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: baseSettings }),
    'GET /pickup-locations': () => ({ json: [] }),
    'GET /zones': () => ({ json: [] }),
    [`GET /orders/track/${ORDER}`]: () => ({ json: { id: ORDER, orderNumber: NUMBER, status: 'PREPARING', orderType: 'DELIVERY', total: '4.500' } }),
    'POST /support/log': () => ({ json: { ok: true } }),
    'POST /12345/messages': (url, init) => {
      const body = JSON.parse(init.body);
      if (refuse.has(body.to)) return { status: 500, json: { error: { message: 'WhatsApp is busy' } } };
      if (body.type === 'text') accepted.push({ to: body.to, text: body.text.body });
      return { json: { messages: [{ id: `wamid.out${calls.length}` }] } };
    },
    'POST /chat/completions': () => {
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
  });
});

afterEach(() => {
  config.kitchen.whatsappNumber = KITCHEN;
  config.complaints.whatsappNumber = '';
  config.support.key = '';
  config.cancelUnpaid = false;
});

const textsTo = (to) => accepted.filter((m) => m.to === to).map((m) => m.text);
const toCustomer = () => sentTexts(calls).filter((m) => m.to === PHONE).map((m) => m.text);
const greeted = () => Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
const quietly = async (fn) => {
  const realError = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = realError;
  }
};
const placed = (extra = {}) => {
  const entry = orders.track({ order: { id: ORDER, orderNumber: NUMBER, orderType: 'DELIVERY', total: '4.500', status: 'PREPARING' }, phone: PHONE, lang: 'en', paymentMethod: 'CASH', ...extra });
  Object.assign(sessions.get(PHONE), { lastOrderId: ORDER, lastOrderNumber: NUMBER });
  return entry;
};
const complain = async (words, extra = {}) => {
  modelTurns.push(turn('en', 'So sorry!', { action: 'complaint', complaint: words, ...extra }));
  await handleInbound({ phone: PHONE, text: words });
};
const health = () =>
  new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      http
        .get(`http://127.0.0.1:${server.address().port}/health`, (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => server.close(() => resolve(JSON.parse(body))));
        })
        .on('error', reject);
    });
  });

test('which number each alert goes to: the ones for a person to the complaints number, the rest to the kitchen', () => {
  for (const kind of ['complaint', 'complaint-urgent', 'handoff', 'cancel', 'not-received']) assert.equal(orders.alertNumberFor(kind), COMPLAINTS, kind);
  for (const kind of ['new-order', 'order-paid', 'check-needed', 'team', 'price-check', 'feedback']) assert.equal(orders.alertNumberFor(kind), KITCHEN, kind);
  config.kitchen.whatsappNumber = '';
  assert.equal(orders.alertNumberFor('new-order'), '', 'no kitchen number: a new order alerts nobody');
  assert.equal(orders.alertNumberFor('complaint'), COMPLAINTS);
  config.complaints.whatsappNumber = '';
  config.kitchen.whatsappNumber = KITCHEN;
  assert.equal(orders.alertNumberFor('complaint'), KITCHEN, 'no complaints number: as before');
});

test('/health keeps "team" and says whether a complaints number is set', async () => {
  config.kitchen.whatsappNumber = '';
  let h = await health();
  assert.equal(h.team, false);
  assert.equal(h.complaints, true);
  config.complaints.whatsappNumber = '';
  h = await health();
  assert.equal(h.team, false);
  assert.equal(h.complaints, false);
  assert.equal(orders.careIsAlerted(), false);
});

test('a complaint goes to the complaints number only, and the customer is told the team will contact them', async () => {
  config.kitchen.whatsappNumber = '';
  greeted();
  await complain('the fries were cold');
  const [record] = orders.listComplaints();
  assert.deepEqual(textsTo(COMPLAINTS), [`Complaint ${record.ref} from ${PHONE}: "the fries were cold"`]);
  assert.deepEqual(textsTo(KITCHEN), []);
  assert.ok(toCustomer().at(-1).endsWith(`Your complaint is logged as ${record.ref}. Our team will review it and contact you shortly.`));
});

test('an urgent complaint and more about it go to the complaints number; the kitchen hears nothing of it', async () => {
  greeted();
  placed({ status: 'OUT_FOR_DELIVERY' });
  orders.update({ ...orders.get(ORDER), status: 'OUT_FOR_DELIVERY' });
  await complain('it has been 90 minutes');
  await complain('the driver is not answering', { newProblem: false });
  const [record] = orders.listComplaints();
  assert.match(textsTo(COMPLAINTS)[0], new RegExp(`^URGENT complaint ${record.ref} from ${PHONE}: order ${NUMBER}`));
  assert.match(textsTo(COMPLAINTS)[1], new RegExp(`^URGENT, more on complaint ${record.ref} from ${PHONE}`));
  assert.deepEqual(textsTo(KITCHEN), []);
});

test('"talk to our team" and a cancel the bot cannot do go to the complaints number', async () => {
  greeted();
  modelTurns.push(turn('en', 'One moment.', { action: 'human' }));
  await handleInbound({ phone: PHONE, text: 'I want to talk to a person' });
  assert.match(textsTo(COMPLAINTS).at(-1), new RegExp(`^Customer ${PHONE} asked for a person: "I want to talk to a person"`));
  assert.equal(toCustomer().at(-1), "I've passed your request to our team.");

  sessions.get(PHONE).handoff = null;
  placed();
  modelTurns.push(turn('en', 'Sure.', { action: 'cancel_order' }));
  await handleInbound({ phone: PHONE, text: 'cancel my order' });
  assert.match(textsTo(COMPLAINTS).at(-1), new RegExp(`asked for a person: "Wants to cancel order ${NUMBER}`));
  assert.deepEqual(textsTo(KITCHEN), []);
});

test('"order not received" goes to the complaints number and tracking stops', async () => {
  orders.track({ order: { id: ORDER, orderNumber: NUMBER, status: 'DELIVERED', total: '3', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'CASH' });
  await handleInbound({ phone: PHONE, replyId: `notreceived:${ORDER}`, text: 'Not yet' });
  assert.deepEqual(textsTo(COMPLAINTS), [`Customer ${PHONE} reports order ${NUMBER} NOT received / a problem. Please contact them.`]);
  assert.deepEqual(textsTo(KITCHEN), []);
  assert.match(toCustomer().at(-1), /I have alerted the restaurant/);
  assert.equal(orders.get(ORDER), null);
});

test('new orders, payments and checks stay on the kitchen number; with it empty they alert nobody', async () => {
  await orders.notifyKitchen('New WhatsApp order TST-0001', { kind: 'new-order' });
  await orders.notifyKitchen('Please check a total', { kind: 'check-needed' });
  assert.deepEqual(textsTo(KITCHEN), ['New WhatsApp order TST-0001', 'Please check a total']);
  assert.deepEqual(textsTo(COMPLAINTS), []);
  config.kitchen.whatsappNumber = '';
  assert.deepEqual(await orders.notifyKitchen('New WhatsApp order TST-0002', { kind: 'new-order' }), { outcome: 'none', notice: null });
  assert.deepEqual(textsTo(COMPLAINTS), []);
});

test('without a complaints number everything goes to the kitchen number, exactly as before', async () => {
  config.complaints.whatsappNumber = '';
  greeted();
  await complain('the bread was missing');
  const [record] = orders.listComplaints();
  assert.deepEqual(textsTo(KITCHEN), [`Complaint ${record.ref} from ${PHONE}: "the bread was missing"`]);
  assert.deepEqual(textsTo(COMPLAINTS), []);
});

test('the complaints number refuses the alert: the customer is not told it was passed on, and it is tried again there', async () => {
  greeted();
  refuse.add(COMPLAINTS);
  await quietly(() => complain('wrong order delivered'));
  const [record] = orders.listComplaints();
  assert.ok(toCustomer().at(-1).endsWith(`Your complaint is logged as ${record.ref}. I could not reach our team on WhatsApp just now. Please contact the restaurant directly.`));
  assert.deepEqual(textsTo(COMPLAINTS), []);
  refuse.clear();
  await notices.deliverDue({ now: Date.now() + 31_000 });
  assert.deepEqual(textsTo(COMPLAINTS), [`Complaint ${record.ref} from ${PHONE}: "wrong order delivered"`]);
  assert.deepEqual(textsTo(KITCHEN), []);
});

test('alerts to the complaints number are not copied into the inbox as a chat with a customer', async () => {
  config.support.key = 'inbox-key';
  await wa.sendText(COMPLAINTS, 'Complaint C-TEST from someone');
  await wa.sendText(KITCHEN, 'New WhatsApp order TST-0003');
  await wa.sendText(PHONE, 'Hello');
  const copied = support.queued().filter((e) => e.direction === 'OUTBOUND').map((e) => e.phone);
  assert.deepEqual(copied, [PHONE]);
});
