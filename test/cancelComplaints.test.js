// "Cancel my order" and complaints, as the client asked (2026-12-23):
// - only the cancel_order action cancels, and only through the website (POST /orders/:id/cancel-unpaid), after the
//   customer's own yes; an order that is paid or with the kitchen is never cancelled here, the team is alerted and
//   helps in this chat; the model never says an order is cancelled; all of it is off until CANCEL_UNPAID_ORDERS;
// - one ticket per problem: more about the same problem goes into the same ticket; a price, hours or status
//   question never makes one; a complaint about an order not delivered yet alerts the team at once.
// Every phone number, name, order and message here is made up.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { menu, settings as baseSettings, mockFetch, bodyOf, sentTexts, sentMessages } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import * as support from '../src/support.js';
import { handleInbound } from '../src/flow.js';
import { config } from '../src/config.js';
import { withoutCancelClaims, plainQuestion, systemPrompt, ACTIONS } from '../src/agent.js';

const PHONE = '96550008888';
const KITCHEN = '96599990000';
const ORDER = '0b7c1d2e-3f40-4a51-8b62-7c83d94e0a15';
const NUMBER = 'TST-0042';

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
let trackAnswer;
let cancelAnswer;

beforeEach(() => {
  sessions.clearAll();
  orders.clearAll();
  support.clearAll();
  mdawra.clearCache();
  config.support.key = '';
  config.cancelUnpaid = false;
  modelTurns = [];
  trackAnswer = () => ({ json: { id: ORDER, orderNumber: NUMBER, status: 'PENDING', orderType: 'DELIVERY', total: '4.500' } });
  cancelAnswer = () => ({ json: { result: 'cancelled', orderId: ORDER, orderNumber: NUMBER, status: 'CANCELLED', paymentStatus: 'FAILED', paid: false } });
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: baseSettings }),
    'GET /pickup-locations': () => ({ json: [] }),
    'GET /zones': () => ({ json: [] }),
    [`GET /orders/track/${ORDER}`]: () => trackAnswer(),
    [`POST /orders/${ORDER}/cancel-unpaid`]: () => cancelAnswer(),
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
  config.support.key = '';
  config.cancelUnpaid = false;
});

const toCustomer = () => sentTexts(calls).filter((m) => m.to === PHONE).map((m) => m.text);
const toKitchen = () => sentTexts(calls).filter((m) => m.to === KITCHEN).map((m) => m.text);
const lastToCustomer = () => sentMessages(calls).filter((m) => m.to === PHONE).at(-1);
const cancelCalls = () => calls.filter((c) => c.method === 'POST' && c.url.includes('/cancel-unpaid'));
const greeted = (lang = 'en') => Object.assign(sessions.get(PHONE), { greeted: true, lang });
const quietly = async (fn) => {
  const realError = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = realError;
  }
};
/** An order of this customer, paid online through the website's payment page and not paid yet (or as given). */
const placed = (extra = {}) => {
  const entry = orders.track({ order: { id: ORDER, orderNumber: NUMBER, orderType: 'DELIVERY', total: '4.500', status: 'PENDING' }, phone: PHONE, lang: 'en', paymentMethod: 'ONLINE', paidThroughWebsite: true, ...extra });
  Object.assign(sessions.get(PHONE), { lastOrderId: ORDER, lastOrderNumber: NUMBER });
  return entry;
};
const askCancel = async (lang = 'en', words = 'cancel my order please') => {
  modelTurns.push(turn(lang, 'Sure, I have cancelled your order.', { action: 'cancel_order' }));
  await handleInbound({ phone: PHONE, text: words });
};

// ---- Cancel ----

test('the cancel_order action is in the schema and the prompt, and the prompt forbids saying "cancelled"', () => {
  assert.ok(ACTIONS.includes('cancel_order'));
  const prompt = systemPrompt({ settings: baseSettings, catalogue: { text: '', items: [] }, session: sessions.get(PHONE), restaurantName: 'Test' });
  assert.match(prompt, /set action "cancel_order"/);
  assert.match(prompt, /Never say an order is cancelled/);
});

