// "Order again" for returning customers: the last order this service placed for a number is rebuilt from today's
// menu and prices, what can no longer be ordered is named, last time's address or branch is asked about, and the
// normal summary with Confirm / Change follows. Nothing is placed without the customer's yes.
// Every phone number, name, address and order here is made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { menu as baseMenu, settings as baseSettings, mockFetch, sentMessages, sentTexts, confirmId, checkouts } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import { handleInbound } from '../src/flow.js';
import { ACTIONS } from '../src/agent.js';
import { config } from '../src/config.js';

const PHONE = '96550004444';

const turn = (lang, reply, extra = {}) => ({
  lang,
  reply,
  add: [],
  remove: [],
  photos: [],
  pickupBranch: null,
  locationBranch: null,
  customer: { name: null, phone: null, area: null, block: null, street: null, building: null, notes: null },
  orderType: null,
  paymentMethod: null,
  promoCode: null,
  action: 'none',
  complaint: null,
  ...extra,
});

const allWeek = (entry) => Array.from({ length: 7 }, (_, day) => ({ day, ...entry }));
const BRANCH_A = { id: 'b-north', nameEn: 'North', nameAr: 'الشمال', addressEn: 'Block 1, Street 2', hours: allWeek({ open: '00:00', close: '00:00', closed: false }), prepMinutes: 20, isActive: true };
const BRANCH_B = { ...BRANCH_A, id: 'b-south', nameEn: 'South', nameAr: 'الجنوب' };
const ZONE = { id: 'z-salmiya', nameEn: 'Salmiya', nameAr: 'السالمية', branchId: 'b-north', deliveryFee: 0.75, minimumOrder: 2, etaMinutes: 35, isActive: true, branch: { id: 'b-north', nameEn: 'North', openNow: true, nextOpen: null } };

/** The last order as the bot keeps it (sessions.lastOrder): two shawarmas with garlic and cheese and a cola, delivered. */
const lastOrder = (extra = {}) => ({
  id: 'order-9',
  orderNumber: 'MD-0009',
  placedAt: Date.now(),
  lines: [
    {
      menuItemId: 'item-shawarma',
      quantity: 2,
      optionIds: ['opt-garlic', 'opt-cheese'],
      nameEn: 'Chicken Shawarma',
      nameAr: 'شاورما دجاج',
      options: [
        { id: 'opt-garlic', nameEn: 'Garlic', nameAr: 'ثوم' },
        { id: 'opt-cheese', nameEn: 'Extra cheese', nameAr: 'جبن إضافي' },
      ],
    },
    { menuItemId: 'item-cola', quantity: 1, optionIds: [], nameEn: 'Cola', nameAr: 'كولا', options: [] },
  ],
  orderType: 'DELIVERY',
  branchId: null,
  address: { area: 'Salmiya', block: '4', street: '12', building: '7' },
  pin: null,
  ...extra,
});

let menu;
let settings;
let branches;
let zones;
let calls;
let modelTurns;
let prompts;
let created;

beforeEach(() => {
  sessions.clearAll();
  checkouts.clearAll();
  orders.clearAll();
  mdawra.clearCache();
  menu = structuredClone(baseMenu);
  // One way to pay (cash; online payment is off on the website), so the summary does not wait for that choice.
  config.payment.provider = 'website';
  settings = { ...baseSettings, paymentMethods: 'CASH', onlinePayment: 'false' };
  branches = [];
  zones = [ZONE];
  modelTurns = [];
  prompts = [];
  created = [];
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: settings }),
    'GET /pickup-locations': () => ({ json: branches }),
    'GET /zones': () => ({ json: zones }),
    'POST /orders': (_url, init) => {
      const payload = JSON.parse(init.body);
      created.push(payload);
      return { json: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: checkouts.list()[0].terms.total.toFixed(3), orderType: payload.orderType, paymentMethod: payload.paymentMethod, items: [] } };
    },
    'POST /chat/completions': (_url, init) => {
      prompts.push(JSON.parse(init.body));
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
    'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
  });
});

