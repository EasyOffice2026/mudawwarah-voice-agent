// "Talk to our team" and "where is my order", as the client's review of real chats asked (2026-12-21):
// - the customer is never told to call the restaurant's phone when that is this WhatsApp number; with the inbox on,
//   staff answer in this chat; outside the team's hours the customer hears when it is back; asking again is answered
//   "already told", and the model never promises a call or answers for the staff;
// - an order paid online that is not paid yet reads "waiting for payment" (with its link), never "waiting for the
//   kitchen" or "confirmed", and only the live order system says where an order is.
// Every phone number, name and message here is made up.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { menu, settings as baseSettings, mockFetch, bodyOf, sentTexts } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import * as support from '../src/support.js';
import * as wa from '../src/whatsapp.js';
import { handleInbound, staffReply } from '../src/flow.js';
import { config } from '../src/config.js';
import { withoutStaffPromises, withoutOrderClaims, systemPrompt } from '../src/agent.js';
import { parseTeamHours, teamAvailability, whenText, teamBackText } from '../src/teamHours.js';

const PHONE = '96550007777';
const KITCHEN = '96599990000';
const OWN = '+965 2200 0000';
const PAY_PAGE = 'https://pay.gateway.test/charge/made-up';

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
let calls;
let modelTurns;
let prompts;
let trackAnswer;

beforeEach(() => {
  sessions.clearAll();
  orders.clearAll();
  support.clearAll();
  mdawra.clearCache();
  config.support.key = '';
  config.support.teamHours = '';
  config.payment.provider = 'website';
  // The live restaurant's case: its contact phone is the number this WhatsApp chat is on, and it is paid online only.
  settings = { ...baseSettings, contactPhone: OWN, paymentMethods: 'KNET,APPLE_PAY', onlinePayment: 'true' };
  wa.noteOwnNumber(OWN);
  modelTurns = [];
  prompts = [];
  trackAnswer = () => ({ json: { id: 'order-7', orderNumber: 'AB-7', status: 'PENDING', orderType: 'DELIVERY', total: '4.500' } });
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: settings }),
    'GET /pickup-locations': () => ({ json: [] }),
    'GET /zones': () => ({ json: [] }),
    'GET /orders/track/order-7': () => trackAnswer(),
    'POST /support/log': () => ({ json: { ok: true } }),
    'POST /12345/messages': () => ({ json: { messages: [{ id: `wamid.out${calls.length}` }] } }),
    'POST /chat/completions': (_url, init) => {
      prompts.push(JSON.parse(init.body));
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
  });
});

afterEach(() => {
  mock.timers.reset();
  config.support.key = '';
  config.support.teamHours = '';
  config.payment.provider = process.env.PAYMENT_PROVIDER || 'mock';
  wa.noteOwnNumber('+1 555 000 0000');
});

const toCustomer = () => sentTexts(calls).filter((m) => m.to === PHONE).map((m) => m.text);
const toKitchen = () => sentTexts(calls).filter((m) => m.to === KITCHEN).map((m) => m.text);
const greeted = (lang = 'en') => Object.assign(sessions.get(PHONE), { greeted: true, lang });
const handoffs = () => support.queued().filter((e) => e.kind === 'HANDOFF').map((e) => e.body);
/** Kuwait is UTC+3: 2026-12-21 is a Monday, 2026-12-25 a Friday. */
const at = (iso) => mock.timers.enable({ apis: ['Date'], now: new Date(iso) });

// ---- Team hours (TEAM_HOURS) ----

test('TEAM_HOURS is read as day ranges with one window each; a day not named is a day off', () => {
  const hours = parseTeamHours('Sat-Thu 10:00-23:00, Fri 14:00-23:00');
  assert.deepEqual(hours.find((h) => h.day === 5), { day: 5, open: '14:00', close: '23:00' });
  assert.deepEqual(hours.find((h) => h.day === 6), { day: 6, open: '10:00', close: '23:00' });
  assert.deepEqual(parseTeamHours('Sun-Thu 9:00-17:00')[5], { day: 5, closed: true });
  assert.deepEqual(parseTeamHours('Fri closed | 10:00-22:00')[5], { day: 5, open: '10:00', close: '22:00' }, 'the later part wins');
  assert.deepEqual(parseTeamHours('24h')[3], { day: 3, open: '00:00', close: '00:00' });
  assert.equal(parseTeamHours(''), null);
  assert.match(parseTeamHours('Sat-Thu 10-23').error, /10:00-23:00/);
  assert.match(parseTeamHours('Someday 10:00-12:00').error, /unknown day/);
  assert.match(parseTeamHours('Sat Sun 10:00-12:00').error, /without spaces/);
});