test('off by default: "cancel my order" goes to the team as a "talk to our team" request, nothing is cancelled', async () => {
  assert.equal(config.cancelUnpaid, false);
  greeted();
  placed();
  await askCancel();
  assert.equal(cancelCalls().length, 0);
  assert.doesNotMatch(toCustomer().at(-1), /cancell?ed/i, "the model's \"I have cancelled\" is never said");
  assert.match(toKitchen().at(-1), new RegExp(`^Customer ${PHONE} asked for a person: "Wants to cancel order ${NUMBER}: cancel my order please"`));
  assert.ok(orders.get(ORDER), 'still tracked');
});

test('an unpaid order: "Cancel order N?" with buttons tied to it; Yes cancels through the website and tracking stops', async () => {
  config.cancelUnpaid = true;
  config.support.key = 'bot-key-for-tests';
  greeted();
  placed();
  await askCancel();
  const asked = lastToCustomer();
  assert.equal(asked.text, `Do you want to cancel order ${NUMBER}?`);
  assert.deepEqual(asked.body.interactive.action.buttons.map((b) => b.reply), [
    { id: `cancel:yes:${ORDER}`, title: 'Yes, cancel it' },
    { id: `cancel:no:${ORDER}`, title: 'No, keep it' },
  ]);
  assert.equal(cancelCalls().length, 0, 'nothing is cancelled before the yes');
  assert.doesNotMatch(asked.text, /have cancelled/);

  await handleInbound({ phone: PHONE, replyId: `cancel:yes:${ORDER}`, text: 'Yes, cancel it' });
  assert.equal(cancelCalls().length, 1);
  const call = cancelCalls()[0];
  assert.equal(call.init.headers['X-Support-Key'], 'bot-key-for-tests');
  assert.ok(call.init.headers['X-Tenant'] !== undefined);
  assert.deepEqual(bodyOf(call), { phone: PHONE });
  assert.equal(toCustomer().at(-1), `Order ${NUMBER} is cancelled. Please don't use its old payment link. If you already paid by mistake, our team will refund you.`);
  assert.equal(orders.get(ORDER), null, 'no more status messages or payment reminders for it');
  assert.equal(toKitchen().length, 0, 'a plain cancel needs no one');
  assert.ok(support.queued().some((e) => e.kind === 'NOTE' && e.body.includes(`Order ${NUMBER} cancelled`)));
});

test('a typed yes right after the question cancels; a no keeps the order; Arabic', async () => {
  config.cancelUnpaid = true;
  greeted('ar');
  placed({ lang: 'ar' });
  await askCancel('ar', 'أبي ألغي طلبي');
  assert.equal(lastToCustomer().text, `تبي تلغي الطلب ${NUMBER}؟`);
  await handleInbound({ phone: PHONE, text: 'لا' });
  assert.equal(toCustomer().at(-1), `تمام، الطلب ${NUMBER} باقي مثل ما هو.`);
  assert.equal(cancelCalls().length, 0);
  assert.ok(orders.get(ORDER));

  await askCancel('ar', 'لا والله أبي ألغيه');
  await handleInbound({ phone: PHONE, text: 'إي' });
  assert.equal(cancelCalls().length, 1);
  assert.equal(toCustomer().at(-1), `الطلب ${NUMBER} انلغى. لا تستخدم رابط الدفع القديم لو سمحت. إذا دفعت بالغلط، فريقنا بيرجع لك المبلغ.`);
});

test('the kitchen has it: no question and no cancel; an urgent alert, and the team helps in this chat', async () => {
  config.cancelUnpaid = true;
  config.support.key = 'bot-key-for-tests';
  greeted();
  placed();
  trackAnswer = () => ({ json: { id: ORDER, orderNumber: NUMBER, status: 'PREPARING', orderType: 'DELIVERY', total: '4.500' } });
  await askCancel();
  assert.equal(cancelCalls().length, 0);
  assert.equal(toCustomer().at(-1), `Order ${NUMBER} is already with the kitchen, so I cannot cancel it here. I've passed your chat to our team, someone will reply here in this chat.`);
  assert.equal(toKitchen().at(-1), `URGENT: customer ${PHONE} wants to cancel order ${NUMBER}, not done by the bot: the kitchen has it (status PREPARING). Reply in the dashboard Inbox.`);
  assert.ok(support.queued().some((e) => e.kind === 'HANDOFF' && e.orderNumber === NUMBER));
  assert.ok(sessions.get(PHONE).handoff, 'asking again is "the team already knows"');
});