/** A returning customer: greeted before, their name known, and (unless told otherwise) a last order kept. */
const returning = (extra = {}) => {
  const session = sessions.get(PHONE);
  Object.assign(session, { greeted: true, lang: 'en', lastOrderId: 'order-9', lastOrderNumber: 'MD-0009', lastOrder: lastOrder(), ...extra });
  session.customer = { ...session.customer, name: 'Test Customer', area: 'Salmiya', block: '4', street: '12', building: '7' };
  return session;
};

const last = () => sentMessages(calls).at(-1);
const buttonIds = (message) => message.body.interactive.action.buttons.map((b) => b.reply.id);

test('a placed order is kept with its lines, options, address and pin for "Order again", also after a quiet spell', async () => {
  const session = sessions.get(PHONE);
  Object.assign(session, {
    greeted: true,
    lang: 'en',
    orderType: 'DELIVERY',
    cart: [
      { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic', 'opt-cheese'] },
      { menuItemId: 'item-cola', quantity: 1, optionIds: [] },
    ],
    location: { lat: 29.33, lng: 48.07 },
  });
  session.customer = { ...session.customer, name: 'Test Customer', area: 'Salmiya', block: '4', street: '12', building: '7' };
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'that is all' });
  await handleInbound({ phone: PHONE, replyId: confirmId(PHONE), text: 'Confirm order' });
  assert.equal(created.length, 1);

  const kept = sessions.get(PHONE).lastOrder;
  assert.equal(kept.id, 'order-1');
  assert.equal(kept.orderNumber, 'MD-1001');
  assert.equal(kept.orderType, 'DELIVERY');
  assert.deepEqual(kept.address, { area: 'Salmiya', block: '4', street: '12', building: '7' });
  assert.deepEqual(kept.pin, { lat: 29.33, lng: 48.07 });
  assert.deepEqual(
    kept.lines.map((l) => [l.menuItemId, l.quantity, l.optionIds, l.nameEn, l.nameAr, l.options.map((o) => o.nameAr)]),
    [
      ['item-shawarma', 2, ['opt-garlic', 'opt-cheese'], 'Chicken Shawarma', 'شاورما دجاج', ['ثوم', 'جبن إضافي']],
      ['item-cola', 1, [], 'Cola', 'كولا', []],
    ],
  );

  // A conversation that went quiet keeps who the customer is and their last order.
  sessions.peek(PHONE).updatedAt = 0;
  assert.equal(sessions.get(PHONE).lastOrder.orderNumber, 'MD-1001');
});

