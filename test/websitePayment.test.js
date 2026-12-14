// PAYMENT_PROVIDER=website: the restaurant's website takes the payment on its own page (Tap), the way its
// checkout does. The order waits there, unseen by the kitchen, until it is paid; nothing falls back to cash.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { menu, settings as baseSettings, mockFetch, sentTexts, sentMessages, confirmId, changeId, checkouts } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import { handleInbound } from '../src/flow.js';
import { allowedPaymentMethods } from '../src/agent.js';
import { config } from '../src/config.js';
import { app } from '../src/app.js';

config.payment.provider = 'website';

const PHONE = '96550001111';
const KITCHEN = '96599990000';
const PAY_PAGE = 'https://pay.gateway.test/charge/abc';

const turn = (lang, reply, extra = {}) => ({
  lang,
  reply,
  add: [],
  remove: [],
  photos: [],
  pickupBranch: null,
  customer: { name: null, area: null, block: null, street: null, building: null, notes: null },
  orderType: null,
  paymentMethod: null,
  action: 'none',
  complaint: null,
  ...extra,
});

let settings;
let modelTurns = [];
let prompts = [];
let createdOrders = [];
let orderAnswer;
let orderStatus = 'PENDING';
let calls;

beforeEach(() => {
  sessions.clearAll();
  checkouts.clearAll();
  orders.clearAll();
  mdawra.clearCache();
  modelTurns = [];
  prompts = [];
  createdOrders = [];
  orderStatus = 'PENDING';
  // A restaurant that is paid online only, like the live one: no cash, no card machine.
  settings = { ...baseSettings, paymentMethods: 'KNET,APPLE_PAY', onlinePayment: 'true', pickupEnabled: 'false' };
  orderAnswer = (payload) => ({
    json: {
      id: 'order-1',
      orderNumber: 'MD-1001',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      paymentUrl: PAY_PAGE,
      total: '4.000',
      orderType: payload.orderType,
      paymentMethod: payload.paymentMethod,
      customerName: payload.customerName,
      customerPhone: payload.customerPhone,
      address: payload.address,
      items: [{ nameEn: 'Chicken Shawarma', quantity: 2, customizations: [{ nameEn: 'Garlic' }] }],
    },
  });
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: settings }),
    'GET /pickup-locations': () => ({ json: [] }),
    'GET /zones': () => ({ json: [] }),
    'POST /orders': (_url, init) => {
      const payload = JSON.parse(init.body);
      createdOrders.push(payload);
      return orderAnswer(payload);
    },
    'GET /orders/track/order-1': () => ({ json: { id: 'order-1', orderNumber: 'MD-1001', status: orderStatus, orderType: 'DELIVERY' } }),
    'POST /chat/completions': (_url, init) => {
      prompts.push(JSON.parse(init.body));
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
    'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
  });
});

const toCustomer = () => sentTexts(calls).filter((m) => m.to === PHONE);
const toKitchen = () => sentTexts(calls).filter((m) => m.to === KITCHEN);

/** Takes the order as far as the review: two shawarmas, delivery, name and address. */
const orderUpToReview = async (lastTurn = {}) => {
  modelTurns.push(
    turn('en', 'Added two garlic shawarmas. What is your name and address?', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }),
    turn('en', 'Thanks Sara.', { customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null }, action: 'place_order', ...lastTurn }),
  );
  await handleInbound({ phone: PHONE, text: 'two chicken shawarma with garlic' });
  await handleInbound({ phone: PHONE, text: 'Sara, Salmiya block 4 street 5 building 12' });
};

test('what a restaurant paid through its website offers: only what it has switched on', () => {
  assert.deepEqual(allowedPaymentMethods({ paymentMethods: 'KNET,APPLE_PAY' }, true, true), ['ONLINE']);
  assert.deepEqual(allowedPaymentMethods({ paymentMethods: 'KNET,CARD,CASH' }, true, true), ['ONLINE', 'CASH']);
  // No payment page: only what can be paid at the door, and nothing at all for an online-only restaurant.
  assert.deepEqual(allowedPaymentMethods({ paymentMethods: 'CASH,CARD' }, false, true), ['CASH', 'CARD']);
  assert.deepEqual(allowedPaymentMethods({ paymentMethods: 'KNET,APPLE_PAY' }, false, true), []);
});

