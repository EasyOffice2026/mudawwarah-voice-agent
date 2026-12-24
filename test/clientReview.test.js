// The problem situations from the client's review of real chats (2026-12-23), replayed end to end: every message
// goes through handleInbound as a WhatsApp message would, and the test reads what the bot really sent back.
// Only the model's answers are scripted (as it might answer); the website and WhatsApp are mocked.
// The restaurant is set up as the live one: paid online only, the inbox on, its contact phone = this WhatsApp number.
// Every name, phone number, order number and message here is made up; none is taken from a real chat.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { menu as baseMenu, settings as baseSettings, mockFetch, bodyOf, sentMessages, sentTexts, checkouts, confirmId } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import * as support from '../src/support.js';
import * as wa from '../src/whatsapp.js';
import { handleInbound } from '../src/flow.js';
import { config } from '../src/config.js';

const PHONE = '96550004321';
const KITCHEN = '96599990000';
const OWN = '+965 2200 0000';
const ORDER = '5d1e2f30-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const NUMBER = 'TST-0777';
const PAY_PAGE = 'https://pay.gateway.test/charge/made-up-777';
const NAME = 'Test Customer';

const turn = (lang, reply, extra = {}) => ({
  lang,
  reply,
  add: [],
  quote: [],
  remove: [],
  photos: [],
  pickupBranch: null,
  locationBranch: null,
  customer: { name: null, phone: null, area: null, block: null, street: null, building: null, notes: null },
  orderType: null,
  paymentMethod: null,
  promoCode: null,
  requestedTime: null,
  action: 'none',
  complaint: null,
  newProblem: null,
  ...extra,
});
const withArea = (area, extra = {}) => ({ customer: { ...turn().customer, area, ...extra } });

// Catalogue numbers: 1 Chicken Shawarma (1a Garlic, 1b Tahini, 1c Extra cheese), 2 Falafel, 3 Cola.
const FALAFEL = { id: 'item-falafel', nameEn: 'Falafel', nameAr: 'فلافل', price: '0.300', options: [] };
const allWeek = (entry) => Array.from({ length: 7 }, (_, day) => ({ day, ...entry }));
const BRANCH = { id: 'b-test', nameEn: 'Test Branch', nameAr: 'فرع التجربة', hours: allWeek({ open: '11:00', close: '23:00', closed: false }), prepMinutes: 20, isActive: true };
const zoneFor = (branch) => ({ id: 'z-salmiya', nameEn: 'Salmiya', nameAr: 'السالمية', branchId: branch.id, deliveryFee: 1, minimumOrder: 2, isActive: true, branch });
const OPEN = { id: 'b-test', nameEn: 'Test Branch', openNow: true, nextOpen: null };
const CLOSED = { id: 'b-test', nameEn: 'Test Branch', openNow: false, nextOpen: { time: '11:00', daysAhead: 0 } };
/** Kuwait is UTC+3. Wednesday 2026-12-23. */
const kuwait = (hh, mm = 0, day = 23) => Date.UTC(2026, 11, day, hh - 3, mm);

let settings;
let zones;
let calls;
let modelTurns;
let created;
let orderState;
let placing;