test('when the team is next at work, in Kuwait time and in words, both languages', () => {
  config.support.teamHours = 'Sat-Thu 10:00-23:00, Fri 14:00-23:00';
  // Monday 08:00 in Kuwait: back today at 10:00.
  const monday = new Date('2026-12-21T05:00:00Z');
  assert.deepEqual(teamAvailability(monday).open, false);
  assert.equal(teamBackText('en', monday), 'today at 10:00');
  assert.equal(teamBackText('ar', monday), 'اليوم الساعة 10:00');
  // Monday 12:00: at work.
  assert.equal(teamBackText('en', new Date('2026-12-21T09:00:00Z')), null);
  // Thursday 23:30: back Friday at 14:00, which is tomorrow.
  assert.equal(teamBackText('en', new Date('2026-12-24T20:30:00Z')), 'tomorrow at 14:00');
  assert.equal(teamBackText('ar', new Date('2026-12-24T20:30:00Z')), 'بكرة الساعة 14:00');
  // Only Fridays: from Monday that is a weekday name.
  config.support.teamHours = 'Fri 14:00-23:00';
  assert.equal(teamBackText('en', monday), 'on Friday at 14:00');
  assert.equal(teamBackText('ar', monday), 'يوم الجمعة الساعة 14:00');
  // A window past midnight: Tuesday 01:00 is still Monday's evening shift.
  config.support.teamHours = '18:00-02:00';
  assert.equal(teamBackText('en', new Date('2026-12-21T22:00:00Z')), null);
  assert.equal(whenText(null, 'en'), null);
  // No hours set, or hours that cannot be read: the team counts as always there.
  config.support.teamHours = '';
  assert.equal(teamBackText('en', monday), null);
  const realError = console.error;
  console.error = () => {};
  try {
    config.support.teamHours = 'whenever';
    assert.equal(teamBackText('en', monday), null);
  } finally {
    console.error = realError;
  }
});

// ---- Talk to our team ----

test('with the inbox on, "talk to our team" says the team will reply in this chat, never "call us" on this number', async () => {
  config.support.key = 'inbox-key';
  greeted();
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  assert.equal(toCustomer().at(-1), "I've passed your chat to our team, someone will reply here in this chat.");
  assert.doesNotMatch(toCustomer().at(-1), /call|2200/i);
  // The team is alerted on its number and told where to answer; the request is in the inbox.
  assert.deepEqual(toKitchen(), [`Customer ${PHONE} asked for a person: "Tapped "Talk to our team""\nReply in the dashboard Inbox.`]);
  assert.deepEqual(handoffs(), ['Asked to talk to the team: Tapped "Talk to our team"']);

  // Arabic, through the model's "human" action: the same, in fixed words, with no lead-in of the model's own.
  sessions.get(PHONE).handoff = null;
  sessions.get(PHONE).lang = 'ar';
  modelTurns.push(turn('ar', 'أكيد، بيتصلون عليك الحين.', { action: 'human' }));
  await handleInbound({ phone: PHONE, text: 'أبي أكلم أحد من المطعم' });
  assert.equal(toCustomer().at(-1), 'حوّلت محادثتك لفريقنا، وواحد منهم بيرد عليك هني في نفس المحادثة.');
});

test('asked again, the customer hears the team already knows; the team gets at most one reminder every 10 minutes', async () => {
  config.support.key = 'inbox-key';
  greeted();
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  const first = toCustomer().at(-1);

  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  assert.equal(toCustomer().at(-1), 'Our team has already been told and is coming to help you. Someone will reply here in this chat.');
  assert.notEqual(toCustomer().at(-1), first);
  assert.equal(toKitchen().length, 1, 'no second alert a moment later');
  assert.deepEqual(handoffs().at(-1), 'Asked again to talk to the team: Tapped "Talk to our team"');

  // Ten minutes on, still waiting: the team is reminded once.
  sessions.get(PHONE).handoff.remindedAt -= 10 * 60_000;
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  assert.deepEqual(toKitchen().at(-1), `Customer ${PHONE} is still waiting for a person. Reply in the dashboard Inbox.`);
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  assert.equal(toKitchen().length, 2);

  // Staff answered from the inbox: a later request is a new one.
  await staffReply({ phone: PHONE, text: 'Hello, how can we help?', author: 'Staff' });
  assert.equal(sessions.get(PHONE).handoff, null);
});