test('online-only restaurant: payment is not asked, cash is never taken, and the website\'s own payment page is sent', async () => {
  // The model tries to record cash; the restaurant does not take it.
  await orderUpToReview({ paymentMethod: 'CASH' });

  const system = prompts[0].messages[0].content;
  assert.match(system, /Payment: ONLINE only/);
  assert.match(system, /never offer cash or card on delivery/);

  const review = sentMessages(calls).filter((m) => m.to === PHONE).at(-1);
  assert.match(review.text, /Payment: payment link \(KNET or Apple Pay\)/);
  assert.deepEqual(review.body.interactive.action.buttons.map((b) => b.reply.id), [confirmId(), changeId()]);
  assert.match(confirmId(), /^order:confirm:[0-9a-f]{16}$/);
  assert.equal(createdOrders.length, 0);

  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  // APPLE_PAY opens the website's payment page with every method (Tap src_all), not the KNET-only page.
  assert.equal(createdOrders[0].paymentMethod, 'APPLE_PAY');
  assert.equal(createdOrders[0].lang, 'en');

  const sent = toCustomer().at(-1).text;
  assert.match(sent, /Order MD-1001 is reserved — total 4\.000 KWD/);
  assert.ok(sent.includes(PAY_PAGE), 'the link is the website\'s payment page');
  // No other gateway is called, and the kitchen hears nothing while the order is unpaid.
  assert.ok(!calls.some((c) => /myfatoorah|payments\/mock/i.test(c.url)));
  assert.equal(toKitchen().length, 0);
  const entry = orders.get('order-1');
  assert.equal(entry.paid, false);
  assert.equal(entry.paymentUrl, PAY_PAGE);
});

test('once the website shows the order paid, the customer is thanked and the kitchen gets the order for the first time', async () => {
  await orderUpToReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });

  // Still unpaid: nothing new is said.
  const before = toCustomer().length;
  await orders.pollOnce();
  assert.equal(toCustomer().length, before);

  orderStatus = 'CONFIRMED';
  await orders.pollOnce();
  const after = toCustomer().slice(before).map((m) => m.text);
  assert.deepEqual(after.length, 1, 'one message, not "paid" and "confirmed" both');
  assert.match(after[0], /Payment received for order MD-1001/);
  assert.equal(toKitchen().length, 1);
  assert.match(toKitchen()[0].text, /New WhatsApp order MD-1001\n2 × Chicken Shawarma \(Garlic\)/);
  assert.match(toKitchen()[0].text, /PAID online/);
  assert.equal(orders.get('order-1').paid, true);

  // Later kitchen statuses reach the customer as usual.
  orderStatus = 'PREPARING';
  await orders.pollOnce();
  assert.match(toCustomer().at(-1).text, /MD-1001/);
  assert.equal(toKitchen().length, 1);
});

test('an order that was never paid: the customer is told it was cancelled, the kitchen never hears of it', async () => {
  await orderUpToReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  orderStatus = 'CANCELLED';
  await orders.pollOnce();
  assert.match(toCustomer().at(-1).text, /Order MD-1001 was not paid, so it was cancelled and nothing was charged/);
  assert.equal(toKitchen().length, 0);
  assert.equal(orders.get('order-1'), null);
});

test('"link" sends the same payment page again', async () => {
  await orderUpToReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  await handleInbound({ phone: PHONE, text: 'send link' });
  assert.ok(toCustomer().at(-1).text.includes(PAY_PAGE));
  assert.equal(createdOrders.length, 1, 'no second order');
});

test('when the website cannot open its payment page, nothing is placed and nothing turns into cash', async () => {
  orderAnswer = () => ({ status: 502, json: { error: 'The payment page could not be opened. Nothing was charged. Please try again.' } });
  await orderUpToReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  // Said by the website itself, so it is certain: nothing was placed, and the summary comes back with new buttons.
  const back = sentMessages(calls).filter((m) => m.to === PHONE).at(-1);
  assert.match(back.text, /^The payment page could not be opened just now, so the order was not placed and nothing was charged\. Here is your order again, to confirm in a moment:\n\nPlease check your order:/);
  assert.deepEqual(back.body.interactive.action.buttons.map((b) => b.reply.id), [confirmId(), changeId()]);
  assert.equal(orders.get('order-1'), null);
  assert.equal(toKitchen().length, 0);
  assert.equal(checkouts.uncertain().length, 0);
  // The order is still in the chat, ready to confirm again.
  assert.equal(sessions.get(PHONE).cart.length, 1);
});