test('the website says it is already paid: not cancelled, urgent alert, the team helps; still tracked', async () => {
  config.cancelUnpaid = true;
  config.support.key = 'bot-key-for-tests';
  greeted();
  placed();
  cancelAnswer = () => ({ json: { result: 'already_paid', orderId: ORDER, orderNumber: NUMBER, status: 'CONFIRMED', paymentStatus: 'PAID', paid: true } });
  await askCancel();
  await handleInbound({ phone: PHONE, replyId: `cancel:yes:${ORDER}`, text: 'Yes, cancel it' });
  assert.equal(toCustomer().at(-1), `Order ${NUMBER} is already paid, so I did not cancel it. I've passed your chat to our team, someone will reply here in this chat.`);
  assert.match(toKitchen().at(-1), /^URGENT: .*it is already paid/);
  assert.ok(orders.get(ORDER), 'still tracked: its status messages carry on');
});

test('a payment that came in for a cancelled order, a refusal, and no answer: never "cancelled" alone, the team is told', async () => {
  config.cancelUnpaid = true;
  greeted();
  placed();
  // Cancelled, but money came in after: the refund is the team's.
  cancelAnswer = () => ({ json: { result: 'cancelled', orderNumber: NUMBER, status: 'CANCELLED', paymentStatus: 'PAID', paid: true } });
  await handleInbound({ phone: PHONE, replyId: `cancel:yes:${ORDER}`, text: 'Yes, cancel it' });
  assert.match(toCustomer().at(-1), new RegExp(`^Order ${NUMBER} is cancelled, but a payment for it reached us, so our team needs to sort out the refund\\.`));
  assert.match(toKitchen().at(-1), /refund is needed/);

  // 409 not_cancellable: an answer, not an error.
  placed();
  cancelAnswer = () => ({ status: 409, json: { result: 'not_cancellable', orderNumber: NUMBER, status: 'PENDING', paymentStatus: 'PENDING', paid: false } });
  await handleInbound({ phone: PHONE, replyId: `cancel:yes:${ORDER}`, text: 'Yes, cancel it' });
  assert.match(toCustomer().at(-1), new RegExp(`^I cannot cancel order ${NUMBER} here\\.`));
  assert.match(toKitchen().at(-1), /would not cancel it \(status PENDING, payment PENDING\)/);
  assert.ok(orders.get(ORDER));

  // The gateway could not be asked (502): the team checks.
  cancelAnswer = () => ({ status: 502, json: { error: 'The payment could not be checked', details: { code: 'PAYMENT_CHECK_FAILED' } } });
  await quietly(() => handleInbound({ phone: PHONE, replyId: `cancel:yes:${ORDER}`, text: 'Yes, cancel it' }));
  assert.match(toCustomer().at(-1), new RegExp(`^I could not cancel order ${NUMBER} just now, so our team will check it\\.`));
  assert.match(toKitchen().at(-1), /502 PAYMENT_CHECK_FAILED/);
  assert.ok(orders.get(ORDER));
});

test('a cash order is never offered the cancel; one already cancelled is said so; no order at all', async () => {
  config.cancelUnpaid = true;
  greeted();
  placed({ paymentMethod: 'CASH', paidThroughWebsite: false });
  await askCancel();
  assert.match(toCustomer().at(-1), new RegExp(`^I cannot cancel order ${NUMBER} here\\.`));
  assert.match(toKitchen().at(-1), /paid cash on delivery/);
  assert.equal(cancelCalls().length, 0);

  trackAnswer = () => ({ json: { id: ORDER, orderNumber: NUMBER, status: 'CANCELLED' } });
  await askCancel();
  assert.equal(toCustomer().at(-1), `Order ${NUMBER} is already cancelled.`);
  assert.equal(orders.get(ORDER), null);

  sessions.clearAll();
  greeted();
  await askCancel();
  assert.equal(toCustomer().at(-1), 'I cannot find an order of yours to cancel. If you mean the items in your cart, say "clear my cart".');
});

test('a button for an order of another customer cancels nothing', async () => {
  config.cancelUnpaid = true;
  orders.track({ order: { id: ORDER, orderNumber: NUMBER, orderType: 'DELIVERY', total: '4.500', status: 'PENDING' }, phone: '96550009999', lang: 'en', paymentMethod: 'ONLINE' });
  greeted();
  await handleInbound({ phone: PHONE, replyId: `cancel:yes:${ORDER}`, text: 'Yes, cancel it' });
  assert.equal(cancelCalls().length, 0);
  assert.ok(orders.get(ORDER));
});