beforeEach(() => {
  // A fixed time, never the clock of the machine running the tests: 14:00 in Kuwait, when the branch is open.
  mock.timers.enable({ apis: ['Date'], now: kuwait(14) });
  sessions.clearAll();
  checkouts.clearAll();
  orders.clearAll();
  support.clearAll();
  mdawra.clearCache();
  config.priceBeforeAdd = true;
  config.storeHours = '';
  config.cancelUnpaid = false;
  config.support.key = 'inbox-key-for-tests';
  config.support.teamHours = '';
  config.payment.provider = 'website';
  wa.noteOwnNumber(OWN);
  const menu = structuredClone(baseMenu);
  menu[0].items.splice(1, 0, structuredClone(FALAFEL));
  settings = { ...baseSettings, contactPhone: OWN, paymentMethods: 'KNET,APPLE_PAY', onlinePayment: 'true' };
  zones = [zoneFor(OPEN)];
  modelTurns = [];
  created = [];
  orderState = { status: 'PENDING', paymentStatus: 'PENDING' };
  // Orders are refused unless a test lets the website take them.
  placing = false;
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: settings }),
    'GET /pickup-locations': () => ({ json: [BRANCH] }),
    'GET /zones': () => ({ json: zones }),
    [`GET /orders/track/${ORDER}`]: () => ({ json: { id: ORDER, orderNumber: NUMBER, status: orderState.status, orderType: 'DELIVERY', total: '4.800' } }),
    // Before "POST /orders": the cancel's address contains it.
    [`POST /orders/${ORDER}/cancel-unpaid`]: () => {
      if (orderState.paymentStatus === 'PAID') return { json: { result: 'already_paid', orderId: ORDER, orderNumber: NUMBER, status: orderState.status, paymentStatus: 'PAID', paid: true } };
      orderState = { status: 'CANCELLED', paymentStatus: 'FAILED' };
      return { json: { result: 'cancelled', orderId: ORDER, orderNumber: NUMBER, status: 'CANCELLED', paymentStatus: 'FAILED', paid: false } };
    },
    'POST /orders': (_url, init) => {
      const payload = JSON.parse(init.body);
      created.push(payload);
      if (!placing) return { status: 500, json: { error: 'no order may be placed in this test' } };
      return { json: { id: ORDER, orderNumber: NUMBER, status: 'PENDING', paymentStatus: 'PENDING', paymentUrl: PAY_PAGE, total: checkouts.list()[0].terms.total.toFixed(3), orderType: payload.orderType, notes: payload.notes, items: [] } };
    },
    'POST /support/log': () => ({ json: { ok: true } }),
    'POST /12345/messages': () => ({ json: { messages: [{ id: `wamid.out${calls.length}` }] } }),
    'POST /chat/completions': () => {
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
  });
});

afterEach(() => {
  mock.timers.reset();
  config.priceBeforeAdd = false;
  config.cancelUnpaid = false;
  config.support.key = '';
  wa.noteOwnNumber('+1 555 000 0000');
});

const start = (extra = {}) => {
  const session = sessions.get(PHONE);
  Object.assign(session, { greeted: true, lang: 'en', ...extra });
  session.customer = { ...session.customer, name: NAME, ...(extra.customer || {}) };
  return session;
};
/** The customer writes; the model answers as scripted. Returns what the bot sent back last. */
const say = async (text, ...answers) => {
  modelTurns.push(...answers);
  await handleInbound({ phone: PHONE, text });
  return lastReply();
};
const tap = async (replyId, text) => {
  await handleInbound({ phone: PHONE, replyId, text });
  return lastReply();
};
const lastReply = () => sentMessages(calls).filter((m) => m.to === PHONE).at(-1);
const buttonIds = (message) => message.body.interactive?.action?.buttons?.map((b) => b.reply.id) || [];
const toKitchen = () => sentTexts(calls).filter((m) => m.to === KITCHEN).map((m) => m.text);
const cancelCalls = () => calls.filter((c) => c.method === 'POST' && c.url.includes('/cancel-unpaid'));
const trackCalls = () => calls.filter((c) => c.url.includes(`/orders/track/${ORDER}`));
const tickets = () => orders.listComplaints();
/** The customer's order, placed with online payment through the website and not paid yet. */
const unpaidOrder = (extra = {}) => {
  orders.track({ order: { id: ORDER, orderNumber: NUMBER, orderType: 'DELIVERY', total: '4.800', status: 'PENDING' }, phone: PHONE, lang: 'en', paymentMethod: 'ONLINE', paymentUrl: PAY_PAGE, paidThroughWebsite: true, ...extra });
  Object.assign(sessions.get(PHONE), { lastOrderId: ORDER, lastOrderNumber: NUMBER, lastOrderPayment: 'ONLINE' });
};
const CALLS_OWN_NUMBER = /call|اتصل|2200 0000/i;

// 1. Asks for the team twice and says he cannot get through.