test('an online order answered without a payment page is not confirmed, not cash, and the kitchen gets no order notice', async () => {
  orderAnswer = (payload) => ({
    json: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4.000', orderType: payload.orderType, paymentMethod: payload.paymentMethod, customerName: payload.customerName, customerPhone: payload.customerPhone, address: payload.address, items: [] },
  });
  settings = { ...settings, contactPhone: '+965 22001111' };
  await orderUpToReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(toCustomer().at(-1).text, 'Order MD-1001 was received, but its payment page could not be prepared, so it is not confirmed and nothing was charged. Please call us on +965 22001111 to complete it.');
  const entry = orders.get('order-1');
  assert.equal(entry.paid, false);
  assert.equal(entry.paymentMethod, 'ONLINE', 'never switched to cash or card');
  assert.deepEqual(toKitchen().map((m) => m.text), ['Order MD-1001 (96550001111): online payment was chosen but no payment page could be made. It is NOT paid. Please contact the customer.']);

  // Asking for the link does not invent one, and a status the service does not know is not proof of payment.
  await handleInbound({ phone: PHONE, text: 'send link' });
  assert.match(toCustomer().at(-1).text, /payment page could not be prepared/);
  orderStatus = 'ON_HOLD';
  await orders.pollOnce();
  assert.equal(orders.get('order-1').paid, false);
  assert.equal(toKitchen().length, 1);
});

test('the website saying PAID in its answer is the proof that releases the order to the kitchen', async () => {
  orderAnswer = (payload) => ({
    json: { id: 'order-1', orderNumber: 'MD-1001', status: 'CONFIRMED', paymentStatus: 'PAID', total: '4.000', orderType: payload.orderType, paymentMethod: payload.paymentMethod, customerName: payload.customerName, customerPhone: payload.customerPhone, address: payload.address, items: [{ nameEn: 'Chicken Shawarma', quantity: 2, customizations: [] }] },
  });
  await orderUpToReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.match(toCustomer().at(-1).text, /Order MD-1001 is confirmed/);
  assert.equal(orders.get('order-1').paid, true);
  assert.match(toKitchen()[0].text, /New WhatsApp order MD-1001[\s\S]*PAID online — start preparing\./);
});

test('a mismatched total goes to staff review without sending a payment link or preparation notice', async () => {
  orderAnswer = (payload) => ({
    json: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', paymentStatus: 'PENDING', paymentUrl: PAY_PAGE, total: '4.500', orderType: payload.orderType, paymentMethod: payload.paymentMethod, customerName: payload.customerName, customerPhone: payload.customerPhone, address: payload.address, items: [] },
  });
  const realError = console.error;
  console.error = () => {};
  try {
    await orderUpToReview();
    assert.match(sentMessages(calls).at(-1).text, /\nTotal: 4\.000 KWD\n/);
    await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  } finally {
    console.error = realError;
  }
  const sent = toCustomer().at(-1).text;
  assert.match(sent, /Order MD-1001 needs a price check.*returned 4\.500 KWD, while your summary showed 4\.000 KWD/);
  assert.ok(!sent.includes(PAY_PAGE));
  assert.equal(orders.get('order-1'), null);
  assert.deepEqual(toKitchen().map((m) => m.text), ["Order MD-1001: the website's total is 4.500 KWD, the customer was shown 4.000 KWD. Please check before preparing."]);
});

test('with the restaurant\'s payment page switched off, an online-only restaurant takes no order on WhatsApp', async () => {
  settings = { ...settings, onlinePayment: 'false' };
  await orderUpToReview();
  assert.match(toCustomer().at(-1).text, /cannot take payment on WhatsApp right now/);
  assert.match(prompts[0].messages[0].content, /Payment: none can be taken on WhatsApp right now/);
  assert.equal(createdOrders.length, 0);
});

test('a restaurant that also takes cash: a cash order goes straight to the kitchen', async () => {
  settings = { ...settings, paymentMethods: 'KNET,CASH' };
  orderAnswer = (payload) => ({
    json: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4.000', orderType: payload.orderType, paymentMethod: payload.paymentMethod, customerName: payload.customerName, customerPhone: payload.customerPhone, address: payload.address, items: [] },
  });
  await orderUpToReview({ paymentMethod: 'CASH' });
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders[0].paymentMethod, 'CASH');
  assert.match(toCustomer().at(-1).text, /Order MD-1001 is confirmed/);
  assert.equal(toKitchen().length, 1);
  assert.equal(orders.get('order-1').paid, true);
});

test('the gateway reports to the website, so this service has no payment callback in that mode', async () => {
  const server = app.listen(0);
  try {
    const { port } = server.address();
    // Plain http: fetch is replaced by the test's router.
    const http = await import('node:http');
    const status = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/payments/callback?ref=order-1' }, (res) => resolve(res.statusCode)).on('error', reject);
    });
    assert.equal(status, 404);
    const health = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve(JSON.parse(body)));
      }).on('error', reject);
    });
    assert.equal(health.payment, 'website');
  } finally {
    server.close();
  }
});