test('"same as last time" rebuilds the cart at today\'s prices and asks about last time\'s address; nothing is placed', async () => {
  returning();
  // The shawarma costs more since last time: today's price is the one shown.
  menu[0].items[0].price = '1.750';
  await handleInbound({ phone: PHONE, text: 'same as last time' });

  assert.equal(prompts.length, 0, 'the model is not asked');
  const session = sessions.get(PHONE);
  assert.deepEqual(session.cart, [
    { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic', 'opt-cheese'] },
    { menuItemId: 'item-cola', quantity: 1, optionIds: [] },
  ]);
  // Last time's address is not in the order until the customer says so.
  assert.equal(session.customer.area, null);
  assert.equal(session.orderType, null);
  assert.equal(session.review, null);

  const asked = last();
  assert.match(asked.text, /Here is your last order MD-0009 again, at today's prices\. Nothing is placed until you confirm/);
  assert.match(asked.text, /2 × Chicken Shawarma \(Garlic, Extra cheese\) — 4\.000 KWD/);
  assert.match(asked.text, /Subtotal: 4\.500 KWD/);
  assert.match(asked.text, /Last time it went to: Area Salmiya, Block 4, Street 12, Building 7\.\nDeliver to the same address\?/);
  // No branches to pick up from: no "Pickup instead".
  assert.deepEqual(buttonIds(asked), ['again:same:order-9', 'again:delivery']);
  assert.equal(created.length, 0);

  // "Same address": the normal summary, with the area's delivery fee in the total.
  await handleInbound({ phone: PHONE, replyId: 'again:same:order-9', text: 'Same address' });
  const summary = last();
  assert.match(summary.text, /Please check your order:/);
  assert.match(summary.text, /Delivery fee: 0\.750 KWD\nDeliver to: Area Salmiya, Block 4, Street 12, Building 7/);
  assert.match(summary.text, /5\.250 KWD/);
  assert.deepEqual(buttonIds(summary), [confirmId(PHONE), `order:change:${sessions.get(PHONE).review.id}`]);
  assert.equal(created.length, 0, 'still nothing placed before the yes');

  await handleInbound({ phone: PHONE, replyId: confirmId(PHONE), text: 'Confirm order' });
  assert.equal(created.length, 1);
  assert.equal(created[0].area, 'Salmiya');
  assert.equal(created[0].building, '7');
  assert.equal(created[0].expectedTotal, 5.25);
  assert.deepEqual(created[0].items, [
    { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic', 'opt-cheese'] },
    { menuItemId: 'item-cola', quantity: 1, optionIds: [] },
  ]);
});

test('what can no longer be ordered is left out and named: sold out, off the menu, hidden on WhatsApp, a lost option or choice', async () => {
  menu[1].items[0].isOutOfStock = true;
  // Extra cheese and tahini are no longer offered on the shawarma.
  menu[0].items[0].options = menu[0].items[0].options.filter((o) => !['opt-cheese', 'opt-tahini'].includes(o.id));
  // A category the restaurant does not sell on WhatsApp (MENU_HIDDEN_CATEGORIES, ice cream by default).
  menu.push({ id: 'cat-ice', slug: 'ice-cream-modawrah', nameEn: 'Ice Cream', items: [{ id: 'item-ice', nameEn: 'Vanilla Cup', price: '0.750', options: [] }] });
  const order = lastOrder();
  order.lines.push(
    { menuItemId: 'item-shawarma', quantity: 1, optionIds: ['opt-tahini'], nameEn: 'Chicken Shawarma', nameAr: 'شاورما دجاج', options: [{ id: 'opt-tahini', nameEn: 'Tahini', nameAr: 'طحينة' }] },
    { menuItemId: 'item-fries', quantity: 1, optionIds: [], nameEn: 'Loaded Fries', nameAr: 'بطاطس محملة', options: [] },
    { menuItemId: 'item-ice', quantity: 1, optionIds: [], nameEn: 'Vanilla Cup', nameAr: null, options: [] },
  );
  returning({ lastOrder: order });
  await handleInbound({ phone: PHONE, text: 'repeat my order' });

  assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }]);
  const text = last().text;
  assert.match(text, /Sold out right now, so left out: Cola\./);
  assert.match(text, /No longer on our menu, so left out: Loaded Fries, Vanilla Cup\./);
  assert.match(text, /Left out because the option you had is no longer offered: Chicken Shawarma\./);
  assert.match(text, /No longer offered, so taken off: Extra cheese on Chicken Shawarma\./);
  assert.match(text, /2 × Chicken Shawarma \(Garlic\) — 3\.000 KWD/);
  assert.equal(created.length, 0);
});

test('nothing of the last order can be ordered: one line, the menu, and an empty cart', async () => {
  menu[1].items[0].isOutOfStock = true;
  returning({ lastOrder: lastOrder({ lines: [lastOrder().lines[1]] }) });
  await handleInbound({ phone: PHONE, text: 'order again' });
  assert.deepEqual(sessions.get(PHONE).cart, []);
  assert.ok(sentTexts(calls)[0].text.startsWith('None of the items from your last order MD-0009 can be ordered right now (Cola). Here is our menu:\n\n'));
  assert.equal(sentMessages(calls).at(-1).body.type, 'interactive', 'the menu with its category list follows');
});