test('1. the team asked for twice, "I cannot get through": told the team has it in this chat, never "call" this number', async () => {
  start();
  const first = await say('I want to talk to someone from the restaurant', turn('en', 'Sure, they will call you right away.', { action: 'human' }));
  assert.equal(first.text, "I've passed your chat to our team, someone will reply here in this chat.");
  assert.doesNotMatch(first.text, CALLS_OWN_NUMBER);

  const second = await say("I called 3 times and can't get through, I need the team now", turn('en', 'Please call us on +965 2200 0000.', { action: 'human' }));
  assert.equal(second.text, 'Our team has already been told and is coming to help you. Someone will reply here in this chat.');
  assert.doesNotMatch(second.text, CALLS_OWN_NUMBER);
  // The team was alerted once, told to answer in the inbox; both requests are in the inbox.
  assert.equal(toKitchen().length, 1);
  assert.match(toKitchen()[0], /asked for a person.*\nReply in the dashboard Inbox\.$/s);
  assert.equal(support.queued().filter((e) => e.kind === 'HANDOFF').length, 2);
});

// 2. Unpaid online order: status, and again 3 minutes later.

test('2. an unpaid online order asked about twice, 3 minutes apart: both times "waiting for payment" with the link, read live', async () => {
  start();
  unpaidOrder();
  const waiting = `Your last order ${NUMBER} is currently: waiting for payment. The kitchen starts once it is paid.\nPay 4.800 KWD securely with KNET or Apple Pay here:\n${PAY_PAGE}`;
  const first = await say('where is my order?', turn('en', 'Your order is confirmed and on its way!', { action: 'order_status' }));
  assert.equal(first.text, waiting);

  mock.timers.setTime(kuwait(14, 3));
  const again = await say('any update? still nothing', turn('en', 'Great news, it is being prepared.', { action: 'order_status' }));
  assert.equal(again.text, waiting);
  assert.doesNotMatch(again.text, /confirmed|prepared|on its way/i);
  assert.equal(trackCalls().length, 2, 'each answer read from the website at that moment');
});

// 3. Cancel an unpaid order, with CANCEL_UNPAID_ORDERS off and on.

test('3a. cancel with CANCEL_UNPAID_ORDERS off: the team gets it in this chat, nothing is cancelled, never "cancelled"', async () => {
  start();
  unpaidOrder();
  const reply = await say('please cancel my order', turn('en', 'Done, I have cancelled your order.', { action: 'cancel_order' }));
  assert.equal(reply.text, "I've passed your chat to our team, someone will reply here in this chat.");
  assert.doesNotMatch(reply.text, /cancell?ed/i);
  assert.equal(cancelCalls().length, 0);
  assert.match(toKitchen().at(-1), new RegExp(`Wants to cancel order ${NUMBER}`));
  assert.ok(orders.get(ORDER), 'still tracked');
});

test('3b. cancel with CANCEL_UNPAID_ORDERS on: asked to confirm, cancelled by the website on yes, and the status then says so', async () => {
  config.cancelUnpaid = true;
  start();
  unpaidOrder();
  const asked = await say('please cancel my order', turn('en', 'Done, I have cancelled your order.', { action: 'cancel_order' }));
  assert.equal(asked.text, `Do you want to cancel order ${NUMBER}?`);
  assert.deepEqual(buttonIds(asked), [`cancel:yes:${ORDER}`, `cancel:no:${ORDER}`]);
  assert.equal(cancelCalls().length, 0);

  const done = await tap(`cancel:yes:${ORDER}`, 'Yes, cancel it');
  assert.equal(done.text, `Order ${NUMBER} is cancelled. Please don't use its old payment link. If you already paid by mistake, our team will refund you.`);
  assert.equal(cancelCalls().length, 1);
  assert.deepEqual(bodyOf(cancelCalls()[0]), { phone: PHONE });
  assert.equal(orders.get(ORDER), null);

  const status = await say('where is my order', turn('en', 'ok', { action: 'order_status' }));
  assert.equal(status.text, `Your last order ${NUMBER} is currently: cancelled.`);
});

