// Three points from the client's review of real chats (launch day, 2026-12-23):
// 1. Prices first: a price question gets the number (quantity × today's price), an item goes into the cart only
//    after its price was shown, "total with delivery" includes the area's fee, and a wrong price of the model's is
//    replaced by the real one.
// 2. Opening hours: a closed branch is said before the order is taken, with when it opens and the offer to keep
//    the order and send it to confirm at opening; a time the customer asks for is kept, shown and sent.
// 3. Nothing asked twice: an area said yes to, a problem already described, an address already given.
// Every phone number, name, address and message here is made up.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { menu as baseMenu, settings as baseSettings, mockFetch, sentMessages, confirmId, checkouts } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import { handleInbound, scheduledOnce } from '../src/flow.js';
import { config } from '../src/config.js';
import { amountsIn, withoutWrongPrices, buildCatalogue, asksPrice, asksTotal } from '../src/agent.js';

const PHONE = '96550006666';
// Wednesday 23 December 2026, 10:00 in Kuwait (07:00 UTC).
const TEN_AM = Date.UTC(2026, 11, 23, 7, 0);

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
  ...extra,
});

const allWeek = (entry) => Array.from({ length: 7 }, (_, day) => ({ day, ...entry }));
const EVENING = { id: 'b-east', nameEn: 'East', nameAr: 'الشرق', hours: allWeek({ open: '17:00', close: '23:00', closed: false }), prepMinutes: 20, isActive: true };
const ALL_DAY = { ...EVENING, id: 'b-west', nameEn: 'West', nameAr: 'الغرب', hours: allWeek({ open: '00:00', close: '00:00', closed: false }) };
const SALMIYA = { id: 'z-salmiya', nameEn: 'Salmiya', nameAr: 'السالمية', branchId: 'b-west', deliveryFee: 1, minimumOrder: 2, isActive: true, branch: { id: 'b-west', nameEn: 'West', openNow: true, nextOpen: null } };

// Catalogue numbers: 1 Chicken Shawarma (1a Garlic, 1b Tahini, 1c Extra cheese), 2 Falafel, 3 Cola.
const FALAFEL = { id: 'item-falafel', nameEn: 'Falafel', nameAr: 'فلافل', price: '0.300', options: [] };

let menu;
let settings;
let branches;
let zones;
let calls;
let modelTurns;
let created;

beforeEach(() => {
  sessions.clearAll();
  checkouts.clearAll();
  orders.clearAll();
  mdawra.clearCache();
  config.priceBeforeAdd = false;
  config.storeHours = '';
  config.payment.provider = 'website';
  menu = structuredClone(baseMenu);
  menu[0].items.splice(1, 0, structuredClone(FALAFEL));
  settings = { ...baseSettings, paymentMethods: 'CASH', onlinePayment: 'false' };
  branches = [ALL_DAY];
  zones = [SALMIYA];
  modelTurns = [];
  created = [];
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: settings }),
    'GET /pickup-locations': () => ({ json: branches }),
    'GET /zones': () => ({ json: zones }),
    'POST /orders': (_url, init) => {
      const payload = JSON.parse(init.body);
      created.push(payload);
      return { json: { id: 'order-1', orderNumber: 'MD-2001', status: 'PENDING', total: checkouts.list()[0].terms.total.toFixed(3), orderType: payload.orderType, paymentMethod: payload.paymentMethod, notes: payload.notes, items: [] } };
    },
    'POST /chat/completions': () => {
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
    'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
  });
});

afterEach(() => {
  mock.timers.reset();
  config.priceBeforeAdd = false;
  config.storeHours = '';
});

const start = (extra = {}) => {
  const session = sessions.get(PHONE);
  Object.assign(session, { greeted: true, lang: 'en', ...extra });
  session.customer = { ...session.customer, name: 'Test Customer', ...(extra.customer || {}) };
  return session;
};
const last = () => sentMessages(calls).at(-1);
const buttonIds = (message) => message.body.interactive?.action?.buttons?.map((b) => b.reply.id) || [];

// 1. Prices first