test('no past order: one line and the menu, in English and in Arabic', async () => {
  sessions.get(PHONE).greeted = true;
  sessions.get(PHONE).lang = 'en';
  await handleInbound({ phone: PHONE, text: 'same as last time' });
  assert.ok(sentTexts(calls)[0].text.startsWith("I can't find a past order from this number to repeat. Here is our menu:\n\n"));
  assert.equal(prompts.length, 0);

  // An order from before the bot kept the lines: it is named, never guessed at.
  sessions.clearAll();
  calls.length = 0;
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar', lastOrderId: 'order-5', lastOrderNumber: 'MD-0005' });
  await handleInbound({ phone: PHONE, text: 'نفس الطلب' });
  assert.ok(sentTexts(calls)[0].text.startsWith('ما عندي أصناف آخر طلب لك MD-0005 محفوظة، فما أقدر أكرره. هذا المنيو:'));
  assert.deepEqual(sessions.get(PHONE).cart, []);
});

for (const phrase of ['نفس الطلب', 'نفس طلبي السابق', 'نفس المرة الماضية', 'ابي نفس الطلب لو سمحت']) {
  test(`"${phrase}" brings the last order back in Arabic without asking the model`, async () => {
    returning({ lang: 'en' });
    await handleInbound({ phone: PHONE, text: phrase });
    assert.equal(prompts.length, 0);
    const session = sessions.get(PHONE);
    assert.equal(session.lang, 'ar');
    assert.equal(session.cart.length, 2);
    const asked = last();
    assert.match(asked.text, /هذا آخر طلب لك MD-0009 مرة ثانية، بأسعار اليوم/);
    assert.match(asked.text, /المرة الماضية وصلناه على: منطقة السالمية، قطعة 4، شارع 12، مبنى 7\.\nنوصله على نفس العنوان؟/);
    assert.deepEqual(asked.body.interactive.action.buttons.map((b) => b.reply.title), ['نفس العنوان', 'عنوان ثاني']);
  });
}

test('a typed yes takes last time\'s address; a typed no asks for a new one', async () => {
  returning();
  await handleInbound({ phone: PHONE, text: 'same as last time' });
  await handleInbound({ phone: PHONE, text: 'yes' });
  assert.equal(prompts.length, 0);
  assert.equal(sessions.get(PHONE).customer.area, 'Salmiya');
  assert.ok(sessions.get(PHONE).review, 'the summary is waiting for its own yes');
  assert.match(last().text, /Please check your order:/);
  assert.equal(created.length, 0);

  sessions.clearAll();
  returning();
  await handleInbound({ phone: PHONE, text: 'same as last time' });
  await handleInbound({ phone: PHONE, text: 'no' });
  const session = sessions.get(PHONE);
  assert.equal(session.orderType, 'DELIVERY');
  assert.equal(session.customer.area, null);
  assert.equal(session.review, null);
  assert.equal(session.cart.length, 2, 'the items stay');
  assert.equal(created.length, 0);
});

test('"Another address" asks for the address; "Pickup instead" lists the branches', async () => {
  branches = [BRANCH_A, BRANCH_B];
  returning();
  await handleInbound({ phone: PHONE, text: 'same as last time' });
  assert.deepEqual(buttonIds(last()), ['again:same:order-9', 'again:delivery', 'again:pickup']);
  await handleInbound({ phone: PHONE, replyId: 'again:delivery', text: 'Another address' });
  assert.equal(sessions.get(PHONE).orderType, 'DELIVERY');
  assert.equal(sessions.get(PHONE).customer.block, null);
  assert.equal(sessions.get(PHONE).review, null);

  await handleInbound({ phone: PHONE, replyId: 'again:pickup', text: 'Pickup instead' });
  const rows = last().body.interactive.action.sections[0].rows.map((r) => r.id);
  assert.deepEqual(rows, ['branch:b-north', 'branch:b-south']);
});