test('outside the team\'s hours the customer is told when someone will reply', async () => {
  config.support.key = 'inbox-key';
  config.support.teamHours = 'Sat-Thu 10:00-23:00, Fri 14:00-23:00';
  // Thursday 23:30 in Kuwait.
  at('2026-12-24T20:30:00Z');
  greeted();
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  assert.equal(toCustomer().at(-1), "I've passed your chat to our team, someone will reply here in this chat. Our team is not available right now: they are back tomorrow at 14:00 and will reply then.");
  // The team is still alerted, to see it when it is back.
  assert.equal(toKitchen().length, 1);
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  assert.equal(toCustomer().at(-1), 'Our team has already been told and is coming to help you. Someone will reply here in this chat. They are back tomorrow at 14:00.');

  sessions.get(PHONE).handoff = null;
  sessions.get(PHONE).lang = 'ar';
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'كلّم فريقنا' });
  assert.equal(toCustomer().at(-1), 'حوّلت محادثتك لفريقنا، وواحد منهم بيرد عليك هني في نفس المحادثة. الفريق مو متواجد الحين، ويرجع بكرة الساعة 14:00 وبيرد عليك وقتها.');
});

test('the model never promises a call or answers for the staff: those sentences are left out, and the prompt says so', async () => {
  greeted();
  modelTurns.push(
    turn('en', 'Sorry about that. Our team will call you back within 10 minutes.'),
    turn('en', 'Someone from our team will get back to you shortly.'),
  );
  await handleInbound({ phone: PHONE, text: 'nobody answers the phone' });
  assert.equal(toCustomer().at(-1), 'Sorry about that.');
  assert.match(prompts[0].messages[0].content, /Never promise that anyone will call, message, reply, contact or get back to the customer/);
  // Nothing else to say: a plain question, never an empty message.
  await handleInbound({ phone: PHONE, text: 'so what now' });
  assert.equal(toCustomer().at(-1), 'How can I help you?');

  assert.deepEqual(withoutStaffPromises('حاضر. بيتصلون عليك بعد شوي.'), { text: 'حاضر.', removed: true });
  assert.deepEqual(withoutStaffPromises('الفريق بيرد عليك الحين.').removed, true);
  assert.deepEqual(withoutStaffPromises('The manager will refund you.').removed, true);
  // Not a promise for the staff: kept.
  for (const kept of ['You can call us any time.', 'We deliver to Salmiya.', 'Our team at the branch makes it fresh.', 'I added 2 Karak.']) {
    assert.deepEqual(withoutStaffPromises(kept), { text: kept, removed: false }, kept);
  }
});

// ---- Where is my order ----

test('an online order not paid yet reads "waiting for payment" with its link, never "waiting for the kitchen"', async () => {
  greeted();
  orders.track({ order: { id: 'order-7', orderNumber: 'AB-7', status: 'PENDING', total: '4.500', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'ONLINE', paymentUrl: PAY_PAGE, paidThroughWebsite: true });
  sessions.get(PHONE).lastOrderId = 'order-7';
  await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  assert.equal(toCustomer().at(-1), `Your last order AB-7 is currently: waiting for payment. The kitchen starts once it is paid.\nPay 4.500 KWD securely with KNET or Apple Pay here:\n${PAY_PAGE}`);
  assert.doesNotMatch(toCustomer().at(-1), /kitchen\.|confirmed/);

  sessions.get(PHONE).lang = 'ar';
  await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'تتبع طلبي' });
  assert.equal(toCustomer().at(-1), `آخر طلب لك AB-7 حالته الآن: ينتظر الدفع. المطبخ يبدأ أول ما يتم الدفع.\nادفع 4.500 د.ك بأمان عن طريق كي نت أو Apple Pay من هني:\n${PAY_PAGE}`);

  // Paid: the website confirms it, and that is what is said.
  trackAnswer = () => ({ json: { id: 'order-7', orderNumber: 'AB-7', status: 'CONFIRMED', orderType: 'DELIVERY', total: '4.500' } });
  sessions.get(PHONE).lang = 'en';
  await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  assert.equal(toCustomer().at(-1), 'Your last order AB-7 is currently: confirmed.');
});