test('"how much is 20 falafel" gets the number from the menu, not the model\'s, and nothing is added before a yes', async () => {
  start();
  modelTurns.push(turn('en', 'Falafel is 0.250 dinars each, so 20 would be 5.000 KWD.', { quote: [{ item: 2, quantity: 20, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'how much is 20 falafel' });
  const reply = last();
  assert.doesNotMatch(reply.text, /0\.250|5\.000/, 'the model\'s wrong price is gone');
  assert.match(reply.text, /20 × Falafel: 20 × 0\.300 KWD = 6\.000 KWD\n\nShall I add them to your cart\?/);
  assert.deepEqual(buttonIds(reply), ['add:yes', 'add:no']);
  assert.deepEqual(sessions.get(PHONE).cart, []);

  await handleInbound({ phone: PHONE, replyId: 'add:yes', text: 'Yes, add it' });
  assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-falafel', quantity: 20, optionIds: [] }]);
  assert.match(last().text, /In your cart now: 20 × Falafel\nSubtotal: 6\.000 KWD/);
});

test('a price question is never turned into an add, even when the model puts the item in "add"', async () => {
  start();
  modelTurns.push(turn('en', 'Added 20 falafel for you!', { add: [{ item: 2, quantity: 20, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'how much is 20 falafel?' });
  assert.deepEqual(sessions.get(PHONE).cart, []);
  assert.doesNotMatch(last().text, /Added/);
  assert.match(last().text, /20 × Falafel: 20 × 0\.300 KWD = 6\.000 KWD/);

  // "No, thanks": nothing is added.
  await handleInbound({ phone: PHONE, text: 'no' });
  assert.deepEqual(sessions.get(PHONE).cart, []);
  assert.equal(last().text, 'Okay, I have not added it. Anything else?');
});

test('Arabic: "بكم الفلافل" gets the price in Arabic', async () => {
  start({ lang: 'ar' });
  modelTurns.push(turn('ar', 'حاضر', { quote: [{ item: 2, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'بكم الفلافل' });
  assert.match(last().text, /فلافل: 0\.300 د\.ك\n\nأضيفه لسلتك؟/);
});

test('an item whose price was not shown yet is quoted first; once shown (or on the menu) it is added at once', async () => {
  config.priceBeforeAdd = true;
  start();
  modelTurns.push(turn('en', 'Added 2 colas!', { add: [{ item: 3, quantity: 2, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'I want 2 cola' });
  assert.deepEqual(sessions.get(PHONE).cart, []);
  assert.match(last().text, /^2 × Cola: 2 × 0\.500 KWD = 1\.000 KWD\n\nShall I add them to your cart\?$/);
  await handleInbound({ phone: PHONE, text: 'yes' });
  assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-cola', quantity: 2, optionIds: [] }]);

  // More of an item in the cart: its price is known.
  modelTurns.push(turn('en', 'Done, 3 colas now.', { add: [{ item: 3, quantity: 3, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'make it 3 cola' });
  assert.equal(sessions.get(PHONE).cart[0].quantity, 3);

  // After the menu was sent, every item on it had its price shown.
  await handleInbound({ phone: PHONE, text: 'menu' });
  modelTurns.push(turn('en', 'Added a falafel.', { add: [{ item: 2, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'one falafel please' });
  assert.ok(sessions.get(PHONE).cart.some((l) => l.menuItemId === 'item-falafel'));
});

test('PRICE_BEFORE_ADD: off unless set to "true", so the client\'s choice needs no setting on Render', async () => {
  const { execFileSync } = await import('child_process');
  for (const [value, expected] of [[undefined, false], ['', false], ['false', false], ['true', true]]) {
    const env = { ...process.env };
    if (value === undefined) delete env.PRICE_BEFORE_ADD;
    else env.PRICE_BEFORE_ADD = value;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', "const { config } = await import('./src/config.js'); console.log(JSON.stringify(config.priceBeforeAdd))"], { env, encoding: 'utf8' });
    // dotenv may print a line of its own first.
    assert.equal(JSON.parse(out.trim().split(/\r?\n/).pop()), expected, JSON.stringify(value));
  }
});

// The client's choice for launch (PRICE_BEFORE_ADD=false): "add X" goes into the cart at once, and the reply still
// says what the new item costs, so the customer never adds something without seeing its price.
test('PRICE_BEFORE_ADD=false: "add 2 falafel" goes into the cart at once, and the reply shows its price (English)', async () => {
  config.priceBeforeAdd = false;
  start();
  modelTurns.push(turn('en', 'Added 2 falafel!', { add: [{ item: 2, quantity: 2, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'add 2 falafel' });
  assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-falafel', quantity: 2, optionIds: [] }]);
  const reply = last();
  assert.deepEqual(buttonIds(reply).filter((id) => id.startsWith('add:')), [], 'no "shall I add it?" question');
  assert.doesNotMatch(reply.text, /Shall I add/);
  assert.match(reply.text, /2 × Falafel: 2 × 0\.300 KWD = 0\.600 KWD/);
  assert.match(reply.text, /In your cart now: 2 × Falafel\nSubtotal: 0\.600 KWD/);

  // With something already in the cart, the subtotal alone would not say what the new item costs.
  modelTurns.push(turn('en', 'Done, one cola added.', { add: [{ item: 3, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'add a cola' });
  assert.equal(sessions.get(PHONE).cart.length, 2);
  assert.match(last().text, /Cola: 0\.500 KWD/);
  assert.match(last().text, /In your cart now: 2 × Falafel, 1 × Cola\nSubtotal: 1\.100 KWD/);
});

test('PRICE_BEFORE_ADD=false: "زيد 2 فلافل" goes into the cart at once, and the reply shows its price in د.ك (Arabic)', async () => {
  config.priceBeforeAdd = false;
  start({ lang: 'ar', cart: [{ menuItemId: 'item-cola', quantity: 1, optionIds: [] }] });
  modelTurns.push(turn('ar', 'تم، ضفت لك فلافل.', { add: [{ item: 2, quantity: 2, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'زيد 2 فلافل' });
  assert.deepEqual(sessions.get(PHONE).cart.map((l) => [l.menuItemId, l.quantity]), [['item-cola', 1], ['item-falafel', 2]]);
  const reply = last();
  assert.deepEqual(buttonIds(reply).filter((id) => id.startsWith('add:')), []);
  assert.doesNotMatch(reply.text, /أضيف(?:ه|هم) لسلتك/);
  assert.doesNotMatch(reply.text, /KWD/);
  assert.match(reply.text, /فلافل × 2 = 0\.600 د\.ك \(سعر الحبة 0\.300 د\.ك\)/);
  assert.match(reply.text, /بسلتك الحين: كولا × 1، فلافل × 2\nالمجموع: 1\.100 د\.ك/);
});

test('"total with delivery" includes the delivery fee of the area: 4.800, not 3.800', async () => {
  // The live case: 3.800 of food and a 1.000 fee, and the customer was told 3.800.
  start({
    orderType: 'DELIVERY',
    cart: [
      { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] },
      { menuItemId: 'item-falafel', quantity: 1, optionIds: [] },
      { menuItemId: 'item-cola', quantity: 1, optionIds: [] },
    ],
    customer: { area: 'Salmiya', block: '4', street: '2', building: '7' },
  });
  modelTurns.push(turn('en', 'Your total is 3.800 KWD.'));
  await handleInbound({ phone: PHONE, text: 'what is the total with delivery?' });
  const text = last().text;
  assert.doesNotMatch(text, /Your total is 3\.800/);
  assert.match(text, /^Your total:\n1\. 2 × Chicken Shawarma \(Garlic\) — 3\.000 KWD\n2\. 1 × Falafel — 0\.300 KWD\n3\. 1 × Cola — 0\.500 KWD\nSubtotal: 3\.800 KWD\nDelivery fee: 1\.000 KWD \(Salmiya\)\nTotal: 4\.800 KWD$/);
});

test('the total before the area is known: the subtotal and the question for the area, then the full total', async () => {
  start({ orderType: 'DELIVERY', cart: [{ menuItemId: 'item-cola', quantity: 4, optionIds: [] }] });
  modelTurns.push(turn('en', 'ok', { action: 'show_total' }));
  await handleInbound({ phone: PHONE, text: 'how much altogether' });
  assert.match(last().text, /Subtotal: 2\.000 KWD\n\nThe delivery fee depends on your area\. Which area are you in\? Then I will give you the full total with delivery\.$/);

  modelTurns.push(turn('en', 'Salmiya, great.', { customer: { ...turn().customer, area: 'Salmiya' } }));
  await handleInbound({ phone: PHONE, text: 'Salmiya' });
  modelTurns.push(turn('en', 'ok', { action: 'show_total' }));
  await handleInbound({ phone: PHONE, text: 'so the total?' });
  assert.match(last().text, /Delivery fee: 1\.000 KWD \(Salmiya\)\nTotal: 3\.000 KWD$/);
});

test('a price the model writes that the menu does not give is replaced by the real one; a right one stays', async () => {
  start();
  modelTurns.push(turn('en', 'Our shawarma is great. The Chicken Shawarma is 2.000 KWD.'));
  await handleInbound({ phone: PHONE, text: 'tell me about the shawarma' });
  assert.equal(last().text, 'Our shawarma is great.\n\nChicken Shawarma: 1.500 KWD');

  modelTurns.push(turn('en', 'The Chicken Shawarma is 1.500 dinars.'));
  await handleInbound({ phone: PHONE, text: 'and the shawarma again?' });
  assert.equal(last().text, 'The Chicken Shawarma is 1.500 dinars.');
});

test('amounts are read from text in English, Arabic and fils; only menu-made amounts pass', () => {
  assert.deepEqual(amountsIn('It is 3.800 KWD, or 250 fils, ٤٫٨٠٠ د.ك, 2 shawarma at 5:00'), [3.8, 0.25, 4.8]);
  const catalogue = buildCatalogue(menu);
  assert.equal(withoutWrongPrices('Twenty falafel come to 6.000 KWD. The total is 4.800 KWD.', catalogue, { order: [4.8] }).removed, false);
  assert.equal(withoutWrongPrices('Falafel costs 0.250 KWD.', catalogue, { order: [4.8] }).removed, true);
  assert.equal(withoutWrongPrices('It is only 2.000 KWD.', catalogue, { order: [4.8] }).removed, true);
  assert.ok(asksPrice('how much is 20 falafel') && asksPrice('كم سعر الشاورما') && asksPrice('بكم الفلافل'));
  assert.ok(!asksPrice('I want 2 shawarma') && !asksPrice('ابي شاورما'));
  assert.ok(asksTotal('total with delivery?') && asksTotal('كم الحساب') && asksTotal('المجموع مع التوصيل'));
});

// 2. Opening hours and the time asked for

test('a closed branch is said before the order is taken, with when it opens; the order is kept and sent at opening', async () => {
  mock.timers.enable({ apis: ['Date'], now: TEN_AM });
  branches = [EVENING];
  zones = [];
  start({ orderType: 'PICKUP', pickupLocationId: 'b-east' });
  modelTurns.push(turn('en', 'Five colas, added.', { add: [{ item: 3, quantity: 5, options: [] }] }));
  await handleInbound({ phone: PHONE, text: '5 cola' });
  const closed = last();
  assert.match(closed.text, /We are closed right now and open again today at 17:00\. I can keep your order and send it to you to confirm as soon as we open\./);
  assert.deepEqual(buttonIds(closed), ['schedule:open', 'schedule:no']);
  assert.equal(sessions.get(PHONE).cart.length, 1, 'the order is kept');

  // Said once: the next item does not repeat it.
  modelTurns.push(turn('en', 'And a falafel.', { add: [{ item: 2, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'and a falafel' });
  assert.doesNotMatch(last().text, /closed/);

  await handleInbound({ phone: PHONE, replyId: 'schedule:open', text: 'Send at opening' });
  assert.equal(last().text, 'Done: your order is kept, and I will send it to you to confirm today at 17:00. Nothing is placed before you confirm.');
  assert.equal(sessions.get(PHONE).scheduled.at, Date.UTC(2026, 11, 23, 14, 0));

  // Before opening nothing is sent; at opening the summary comes with its Confirm button. Nothing is placed.
  const before = sentMessages(calls).length;
  await scheduledOnce({ now: Date.UTC(2026, 11, 23, 13, 0) });
  assert.equal(sentMessages(calls).length, before);
  mock.timers.setTime(Date.UTC(2026, 11, 23, 14, 5));
  await scheduledOnce({ now: Date.now() });
  const due = last();
  assert.match(due.text, /^We are open now! Here is the order you asked me to keep:\n\nPlease check your order:/);
  assert.match(due.text, /Pickup from our East branch/);
  assert.deepEqual(buttonIds(due), [confirmId(PHONE), `order:change:${sessions.get(PHONE).review.id}`]);
  assert.equal(created.length, 0);
});

test('a branch the website gives no hours for uses STORE_HOURS', async () => {
  mock.timers.enable({ apis: ['Date'], now: TEN_AM });
  config.storeHours = 'Sun-Sat 17:00-23:00';
  branches = [{ ...ALL_DAY, hours: [] }];
  zones = [];
  start({ orderType: 'PICKUP', pickupLocationId: 'b-west' });
  modelTurns.push(turn('en', 'Added.', { add: [{ item: 3, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'a cola' });
  assert.match(last().text, /We are closed right now and open again today at 17:00/);
});

test('"at 9 pm" is kept, shown in the summary and sent first in the order note', async () => {
  mock.timers.enable({ apis: ['Date'], now: TEN_AM });
  start({
    orderType: 'DELIVERY',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    customer: { area: 'Salmiya', block: '4', street: '2', building: '7', notes: 'ring the bell' },
  });
  modelTurns.push(turn('en', 'Sure.', { requestedTime: '21:00' }));
  await handleInbound({ phone: PHONE, text: 'deliver it at 9 pm please' });
  assert.match(last().text, /Noted: you want it today at 21:00\./);
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'that is all' });
  assert.match(last().text, /Requested time: today at 21:00\nNotes: ring the bell/);
  await handleInbound({ phone: PHONE, replyId: confirmId(PHONE), text: 'Confirm order' });
  assert.equal(created.length, 1);
  assert.equal(created[0].notes, 'REQUESTED TIME: 21:00 (2026-12-23) | ring the bell');
});

test('a time when the branch is closed is not taken', async () => {
  mock.timers.enable({ apis: ['Date'], now: TEN_AM });
  branches = [EVENING];
  zones = [];
  start({ orderType: 'PICKUP', pickupLocationId: 'b-east', closedNotice: 'branch:b-east' });
  modelTurns.push(turn('en', 'Sure.', { requestedTime: '03:00' }));
  await handleInbound({ phone: PHONE, text: 'at 3 am' });
  assert.match(last().text, /We are closed at 03:00; we open tomorrow at 17:00\. Please choose a time when we are open\./);
  assert.equal(sessions.get(PHONE).requestedTime, null);
});

// 3. Nothing asked twice

test('an area said yes to is not asked about again when the model writes it another way', async () => {
  start({ orderType: 'DELIVERY', cart: [{ menuItemId: 'item-cola', quantity: 4, optionIds: [] }] });
  const area = (name, extra = {}) => ({ customer: { ...turn().customer, area: name, ...extra } });
  modelTurns.push(turn('en', 'Thanks!', area('Salmiya')));
  await handleInbound({ phone: PHONE, text: 'I live in salmia' });
  assert.match(last().text, /Just to check, is your area \*Salmiya\*\?/);

  modelTurns.push(turn('en', 'Great, Salmiya it is.'));
  await handleInbound({ phone: PHONE, text: 'yes' });
  assert.equal(sessions.get(PHONE).customer.area, 'Salmiya');

  // The live case: the area came back in other letters and the customer was asked to confirm it a second time.
  modelTurns.push(turn('en', 'Got it.', area('salmiya', { block: '4', street: '2', building: '7' })));
  await handleInbound({ phone: PHONE, text: 'block 4 street 2 house 7 in salmia' });
  assert.doesNotMatch(last().text, /Just to check/);
  assert.equal(sessions.get(PHONE).areaCheck, null);
});

test('a problem already described is not asked for again', async () => {
  start({ lastOrderNumber: 'MD-1999' });
  modelTurns.push(turn('en', 'So sorry!', { action: 'complaint', complaint: 'The food came cold and the fries were missing' }));
  await handleInbound({ phone: PHONE, text: 'my order came cold and the fries were missing' });
  const ref = sessions.get(PHONE).lastComplaint.ref;
  assert.match(last().text, new RegExp(ref));

  // Asked again what went wrong: the reference instead of "please describe the problem".
  modelTurns.push(turn('en', 'Could you describe what went wrong?', { action: 'complaint', complaint: null }));
  await handleInbound({ phone: PHONE, text: 'so what about my problem' });
  assert.equal(last().text, `Your complaint is already with our team under reference ${ref}. If something else went wrong, tell me what happened.`);
  assert.ok(!sessions.get(PHONE).complaint, 'no "describe the problem" step is opened');

  // The model's own "what happened?" is left out too.
  modelTurns.push(turn('en', 'I am sorry. What happened with your order?'));
  await handleInbound({ phone: PHONE, text: 'any news' });
  assert.equal(last().text, 'I am sorry.');
});

test('the address already given is not asked for again', async () => {
  start({ orderType: 'DELIVERY', cart: [{ menuItemId: 'item-cola', quantity: 4, optionIds: [] }], customer: { area: 'Salmiya', block: '4', street: '2', building: '7' } });
  modelTurns.push(turn('en', 'Sure thing. Which area are you in? And your block number?'));
  await handleInbound({ phone: PHONE, text: 'can you deliver it' });
  assert.equal(last().text, 'Sure thing.');
});