test('the model never says an order is cancelled; a question about cancelling stays', () => {
  for (const claim of [
    'I have cancelled your order.',
    "I've cancelled it for you!",
    'Your order has been cancelled.',
    'Cancellation is done.',
    "We'll refund you today.",
    'تم إلغاء طلبك.',
    'لغيت الطلب لك.',
    'طلبك انلغى.',
  ]) {
    assert.equal(withoutCancelClaims(`${claim} Anything else?`).text, 'Anything else?', claim);
  }
  for (const question of ['Do you want me to cancel it?', 'تبي ألغي الطلب؟', 'You can cancel it before you pay.']) {
    assert.equal(withoutCancelClaims(question).removed, false, question);
  }
});

// ---- Complaints ----

test('more about the same problem goes into the same ticket; only a different problem opens a new one', async () => {
  config.support.key = 'inbox-key';
  greeted();
  modelTurns.push(turn('en', 'So sorry!', { action: 'complaint', complaint: 'the fries were cold' }));
  await handleInbound({ phone: PHONE, text: 'the fries were cold' });
  const [first] = orders.listComplaints();
  assert.match(toCustomer().at(-1), new RegExp(`Your complaint is logged as ${first.ref}\\.`));

  modelTurns.push(turn('en', 'Sorry again.', { action: 'complaint', complaint: 'and they were soggy too', newProblem: false }));
  await handleInbound({ phone: PHONE, text: 'and they were soggy too' });
  assert.equal(orders.listComplaints().length, 1, 'no second ticket');
  assert.deepEqual(orders.listComplaints()[0].followUps.map((f) => f.text), ['and they were soggy too']);
  assert.equal(toCustomer().at(-1), `We are really sorry about this 🙏\n\nI've added this to your complaint ${first.ref}, so our team sees it all together.`);
  // In the inbox, under the same reference (the website keeps one complaint per reference).
  const logged = support.queued().filter((e) => e.kind === 'COMPLAINT');
  assert.deepEqual(logged.map((e) => e.ref), [first.ref, first.ref]);
  assert.equal(new Set(logged.map((e) => e.id)).size, 2);
  // With the inbox on and no order on its way, the follow-up waits in the ticket: no second WhatsApp alert.
  assert.equal(toKitchen().length, 1);

  // The complaint button again: what they write goes into the open ticket.
  await handleInbound({ phone: PHONE, replyId: 'menu:complaint', text: 'Complaint' });
  assert.equal(toCustomer().at(-1), `Your complaint ${first.ref} is already with our team. Tell me what you want to add and I will put it in the same complaint.`);
  await handleInbound({ phone: PHONE, text: 'it was the large fries' });
  assert.equal(orders.listComplaints().length, 1);
  assert.equal(orders.listComplaints()[0].followUps.length, 2);

  modelTurns.push(turn('en', 'Sorry!', { action: 'complaint', complaint: 'the driver was rude', newProblem: true }));
  await handleInbound({ phone: PHONE, text: 'also the driver was rude to me' });
  assert.equal(orders.listComplaints().length, 2, 'a different problem is a ticket of its own');
  assert.equal(sessions.get(PHONE).lastComplaint.ref, orders.listComplaints()[0].ref);
});

test('the open complaint is in the prompt, so the model can tell more of it from a new problem', async () => {
  greeted();
  modelTurns.push(turn('en', 'Sorry!', { action: 'complaint', complaint: 'my burger was raw' }));
  await handleInbound({ phone: PHONE, text: 'my burger was raw' });
  const prompt = systemPrompt({ settings: baseSettings, catalogue: { text: '', items: [] }, session: sessions.get(PHONE), restaurantName: 'Test' });
  assert.match(prompt, new RegExp(`open complaint: ${orders.listComplaints()[0].ref} \\("my burger was raw"\\)`));
});