test('the method sent to the website opens the payment page with every way to pay where the restaurant takes Apple Pay', async () => {
  const { websiteMethod, onlineWays } = await import('../src/payment.js');
  // The live restaurant: KNET and Apple Pay. APPLE_PAY makes the website open Tap's page with all of the
  // restaurant's methods (src_all); KNET would open the KNET page alone, with no Apple Pay.
  assert.equal(websiteMethod({ paymentMethods: 'KNET,APPLE_PAY' }), 'APPLE_PAY');
  assert.deepEqual(onlineWays({ paymentMethods: 'KNET,APPLE_PAY' }), ['KNET', 'APPLE_PAY']);
  assert.deepEqual(onlineWays({ paymentMethods: 'APPLE_PAY,CARD,KNET,CASH' }), ['KNET', 'CARD', 'APPLE_PAY']);
  // No Apple Pay: the page opens on one method, and only that one is named.
  assert.equal(websiteMethod({ paymentMethods: 'KNET,CARD,CASH' }), 'KNET');
  assert.deepEqual(onlineWays({ paymentMethods: 'KNET,CARD,CASH' }), ['KNET']);
  assert.equal(websiteMethod({ paymentMethods: 'CARD,CASH' }), 'CARD');
  assert.deepEqual(onlineWays({ paymentMethods: 'CARD' }), ['CARD']);
  assert.equal(websiteMethod({}), 'KNET');
  // A gateway called from here (MyFatoorah, mock) keeps its own page and wording.
  config.payment.provider = 'mock';
  try {
    assert.deepEqual(onlineWays({ paymentMethods: 'KNET,APPLE_PAY' }), ['KNET', 'CARD']);
  } finally {
    config.payment.provider = 'website';
  }
});

test('Apple Pay: one order at the reviewed total, the link names KNET and Apple Pay, "link" resends it, the kitchen waits for the payment', async () => {
  await orderUpToReview();
  const review = sentMessages(calls).filter((m) => m.to === PHONE).at(-1).text;
  assert.match(review, /Payment: payment link \(KNET or Apple Pay\)/);
  assert.match(review, /Total: 4\.000 KWD/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.equal(createdOrders[0].paymentMethod, 'APPLE_PAY');
  assert.equal(createdOrders[0].expectedTotal, 4);
  const sent = toCustomer().at(-1).text;
  assert.match(sent, /Pay securely with KNET or Apple Pay here:\n/);
  assert.ok(sent.includes(PAY_PAGE));
  assert.equal(toKitchen().length, 0, 'nothing reaches the kitchen before the payment');

  // Asking for the link again sends the same page: no second order, no second charge.
  modelTurns.push(turn('en', 'Here it is.', { action: 'payment_link' }));
  await handleInbound({ phone: PHONE, text: 'send me the link again' });
  assert.equal(createdOrders.length, 1);
  assert.match(toCustomer().at(-1).text, /Pay securely with KNET or Apple Pay here:\nhttps:\/\/pay\.gateway\.test\/charge\/abc/);
  // A second tap on the old Confirm button places nothing.
  await handleInbound({ phone: PHONE, replyId: `order:confirm:${'0'.repeat(16)}`, text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.equal(toKitchen().length, 0);

  // Paid (whatever way the customer chose on the page): now the kitchen gets it.
  orderStatus = 'CONFIRMED';
  await orders.pollOnce();
  assert.equal(toKitchen().length, 1);
  assert.match(toKitchen()[0].text, /PAID online/);
});

test('Arabic: the summary and the payment link name كي نت and Apple Pay', async () => {
  modelTurns.push(
    turn('ar', 'تم.', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }),
    turn('ar', 'مشكورة سارة.', { customer: { name: 'سارة', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null }, action: 'place_order' }),
  );
  await handleInbound({ phone: PHONE, text: 'ابي ثنين شاورما دجاج ثوم' });
  await handleInbound({ phone: PHONE, text: 'سارة، السالمية قطعة 4 شارع 5 منزل 12' });
  assert.match(sentMessages(calls).filter((m) => m.to === PHONE).at(-1).text, /الدفع: رابط دفع \(كي نت أو Apple Pay\)/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'تأكيد الطلب' });
  assert.equal(createdOrders[0].paymentMethod, 'APPLE_PAY');
  assert.equal(createdOrders[0].lang, 'ar');
  assert.match(toCustomer().at(-1).text, /ادفع بأمان عن طريق كي نت أو Apple Pay من هنا:\n/);
});

test('a restaurant without Apple Pay keeps the KNET page, and the messages do not promise Apple Pay', async () => {
  settings = { ...settings, paymentMethods: 'KNET' };
  await orderUpToReview();
  assert.match(sentMessages(calls).filter((m) => m.to === PHONE).at(-1).text, /Payment: payment link \(KNET\)\n/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders[0].paymentMethod, 'KNET');
  assert.match(toCustomer().at(-1).text, /Pay securely with KNET here:/);
  assert.doesNotMatch(toCustomer().at(-1).text, /Apple Pay/);
});