test('3c. cancel with CANCEL_UNPAID_ORDERS on, but paid in the meantime: not cancelled, the team is alerted and helps here', async () => {
  config.cancelUnpaid = true;
  start();
  unpaidOrder();
  await say('cancel it please', turn('en', 'ok', { action: 'cancel_order' }));
  orderState.paymentStatus = 'PAID';
  const reply = await tap(`cancel:yes:${ORDER}`, 'Yes, cancel it');
  assert.equal(reply.text, `Order ${NUMBER} is already paid, so I did not cancel it. I've passed your chat to our team, someone will reply here in this chat.`);
  assert.match(toKitchen().at(-1), /^URGENT: .*already paid/);
});

// 4. The total with delivery, and the price of 20 falafel.

test('4. "how much is 20 falafel" gets 6.000 from the menu; "total with delivery" is 4.800 (with the 1.000 fee), not 3.800', async () => {
  start({ orderType: 'DELIVERY', customer: { area: 'Salmiya', block: '4', street: '2', building: '7' }, confirmedZones: ['z-salmiya'] });
  const price = await say('how much is 20 falafel?', turn('en', 'Falafel is 0.250 each, so 20 would be 5.000 KWD.', { quote: [{ item: 2, quantity: 20, options: [] }] }));
  assert.equal(price.text, '20 × Falafel: 20 × 0.300 KWD = 6.000 KWD\n\nShall I add them to your cart?');
  assert.doesNotMatch(price.text, /0\.250|5\.000/);
  assert.deepEqual(sessions.get(PHONE).cart, [], 'a price question adds nothing');
  await say('no thanks');

  // The live case: 3.800 of food, a 1.000 delivery fee, and the model said 3.800.
  sessions.get(PHONE).cart = [
    { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] },
    { menuItemId: 'item-falafel', quantity: 1, optionIds: [] },
    { menuItemId: 'item-cola', quantity: 1, optionIds: [] },
  ];
  const total = await say('what is the total with delivery?', turn('en', 'Your total is 3.800 KWD.'));
  assert.equal(total.text, 'Your total:\n1. 2 × Chicken Shawarma (Garlic) — 3.000 KWD\n2. 1 × Falafel — 0.300 KWD\n3. 1 × Cola — 0.500 KWD\nSubtotal: 3.800 KWD\nDelivery fee: 1.000 KWD (Salmiya)\nTotal: 4.800 KWD');
  assert.doesNotMatch(total.text, /Your total is 3\.800/);

  // Arabic, area not known yet: asked first, then the full total.
  Object.assign(sessions.get(PHONE), { lang: 'ar', customer: { name: NAME }, confirmedZones: [] });
  const ask = await say('كم الحساب مع التوصيل؟', turn('ar', 'الحساب 3.800 دينار', { action: 'show_total' }));
  assert.equal(ask.text, '1. شاورما دجاج (ثوم) × 2 — 3.000 د.ك\n2. فلافل × 1 — 0.300 د.ك\n3. كولا × 1 — 0.500 د.ك\nالمجموع: 3.800 د.ك\n\nرسوم التوصيل تعتمد على منطقتك. بأي منطقة أنت؟ وأقول لك الحساب كامل مع التوصيل.');
});

// 5. A normal question after a complaint; an order sent before the agreed 5:00.

test('5a. a normal question after a complaint is answered, and makes no second ticket', async () => {
  start({ lastOrderNumber: NUMBER });
  const logged = await say('the shawarma came cold', turn('en', 'So sorry!', { action: 'complaint', complaint: 'the shawarma came cold' }));
  assert.equal(tickets().length, 1);
  assert.match(logged.text, new RegExp(`Your complaint is logged as ${tickets()[0].ref}\\.`));

  // A price question, as the model would answer it: the price is said once, in the bot's own line.
  const price = await say('how much is a cola?', turn('en', 'A cola is 0.500 KWD.', { quote: [{ item: 3, quantity: 1, options: [] }] }));
  assert.equal(price.text, 'Cola: 0.500 KWD\n\nShall I add it to your cart?');
  assert.equal(tickets().length, 1);
  assert.deepEqual(tickets()[0].followUps || [], [], 'not added to the complaint either');

  // The model takes a question for another complaint: still no ticket.
  const hours = await say('what time do you close today?', turn('en', 'Sorry about that!', { action: 'complaint', complaint: 'what time do you close', newProblem: true }));
  assert.equal(hours.text, `Our working hours: ${settings.workingHours}.`);
  assert.equal(tickets().length, 1);
  assert.equal(toKitchen().length, 1, 'the team heard about the complaint only');
});