test('a pickup order: last time\'s branch is offered, and "Same branch" brings the summary for pickup there', async () => {
  branches = [BRANCH_A, BRANCH_B];
  returning({ lastOrder: lastOrder({ orderType: 'PICKUP', branchId: 'b-south', address: null }) });
  await handleInbound({ phone: PHONE, text: 'same as last time' });
  const asked = last();
  assert.match(asked.text, /Last time you picked it up from our South branch\.\nPick it up there again\?/);
  assert.deepEqual(buttonIds(asked), ['again:same:order-9', 'again:pickup', 'again:delivery']);
  assert.equal(sessions.get(PHONE).pickupLocationId, null);

  await handleInbound({ phone: PHONE, replyId: 'again:same:order-9', text: 'Same branch' });
  assert.equal(sessions.get(PHONE).pickupLocationId, 'b-south');
  assert.match(last().text, /Pickup from our South branch/);
  assert.match(last().text, /4\.000 KWD/);
  assert.equal(created.length, 0);
});

test('a "Same address" button from an earlier question uses nothing from last time', async () => {
  returning();
  await handleInbound({ phone: PHONE, text: 'same as last time' });
  await handleInbound({ phone: PHONE, replyId: 'again:same:order-8', text: 'Same address' });
  assert.equal(sessions.get(PHONE).customer.area, null);
  assert.equal(sessions.get(PHONE).review, null);
});

test('the main menu has "Order again" only for a customer with a last order', async () => {
  sessions.get(PHONE).lang = 'en';
  await handleInbound({ phone: PHONE, text: 'hi' });
  const rowsOf = (message) => message.body.interactive.action.sections[0].rows;
  assert.ok(!rowsOf(last()).some((r) => r.id === 'menu:again'));

  sessions.clearAll();
  returning();
  await handleInbound({ phone: PHONE, text: 'hi' });
  const rows = rowsOf(last());
  assert.equal(rows[1].id, 'menu:again');
  assert.equal(rows[1].title, 'Order again');
  assert.equal(rows[1].description, 'Repeat your last order MD-0009');

  await handleInbound({ phone: PHONE, replyId: 'menu:again', text: 'Order again' });
  assert.match(last().text, /Here is your last order MD-0009 again/);
});

test('the model\'s "order_again" action: the system rebuilds the order, the model\'s items and words are not used', async () => {
  returning();
  modelTurns.push(turn('en', 'Sure! Your last order was 3 colas, adding them now.', { action: 'order_again', add: [{ item: 2, quantity: 3, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'could you do what I had last time, I am really hungry' });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].messages[0].content, /ORDER AGAIN: .*set action "order_again"/);
  assert.ok(ACTIONS.includes('order_again'));
  assert.deepEqual(sessions.get(PHONE).cart.map((l) => [l.menuItemId, l.quantity]), [['item-shawarma', 2], ['item-cola', 1]]);
  assert.doesNotMatch(last().text, /3 colas/);
  assert.match(last().text, /Here is your last order MD-0009 again/);
});

test('Arabic "نفس الطلب": the last order and its summary name each item first, in د.ك, read right to left', async () => {
  const RLM = '\u200F';
  const raw = () => {
    const body = sentMessages(calls).at(-1).body;
    return body.text?.body ?? body.interactive?.body?.text;
  };
  returning({ lang: 'ar' });
  await handleInbound({ phone: PHONE, text: 'نفس الطلب' });
  const asked = raw();
  assert.doesNotMatch(asked, /KWD/);
  assert.match(asked, new RegExp(`${RLM}1\\. شاورما دجاج \\(ثوم، جبن إضافي\\) × 2 — 3\\.500\u00A0د\\.ك\\n${RLM}2\\. كولا × 1 — 0\\.500\u00A0د\\.ك\\n${RLM}المجموع: 4\\.000\u00A0د\\.ك`));

  await handleInbound({ phone: PHONE, replyId: 'again:same:order-9', text: 'نفس العنوان' });
  const summary = raw();
  assert.doesNotMatch(summary, /KWD/);
  assert.match(summary, new RegExp(`${RLM}رسوم التوصيل: 0\\.750\u00A0د\\.ك\\n`));
  assert.match(summary, new RegExp(`${RLM}الإجمالي: 4\\.750\u00A0د\\.ك`));
  for (const line of summary.split('\n').filter((l) => /\d/.test(l))) assert.ok(line.startsWith(RLM), line);
  assert.equal(created.length, 0);
});