test('a price, hours or status question never makes a ticket, even when the model calls it a complaint', async () => {
  greeted();
  placed({ paymentMethod: 'CASH', paidThroughWebsite: false });
  modelTurns.push(turn('en', 'So sorry about that!', { action: 'complaint', complaint: 'where is my order' }));
  await handleInbound({ phone: PHONE, text: 'where is my order?' });
  assert.equal(orders.listComplaints().length, 0);
  assert.doesNotMatch(toCustomer().at(-1), /complaint/i);
  assert.match(toCustomer().at(-1), new RegExp(NUMBER), 'answered with the live status');

  modelTurns.push(turn('en', 'Sorry!', { action: 'complaint', complaint: 'what time do you open' }));
  await handleInbound({ phone: PHONE, text: 'what time do you open tomorrow?' });
  assert.equal(orders.listComplaints().length, 0);
  assert.equal(toCustomer().at(-1), `Our working hours: ${baseSettings.workingHours}.`);

  // After the complaint button, a question is answered, not logged as the complaint.
  await handleInbound({ phone: PHONE, replyId: 'menu:complaint', text: 'Complaint' });
  modelTurns.push(turn('en', 'Cola is 0.500 KWD.'));
  await handleInbound({ phone: PHONE, text: 'how much is a cola?' });
  assert.equal(orders.listComplaints().length, 0);

  for (const q of ['how much is 20 falafel', 'كم سعر الشاورما', 'متى تفتحون؟', 'وين طلبي', 'what is the total with delivery']) assert.ok(plainQuestion(q), q);
  for (const c of ['where is my order, it is very late', 'وين طلبي تأخر وايد', 'the price was wrong', 'my food came cold']) assert.ok(!plainQuestion(c), c);
});

test('a complaint about an order not delivered yet alerts the team at once, marked URGENT, and so does more about it', async () => {
  config.support.key = 'inbox-key';
  greeted();
  placed({ paymentMethod: 'CASH', paidThroughWebsite: false });
  orders.update({ ...orders.get(ORDER), status: 'OUT_FOR_DELIVERY' });
  modelTurns.push(turn('en', 'So sorry!', { action: 'complaint', complaint: 'it has been 90 minutes and still not here' }));
  await handleInbound({ phone: PHONE, text: 'it has been 90 minutes and still not here' });
  const [record] = orders.listComplaints();
  assert.equal(record.orderNumber, NUMBER);
  assert.equal(toKitchen().at(-1), `URGENT complaint ${record.ref} from ${PHONE}: order ${NUMBER} is not delivered yet (OUT_FOR_DELIVERY): "it has been 90 minutes and still not here"`);
  assert.match(toCustomer().at(-1), new RegExp(`Your order ${NUMBER} is not delivered yet, so I've alerted our team right away\\.$`));

  modelTurns.push(turn('en', 'Sorry.', { action: 'complaint', complaint: 'the driver is not answering', newProblem: false }));
  await handleInbound({ phone: PHONE, text: 'the driver is not answering his phone' });
  assert.equal(orders.listComplaints().length, 1);
  assert.equal(toKitchen().at(-1), `URGENT, more on complaint ${record.ref} from ${PHONE} (order ${NUMBER}, not delivered yet): "the driver is not answering"`);

  // Delivered: an ordinary complaint, not urgent.
  orders.update({ ...orders.get(ORDER), status: 'DELIVERED' });
  sessions.get(PHONE).lastComplaint = null;
  modelTurns.push(turn('en', 'Sorry!', { action: 'complaint', complaint: 'the bread was missing' }));
  await handleInbound({ phone: PHONE, text: 'the bread was missing' });
  assert.match(toKitchen().at(-1), /^Complaint C-\d{4}-\d{4}[a-z]? from /);
});

test('an open complaint survives a quiet spell, and closes after 12 hours', async () => {
  greeted();
  modelTurns.push(turn('en', 'Sorry!', { action: 'complaint', complaint: 'wrong drink' }));
  await handleInbound({ phone: PHONE, text: 'you sent the wrong drink' });
  const session = sessions.get(PHONE);
  // Two hours quiet: the chat is renewed, the complaint is kept.
  session.updatedAt -= 2 * 3600 * 1000;
  session.lastComplaint.at -= 2 * 3600 * 1000;
  modelTurns.push(turn('en', 'Sorry.', { action: 'complaint', complaint: 'it was a cola not a juice', newProblem: false }));
  await handleInbound({ phone: PHONE, text: 'it was a cola not a juice' });
  assert.equal(orders.listComplaints().length, 1);

  sessions.get(PHONE).lastComplaint.at -= 13 * 3600 * 1000;
  modelTurns.push(turn('en', 'Sorry.', { action: 'complaint', complaint: 'wrong drink again', newProblem: false }));
  await handleInbound({ phone: PHONE, text: 'wrong drink again today' });
  assert.equal(orders.listComplaints().length, 2);
});