test('5b. "you sent my order before the agreed 5:00": a ticket, and URGENT to the team while the order is on its way', async () => {
  // At 14:00 the customer orders for 5 pm, through the flow: the time goes with the order.
  placing = true;
  start({ orderType: 'DELIVERY', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }], customer: { area: 'Salmiya', block: '4', street: '2', building: '7' }, confirmedZones: ['z-salmiya'] });
  const noted = await say('deliver it at 5 pm please', turn('en', 'Sure.', { requestedTime: '17:00' }));
  assert.match(noted.text, /Noted: you want it today at 17:00\./);
  const summary = await say('that is all', turn('en', 'ok', { action: 'place_order' }));
  assert.match(summary.text, /Requested time: today at 17:00/);
  await tap(confirmId(PHONE), 'Confirm order');
  assert.equal(created.length, 1);
  assert.match(created[0].notes, /^REQUESTED TIME: 17:00 \(2026-12-23\)/);
  assert.equal(orders.get(ORDER).requestedTime, '17:00 on 2026-12-23');
  // Paid, and the driver leaves at 16:20.
  orders.update({ ...orders.get(ORDER), paid: true, status: 'OUT_FOR_DELIVERY' });
  mock.timers.setTime(kuwait(16, 20));
  const reply = await say(
    'why is the driver already coming? we agreed on 5:00, not now',
    turn('en', 'So sorry, it should come at 5:00.', { action: 'complaint', complaint: 'The order was sent out before the agreed time of 5:00' }),
  );
  assert.equal(tickets().length, 1);
  const [ticket] = tickets();
  assert.equal(ticket.orderNumber, NUMBER);
  assert.equal(reply.text, `We are really sorry about this 🙏\n\nYour complaint is logged as ${ticket.ref}. Our team will review it and contact you shortly. Your order ${NUMBER} is not delivered yet, so I've alerted our team right away.`);
  // The team sees the time the customer asked for.
  assert.equal(toKitchen().at(-1), `URGENT complaint ${ticket.ref} from ${PHONE}: order ${NUMBER}, requested for 17:00 on 2026-12-23, is not delivered yet (OUT_FOR_DELIVERY): "The order was sent out before the agreed time of 5:00"`);

  // More about it is the same ticket, and the team hears at once (the order is still on its way).
  await say('please tell the driver to wait', turn('en', 'Sorry.', { action: 'complaint', complaint: 'asks the driver to wait until 5:00', newProblem: false }));
  assert.equal(tickets().length, 1);
  assert.equal(toKitchen().at(-1), `URGENT, more on complaint ${ticket.ref} from ${PHONE} (order ${NUMBER}, not delivered yet, requested for 17:00 on 2026-12-23): "asks the driver to wait until 5:00"`);

  // Delivered, a new problem: an ordinary complaint, with the time too.
  orders.update({ ...orders.get(ORDER), status: 'DELIVERED' });
  await say('and the garlic sauce was missing', turn('en', 'Sorry!', { action: 'complaint', complaint: 'the garlic sauce was missing', newProblem: true }));
  assert.match(toKitchen().at(-1), new RegExp(`^Complaint C-\\d{4}-\\d{4}[a-z]? from ${PHONE} \\(order ${NUMBER}, requested for 17:00 on 2026-12-23\\): "the garlic sauce was missing"$`));
});