test('an order no longer tracked: its payment comes from the session, else from a restaurant that is paid online only', async () => {
  greeted();
  // Forgotten by the tracker (a restart, or no longer followed), but the session noted it was paid online.
  Object.assign(sessions.get(PHONE), { lastOrderId: 'order-7', lastOrderPayment: 'ONLINE' });
  await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  assert.equal(toCustomer().at(-1), 'Your last order AB-7 is currently: waiting for payment. The kitchen starts once it is paid.');

  // A cash order at PENDING is waiting for the kitchen.
  sessions.get(PHONE).lastOrderPayment = 'CASH';
  await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  assert.equal(toCustomer().at(-1), 'Your last order AB-7 is currently: received, waiting for the kitchen.');

  // Nothing noted: a restaurant that takes nothing on delivery is paid online, so PENDING is unpaid there.
  sessions.get(PHONE).lastOrderPayment = null;
  await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  assert.match(toCustomer().at(-1), /waiting for payment/);
  settings.paymentMethods = 'KNET,APPLE_PAY,CASH';
  mdawra.clearCache();
  await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  assert.equal(toCustomer().at(-1), 'Your last order AB-7 is currently: received, waiting for the kitchen.', 'with cash possible, nothing is assumed');
});

test('the status always comes from the live order system: a status the model states itself is replaced by it', async () => {
  greeted();
  orders.track({ order: { id: 'order-7', orderNumber: 'AB-7', status: 'PENDING', total: '4.500', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'ONLINE', paymentUrl: PAY_PAGE, paidThroughWebsite: true });
  sessions.get(PHONE).lastOrderId = 'order-7';
  modelTurns.push(turn('en', 'Great news! Your order is confirmed and on its way.'));
  await handleInbound({ phone: PHONE, text: 'is my order coming?' });
  const said = toCustomer().at(-1);
  assert.doesNotMatch(said, /Great news|on its way|is confirmed/, 'the model\'s whole line gives way to the live answer');
  assert.match(said, /^Your last order AB-7 is currently: waiting for payment\./);
  assert.equal(calls.filter((c) => c.url.includes('/orders/track/order-7')).length, 1, 'read from the website at that moment');
  assert.match(prompts[0].messages[0].content, /never say yourself whether an order is confirmed, paid/);
  assert.match(prompts[0].messages[0].content, /set action "order_status"/);

  // The website does not answer: that is said, never a guess.
  trackAnswer = () => ({ status: 503, json: { error: 'down' } });
  await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  assert.equal(toCustomer().at(-1), 'I cannot reach the order system right now. Please ask again in a moment.');

  assert.equal(withoutOrderClaims('تم الدفع وطلبك بالطريق.').removed, true);
  assert.equal(withoutOrderClaims('You have paid.').removed, true);
  // How things work, or an order not placed yet: kept.
  for (const kept of ['Once it is paid, the kitchen starts right away.', 'Your order is ready to be placed: shall I?', 'طلبك وصلني، شنو تبي بعد؟', 'You will get updates here when your order is being prepared.']) {
    assert.deepEqual(withoutOrderClaims(kept), { text: kept, removed: false }, kept);
  }
});

test('the prompt keeps the two rules, whatever the restaurant', () => {
  const prompt = systemPrompt({ settings: baseSettings, catalogue: { text: '', entries: [] }, session: sessions.get(PHONE), restaurantName: 'Test Kitchen' });
  assert.match(prompt, /ORDER STATUS AND PAYMENT: never say yourself/);
  assert.match(prompt, /STAFF: you are not the staff/);
});

test('a staff answer reaches the customer from this number and keeps the bot quiet, as before', async () => {
  config.support.key = 'inbox-key';
  greeted();
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  const result = await staffReply({ phone: PHONE, text: 'Hi, this is the team.', author: 'Staff' });
  assert.ok(result.botPausedUntil);
  const sent = calls.filter((c) => c.url.includes('/12345/messages')).map(bodyOf).at(-1);
  assert.equal(sent.to, PHONE);
  assert.equal(sent.text.body, 'Hi, this is the team.');
});