test('a price said by the model is said once when the bot quotes it; a price of an item not quoted stays', async () => {
  start();
  const once = await say('how much is 20 falafel?', turn('en', 'Good choice! 20 falafel are 6.000 KWD.', { quote: [{ item: 2, quantity: 20, options: [] }] }));
  assert.equal(once.text, 'Good choice!\n\n20 × Falafel: 20 × 0.300 KWD = 6.000 KWD\n\nShall I add them to your cart?');

  const ar = await say('بكم الكولا؟', turn('ar', 'الكولا بـ 0.500 دينار.', { quote: [{ item: 3, quantity: 1, options: [] }] }));
  assert.equal(ar.text, 'كولا: 0.500 د.ك\n\nأضيفه لسلتك؟');

  // The sentence also prices the shawarma, which the bot does not quote: it stays, so no price is lost.
  const both = await say('how much is a cola and a shawarma?', turn('en', 'The shawarma is 1.500 KWD and a cola 0.500 KWD.', { quote: [{ item: 3, quantity: 1, options: [] }] }));
  assert.match(both.text, /^The shawarma is 1\.500 KWD and a cola 0\.500 KWD\./);
});

// Also: an order at 4 AM while the branch is closed.

test('an order at 4 AM while the branch is closed: said before the order is taken, with when it opens; nothing is placed', async () => {
  mock.timers.setTime(kuwait(4, 0, 24));
  zones = [zoneFor(CLOSED)];
  start({ orderType: 'DELIVERY', customer: { area: 'Salmiya', block: '4', street: '2', building: '7' }, confirmedZones: ['z-salmiya'] });
  // Prices first: the price and "shall I add them?" with its buttons, and that the branch is closed until 11:00.
  const priced = await say('2 chicken shawarma with garlic please', turn('en', 'Added 2 shawarma!', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }));
  assert.equal(priced.text, '2 × Chicken Shawarma (Garlic): 2 × 1.500 KWD = 3.000 KWD\n\nShall I add them to your cart?\n\nWe are closed right now and open again today at 11:00.');
  assert.deepEqual(buttonIds(priced), ['add:yes', 'add:no']);
  // The offer to keep the order comes with the next reply, with its own buttons (a message has one set).
  const added = await tap('add:yes', 'Yes, add it');
  assert.match(added.text, /^In your cart now: 2 × Chicken Shawarma \(Garlic\)/);
  assert.match(added.text, /I can keep your order and send it to you to confirm as soon as we open \(today at 11:00\)\./);
  assert.deepEqual(buttonIds(added), ['schedule:open', 'schedule:no']);

  const placing = await say('ok place the order', turn('en', 'Placing it now!', { action: 'place_order' }));
  assert.equal(placing.text, 'The branch that delivers to Salmiya is closed right now and opens at 11:00. You can order for later once it opens.\n\nI can keep your order and send it to you to confirm as soon as we open (today at 11:00). You can also tell me a time you want it.');
  assert.deepEqual(buttonIds(placing), ['schedule:open', 'schedule:no']);
  assert.doesNotMatch(placing.text, /Placing it now/);
  assert.equal(created.length, 0, 'no order reaches the website while closed');
});

// Also: the area confirmed twice.

test('the area is confirmed once: written another way later, it is not asked about again', async () => {
  start({ orderType: 'DELIVERY', cart: [{ menuItemId: 'item-cola', quantity: 4, optionIds: [] }] });
  const check = await say('I live in salmia', turn('en', 'Thanks!', withArea('Salmiya')));
  assert.match(check.text, /Just to check, is your area \*Salmiya\*\?/);
  await say('yes', turn('en', 'Great, Salmiya it is.'));
  assert.equal(sessions.get(PHONE).customer.area, 'Salmiya');

  const later = await say('block 4 street 2 house 7 in salmia', turn('en', 'Got it. Which area are you in?', withArea('salmiya', { block: '4', street: '2', building: '7' })));
  assert.doesNotMatch(later.text, /Just to check|Which area/);
  assert.equal(sessions.get(PHONE).areaCheck, null);
});
