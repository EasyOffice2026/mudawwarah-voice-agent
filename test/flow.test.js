import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { menu, settings, mockFetch, bodyOf, sentTexts, sentMessages, confirmId, changeId, checkouts } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import { handleInbound, ratingFrom, reconcileOnce, resolveCheckout } from '../src/flow.js';
import { config } from '../src/config.js';
import * as wa from '../src/whatsapp.js';

const PHONE = '96550001111';
const KITCHEN = '96599990000';

const turn = (lang, reply, extra = {}) => ({
  lang,
  reply,
  add: [],
  remove: [],
  photos: [],
  pickupBranch: null,
  locationBranch: null,
  customer: { name: null, area: null, block: null, street: null, building: null, notes: null },
  orderType: null,
  paymentMethod: null,
  action: 'none',
  complaint: null,
  ...extra,
});

let modelTurns = [];
let prompts = [];
let createdOrders = [];
let calls;
let orderStatus = 'PENDING';
let branches = [];
let zones = [];
let promotions = [];
// The total the website answers an order with; null = the total of the summary the customer confirmed.
let orderTotal = null;
// What the next voice note is heard as.
let transcript = '';

// Pickup branches as the website returns them: open 24h (equal open/close) or closed every day.
const allWeek = (entry) => Array.from({ length: 7 }, (_, day) => ({ day, ...entry }));
const JAHRA = { id: 'b-jahra', nameEn: 'Al Jahra', nameAr: '???????', addressEn: 'Block 3, Street 10', phone: '+965 2200 1111', hours: allWeek({ open: '00:00', close: '00:00', closed: false }), prepMinutes: 25, isActive: true };
const ARDIYA = { id: 'b-ardiya', nameEn: 'Al Ardiya', nameAr: 'العارضية', hours: allWeek({ open: '09:00', close: '23:00', closed: true }), prepMinutes: 30, isActive: true };

beforeEach(() => {
  sessions.clearAll();
  checkouts.clearAll();
  orders.clearAll();
  mdawra.clearCache();
  modelTurns = [];
  prompts = [];
  createdOrders = [];
  orderStatus = 'PENDING';
  branches = [];
  zones = [];
  promotions = [];
  orderTotal = null;
  transcript = 'أبي شاورما دجاج ثنتين بثوم';
  calls = mockFetch({
    'GET /promotions': () => ({ json: promotions }),
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: settings }),
    'GET /pickup-locations': () => ({ json: branches }),
    'GET /zones': () => ({ json: zones }),
    'POST /orders': (_url, init) => {
      const payload = JSON.parse(init.body);
      createdOrders.push(payload);
      const pickupLocation = branches.find((b) => b.id === payload.pickupLocationId) || null;
      return { json: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: orderTotal ?? Number(checkouts.list()[0]?.terms.total ?? 4).toFixed(3), orderType: payload.orderType, paymentMethod: payload.paymentMethod, customerName: payload.customerName, customerPhone: payload.customerPhone, address: payload.address, pickupLocation, items: [{ nameEn: 'Chicken Shawarma', quantity: 2, customizations: [{ nameEn: 'Garlic' }] }] } };
    },
    'GET /orders/track/order-1': () => ({ json: { id: 'order-1', orderNumber: 'MD-1001', status: orderStatus, orderType: 'DELIVERY', total: '4.000', items: [{ nameEn: 'Chicken Shawarma', quantity: 2 }] } }),
    'POST /chat/completions': (_url, init) => {
      prompts.push(JSON.parse(init.body));
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
    'POST /audio/transcriptions': () => ({ json: { text: transcript, language: 'arabic' } }),
    'POST /audio/speech': () => ({ buffer: Buffer.from('OggS'), contentType: 'audio/ogg' }),
    'GET /media-1': () => ({ json: { url: 'https://cdn.test/voice.ogg', mime_type: 'audio/ogg' } }),
    'GET https://cdn.test/voice.ogg': () => ({ buffer: Buffer.from('voice'), contentType: 'audio/ogg' }),
    'POST /12345/media': () => ({ json: { id: 'media-out-1' } }),
    'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
  });
});

/** Brings the order summary with its Confirm / Change buttons, the way a customer gets it: by asking to finish. */
const openReview = async (lang = 'en', phone = PHONE) => {
  modelTurns.push(turn(lang, 'ok', { action: 'place_order' }));
  await handleInbound({ phone, text: lang === 'ar' ? 'خلاص هذا طلبي' : 'that is all' });
};

test('a voice note is transcribed, sold against the live menu and answered with text + voice', async () => {
  modelTurns.push(turn('ar', 'ضفت لك شاورمتين بالثوم، المجموع ثلاث دنانير. تحب كولا معها؟', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }));
  await handleInbound({ phone: PHONE, waName: 'Sara', audioId: 'media-1', mimeType: 'audio/ogg' });

  const session = sessions.get(PHONE);
  assert.equal(session.lang, 'ar');
  assert.deepEqual(session.cart, [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }]);
  assert.equal(prompts[0].messages.at(-1).content, 'أبي شاورما دجاج ثنتين بثوم');
  assert.match(prompts[0].messages[0].content, /\[1\] Chicken Shawarma/);

  const outbound = calls.filter((c) => c.url.includes('/12345/messages')).map(bodyOf);
  assert.deepEqual(outbound.map((m) => m.type), ['text', 'audio']);
  assert.equal(outbound[1].audio.id, 'media-out-1');
});

test('an Arabic voice note stays Arabic even when the transcriber labels it English', async () => {
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: settings }),
    'POST /chat/completions': (_url, init) => {
      prompts.push(JSON.parse(init.body));
      return { json: { choices: [{ message: { content: JSON.stringify(modelTurns.shift()) } }] } };
    },
    'POST /audio/transcriptions': () => ({ json: { text: 'السلام عليكم، أبي شاورما دجاج', language: 'english' } }),
    'POST /audio/speech': () => ({ buffer: Buffer.from('OggS'), contentType: 'audio/ogg' }),
    'GET /media-1': () => ({ json: { url: 'https://cdn.test/voice.ogg', mime_type: 'audio/ogg' } }),
    'GET https://cdn.test/voice.ogg': () => ({ buffer: Buffer.from('voice'), contentType: 'audio/ogg' }),
    'POST /12345/media': () => ({ json: { id: 'media-out-1' } }),
    'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
  });
  modelTurns.push(turn('ar', 'هلا والله! شاورما دجاج بثوم ولا بطحينة؟'));
  await handleInbound({ phone: PHONE, audioId: 'media-1', mimeType: 'audio/ogg' });
  assert.equal(sessions.get(PHONE).lang, 'ar');
  assert.match(prompts[0].messages[0].content, /Arabic now/);
});

test('an English message after Arabic is answered in English, even when the model says Arabic', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar' });
  modelTurns.push(turn('ar', 'Sure, here is the menu'));
  await handleInbound({ phone: PHONE, text: 'Give me google pin' });
  assert.equal(sessions.get(PHONE).lang, 'en');
  assert.match(prompts[0].messages[0].content, /English now/);
});

test('an order-form note keeps the language the customer was using', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar' });
  modelTurns.push(turn('ar', 'تم'));
  await handleInbound({ phone: PHONE, text: '[Picked in the WhatsApp order form: 1 x Chicken Shawarma]' });
  assert.equal(sessions.get(PHONE).lang, 'ar');
});

test('with voice replies off, a voice note is understood but answered with text only', async () => {
  config.openai.voiceReplies = false;
  try {
    modelTurns.push(turn('ar', 'ضفت لك شاورمتين بالثوم.', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }));
    await handleInbound({ phone: PHONE, audioId: 'media-1', mimeType: 'audio/ogg' });
    assert.equal(prompts[0].messages.at(-1).content, 'أبي شاورما دجاج ثنتين بثوم');
    const outbound = calls.filter((c) => c.url.includes('/12345/messages')).map(bodyOf);
    assert.deepEqual(outbound.map((m) => m.type), ['text']);
    assert.equal(calls.some((c) => c.url.includes('/audio/speech')), false);
  } finally {
    config.openai.voiceReplies = true;
  }
});

test('the agent cannot add an item whose required option is missing; the customer is asked', async () => {
  modelTurns.push(turn('en', 'Sure, one shawarma coming up.', { add: [{ item: 1, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'one shawarma please' });
  assert.equal(sessions.get(PHONE).cart.length, 0);
  assert.match(sentTexts(calls)[0].text, /Before I add Chicken Shawarma, please choose:\nSauce: Garlic \/ Tahini/);
});

test('full order: details collected, order placed via Mdawra API, payment link sent, kitchen alerted, then status → receipt → feedback', async () => {
  modelTurns.push(
    turn('en', 'Added two garlic shawarmas. Delivery or pickup?', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }),
    turn('en', 'Got it. What is your name and address?', { orderType: 'DELIVERY' }),
    turn('en', 'Thanks Sara. How would you like to pay?', { customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null } }),
    turn('en', 'Great, here is your order.', { paymentMethod: 'ONLINE', action: 'place_order' }),
  );
  await handleInbound({ phone: PHONE, text: 'two chicken shawarma with garlic' });
  await handleInbound({ phone: PHONE, text: 'delivery' });
  await handleInbound({ phone: PHONE, text: 'Sara, Salmiya block 4 street 5 building 12' });
  await handleInbound({ phone: PHONE, text: 'I will pay online by KNET' });

  // First place_order only shows the real order and waits for a yes.
  assert.equal(createdOrders.length, 0);
  const reviewMessage = sentMessages(calls).filter((m) => m.to === PHONE).at(-1);
  const review = reviewMessage.text;
  assert.match(review, /Please check your order:\n1\. 2 × Chicken Shawarma \(Garlic\) — 3\.000 KWD\nSubtotal: 3\.000 KWD/);
  assert.match(review, /Deliver to: Area Salmiya, Block 4, Street 5, Building 12\nPayment: payment link \(KNET or card\)/);
  assert.match(review, /Tap "Confirm order" or reply "yes"/);
  assert.deepEqual(reviewMessage.body.interactive.action.buttons.map((b) => b.reply.id), [confirmId(), changeId()]);

  // Typing "yes" right after the summary confirms it too, and the model is not asked (no turn is scripted for it).
  await handleInbound({ phone: PHONE, text: 'yes' });
  assert.equal(createdOrders.length, 1);
  assert.equal(prompts.length, 4);
  assert.deepEqual(createdOrders[0].items, [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }]);
  assert.equal(createdOrders[0].paymentMethod, 'KNET');
  // Shown as the order's source in the dashboard. No `channel`: a WHATSAPP channel would skip the website's payment step.
  assert.equal(createdOrders[0].utmSource, 'whatsapp');
  assert.equal(createdOrders[0].utmMedium, 'bot');
  assert.equal('channel' in createdOrders[0], false);
  assert.equal(createdOrders[0].address, 'Area Salmiya, Block 4, Street 5, Building 12');
  assert.equal(calls.find((c) => c.url.includes('/orders') && c.method === 'POST').init.headers['X-Tenant'], 'mdawra');

  let texts = sentTexts(calls);
  const toCustomer = texts.filter((m) => m.to === PHONE).at(-1).text;
  assert.match(toCustomer, /Order MD-1001 is reserved — total 4\.000 KWD/);
  assert.match(toCustomer, /https:\/\/agent\.test\/payments\/mock\/pay\?ref=order-1/);
  // Unpaid: the kitchen's notice waits for the payment.
  assert.equal(texts.filter((m) => m.to === KITCHEN).length, 0);

  const session = sessions.get(PHONE);
  assert.deepEqual(session.cart, []);
  assert.equal(session.lastOrderNumber, 'MD-1001');
  assert.equal(session.customer.name, 'Sara');

  // Payment confirmed by the gateway callback.
  const entry = orders.byPaymentReference('order-1');
  assert.equal(entry.paid, false);
  await orders.markPaid(entry);
  texts = sentTexts(calls);
  assert.match(texts.at(-2).text, /Payment received for order MD-1001/);
  assert.match(texts.at(-1).text, /New WhatsApp order MD-1001\n2 × Chicken Shawarma \(Garlic\)\nTotal: KWD 4\.000 — KNET\nDelivery: Area Salmiya[\s\S]*PAID online — start preparing\./);
  assert.equal(texts.at(-1).to, KITCHEN);

  // Kitchen moves the order along in the Mdawra admin; the poller relays it.
  orderStatus = 'PREPARING';
  await orders.pollOnce();
  orderStatus = 'READY';
  await orders.pollOnce();
  orderStatus = 'DELIVERED';
  await orders.pollOnce();
  texts = sentTexts(calls).filter((m) => m.to === PHONE);
  assert.match(texts.at(-3).text, /being prepared/);
  assert.match(texts.at(-2).text, /ready and on its way/);
  assert.match(texts.at(-1).text, /has been delivered/);
  const buttons = calls.filter((c) => c.url.includes('/12345/messages')).map(bodyOf).filter((b) => b.type === 'interactive').at(-1);
  assert.deepEqual(buttons.interactive.action.buttons.map((b) => b.reply.id), ['received:order-1', 'notreceived:order-1']);

  // Receipt confirmation → rating → comments, no model involved.
  await handleInbound({ phone: PHONE, replyId: 'received:order-1', text: 'Yes, received' });
  assert.match(sentTexts(calls).at(-1).text, /Rate your experience from 1 to 5/);
  await handleInbound({ phone: PHONE, text: 'great' });
  assert.match(sentTexts(calls).at(-1).text, /Please reply with a number/);
  await handleInbound({ phone: PHONE, text: '5' });
  assert.match(sentTexts(calls).at(-1).text, /Any comments on the food/);
  await handleInbound({ phone: PHONE, text: 'Food was hot, driver was polite' });
  texts = sentTexts(calls);
  assert.match(texts.at(-1).text, /Thank you for your feedback/);
  assert.match(texts.at(-2).text, /Feedback for order MD-1001: 5\/5 — "Food was hot, driver was polite"/);
  assert.deepEqual(orders.listFeedback().map((f) => [f.orderNumber, f.rating, f.comment]), [['MD-1001', 5, 'Food was hot, driver was polite']]);
  assert.equal(orders.get('order-1'), null);
  assert.equal(modelTurns.length, 0);
});

test('an item the model repeats on later turns stays one line with the latest quantity', async () => {
  modelTurns.push(
    turn('ar', 'ضفت لك شاورما بالثوم.', { add: [{ item: 1, quantity: 1, options: ['1a'] }] }),
    turn('ar', 'تمام، شاورما وحدة بالثوم.', { add: [{ item: 1, quantity: 1, options: ['1a'] }] }),
    turn('ar', 'خليتها ثنتين.', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }),
    turn('ar', 'وضفت شاورما بالطحينة.', { add: [{ item: 1, quantity: 1, options: ['1b'] }] }),
  );
  for (const text of ['أبي شاورما بثوم', 'إي وحدة', 'لا خلها ثنتين', 'وحدة طحينة بعد']) await handleInbound({ phone: PHONE, text });
  assert.deepEqual(sessions.get(PHONE).cart, [
    { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] },
    { menuItemId: 'item-shawarma', quantity: 1, optionIds: ['opt-tahini'] },
  ]);
});

test('changing the order after the review asks for confirmation again', async () => {
  const session = sessions.get(PHONE);
  Object.assign(session, {
    lang: 'ar',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null },
    orderType: 'DELIVERY',
    paymentMethod: 'CASH',
  });
  modelTurns.push(
    turn('ar', 'تمام.', { action: 'place_order' }),
    turn('ar', 'زدتها ثلاث.', { add: [{ item: 1, quantity: 3, options: ['1a'] }], action: 'place_order' }),
    turn('ar', 'يالله نأكد.', { action: 'place_order' }),
  );
  await handleInbound({ phone: PHONE, text: 'خلاص بس' });
  assert.match(sentMessages(calls).at(-1).text, /راجع طلبك لو سمحت:\n1\. شاورما دجاج \(ثوم\) × 2/);
  await handleInbound({ phone: PHONE, text: 'لا خلها ثلاث وأكد' });
  assert.equal(createdOrders.length, 0);
  assert.match(sentMessages(calls).at(-1).text, /1\. شاورما دجاج \(ثوم\) × 3 — 4\.500 د\.ك[\s\S]*الدفع: كاش عند الاستلام[\s\S]*اضغط "تأكيد الطلب" أو رد "إي"/);
  assert.equal(sentMessages(calls).at(-1).body.interactive.action.buttons[0].reply.title, 'تأكيد الطلب');
  await handleInbound({ phone: PHONE, text: 'إي' });
  assert.equal(createdOrders.length, 1);
  assert.deepEqual(createdOrders[0].items, [{ menuItemId: 'item-shawarma', quantity: 3, optionIds: ['opt-garlic'] }]);
});

test('asked for pictures, the agent sends item photos with name and price before its reply', async () => {
  modelTurns.push(turn('ar', 'هذي الصور، شرايك؟', { photos: [1, 2, 99, 1] }));
  await handleInbound({ phone: PHONE, text: 'عندك صور؟' });
  const out = sentMessages(calls).filter((m) => m.to === PHONE);
  assert.deepEqual(out.map((m) => m.type), ['image', 'text']);
  assert.equal(out[0].body.image.link, 'https://cdn.test/shawarma.png');
  assert.equal(out[0].body.image.caption, '\u200Fشاورما دجاج — 1.500\u00A0د.ك');
  assert.equal(out[1].text, 'هذي الصور، شرايك؟');
  assert.match(prompts[0].messages[0].content, /You CAN show photos/);
});

test('a location pin reaches the agent, is confirmed with the Confirm button and travels with the order', async () => {
  const session = sessions.get(PHONE);
  Object.assign(session, {
    lang: 'en',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    customer: { name: 'Sara', area: 'Fahaheel', block: '2', street: '25', building: '5', notes: null },
    orderType: 'DELIVERY',
    paymentMethod: 'CASH',
  });
  modelTurns.push(turn('en', 'Thanks for the pin!', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: '', location: { lat: 29.0806, lng: 48.1306, label: 'Fahaheel, Block 2' } });
  assert.equal(prompts[0].messages.at(-1).content, '[Shared a map location: Fahaheel, Block 2]');
  assert.match(sentMessages(calls).at(-1).text, /Building 5 \(map pin received\)/);
  assert.equal(createdOrders.length, 0);

  // Tapping Confirm places the order without another model call (none is scripted).
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.equal(createdOrders[0].deliveryLat, 29.0806);
  assert.equal(createdOrders[0].deliveryLng, 48.1306);
  const kitchen = sentTexts(calls).filter((m) => m.to === KITCHEN).at(-1).text;
  assert.match(kitchen, /Map: https:\/\/maps\.google\.com\/\?q=29\.0806,48\.1306/);
  assert.match(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text, /Order MD-1001 is confirmed/);
  assert.equal(sessions.get(PHONE).location, null);

  // A stale Confirm tap after the order was placed does nothing on its own; it goes to the agent as text.
  modelTurns.push(turn('en', 'Your order is already with the kitchen.'));
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
});

test('the Change button reopens the order instead of placing it', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { lang: 'ar' });
  await openReview('ar');
  assert.ok(sessions.get(PHONE).review);
  await handleInbound({ phone: PHONE, replyId: changeId(), text: 'أبي أغيّر شي' });
  assert.equal(createdOrders.length, 0);
  assert.equal(sessions.get(PHONE).review, null);
  assert.equal(sentTexts(calls).at(-1).text, 'أكيد، شنو تبي تغيّر؟');
});

test('stickers and files get a clear "text, voice or location" answer, not a voice-note error', async () => {
  sessions.get(PHONE).lang = 'ar';
  await handleInbound({ phone: PHONE, text: '', unsupported: true });
  assert.match(sentTexts(calls).at(-1).text, /أقدر أقرأ الرسائل المكتوبة والصوتية والموقع/);
  assert.equal(prompts.length, 0);
});

test('WhatsApp message types are turned into agent input', () => {
  assert.deepEqual(wa.extractInput({ type: 'location', location: { latitude: 29.08, longitude: 48.13, name: 'Home', address: 'Fahaheel' } }), {
    text: '',
    location: { lat: 29.08, lng: 48.13, label: 'Home, Fahaheel' },
  });
  assert.deepEqual(wa.extractInput({ type: 'image', image: { id: 'm1', caption: 'I want this one' } }), { text: 'I want this one' });
  assert.deepEqual(wa.extractInput({ type: 'sticker', sticker: { id: 'm2' } }), { text: '', unsupported: true });
});

const listOf = (message) => message.body.interactive.action.sections.flatMap((s) => s.rows);

test('a first greeting gets the welcome and the main menu list, without calling the model', async () => {
  await handleInbound({ phone: PHONE, text: 'السلام عليكم' });
  const [welcome] = sentMessages(calls).filter((m) => m.to === PHONE);
  assert.equal(welcome.body.interactive.type, 'list');
  assert.match(welcome.text, /هلا والله ومرحبا فيك في مدورة/);
  assert.deepEqual(listOf(welcome).map((r) => r.id), ['menu:browse', 'menu:pickup', 'menu:track', 'menu:pay', 'menu:complaint', 'menu:team']);
  assert.equal(prompts.length, 0);

  // A greeting later in the conversation gets the welcome and menu again, in the language it was said in.
  await handleInbound({ phone: PHONE, text: 'Hello' });
  const again = sentMessages(calls).filter((m) => m.to === PHONE).at(-1);
  assert.match(again.text, /Welcome to Modawrah/);
  assert.equal(again.body.interactive.type, 'list');
  assert.equal(prompts.length, 0);

  // Anything more than a greeting goes to the agent.
  modelTurns.push(turn('en', 'Sure! What would you like?'));
  await handleInbound({ phone: PHONE, text: 'Hello, I want to order dinner' });
  assert.equal(prompts.length, 1);
});

test('the catalogue: the whole menu as text, then categories list → items with prices → tapping an item asks the agent for it with its photo', async () => {
  sessions.get(PHONE).greeted = true;
  await handleInbound({ phone: PHONE, replyId: 'menu:browse', text: 'Browse the menu' });
  const [whole, categories] = sentMessages(calls).slice(-2);
  // Every item a customer can order, with its price, inside the chat; the unavailable one is left out.
  assert.equal(whole.text, '📋 *Our menu*\n\n*Mains*\n• Chicken Shawarma — 1.500 KWD\n\n*Drinks*\n• Cola — 0.500 KWD');
  assert.equal(categories.text, 'To order, type or send a voice note, for example: "2 Chicken Shawarma and 1 Cola".\nOr tap *Categories* and pick what you want.');
  assert.deepEqual(listOf(categories).map((r) => [r.id, r.title]), [['cat:cat-1:0', 'Mains'], ['cat:cat-2:0', 'Drinks']]);
  assert.equal(calls.some((c) => c.url.includes('openai')), false, 'no model call for showing the menu');

  await handleInbound({ phone: PHONE, replyId: 'cat:cat-1:0', text: 'Mains' });
  const items = sentMessages(calls).at(-1);
  assert.match(items.text, /Mains — tap an item/);
  assert.deepEqual(listOf(items).map((r) => [r.id, r.title, r.description]), [['item:item-shawarma', 'Chicken Shawarma', '1.500\u00A0KWD']]);

  modelTurns.push(turn('en', 'Great choice! Garlic or tahini?'));
  await handleInbound({ phone: PHONE, replyId: 'item:item-shawarma', text: 'Chicken Shawarma' });
  assert.equal(prompts[0].messages.at(-1).content, "I'd like Chicken Shawarma");
  const out = sentMessages(calls).slice(-2);
  assert.deepEqual(out.map((m) => m.type), ['image', 'text']);
  assert.equal(out[0].body.image.caption, 'Chicken Shawarma — 1.500\u00A0KWD');
});

test('the menu in the chat is in the customer\'s language', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar' });
  await handleInbound({ phone: PHONE, text: 'منيو' });
  const [whole, categories] = sentMessages(calls).slice(-2);
  assert.equal(whole.text, '📋 *المنيو*\n\n*الأطباق الرئيسية*\n• شاورما دجاج — 1.500 د.ك\n\n*Drinks*\n• كولا — 0.500 د.ك');
  assert.match(categories.text, /«2 شاورما دجاج و1 كولا»/);
  assert.equal(categories.body.interactive.action.button, 'الأقسام');
});

test('a menu too long for one WhatsApp message is cut between items, and nothing is lost', async () => {
  const big = Array.from({ length: 6 }, (_, c) => ({
    id: `c${c}`,
    nameEn: `Category ${c + 1}`,
    items: Array.from({ length: 40 }, (_, i) => ({ id: `c${c}i${i}`, nameEn: `A dish with quite a long name, number ${c + 1}-${i + 1}`, price: '1.250', options: [] })),
  }));
  calls = mockFetch({ 'GET /categories': () => ({ json: big }), 'POST /12345/messages': () => ({ json: {} }) });
  mdawra.clearCache('menu');
  try {
    sessions.get(PHONE).greeted = true;
    await handleInbound({ phone: PHONE, text: 'menu' });
    const sent = sentMessages(calls);
    const texts = sent.filter((m) => m.type === 'text');
    assert.ok(texts.length > 1, 'more than one message');
    assert.ok(texts.every((m) => m.text.length <= 4096), 'each within WhatsApp\'s limit');
    const all = texts.map((m) => m.text).join('\n');
    assert.equal((all.match(/^• /gm) || []).length, 240, 'every item is listed once');
    assert.equal((all.match(/^\*Category \d\*$/gm) || []).length, 6, 'every category heading is there');
    assert.equal(sent.at(-1).body.interactive.type, 'list', 'the list with its button comes last');
  } finally {
    mdawra.clearCache('menu');
  }
});

test('asked in their own words, the agent\'s line comes with the whole menu and how to order from it', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  modelTurns.push(turn('en', 'Here is everything we have.', { action: 'browse_menu' }));
  await handleInbound({ phone: PHONE, text: 'what do you guys sell?' });
  const [whole, categories] = sentMessages(calls).slice(-2);
  assert.match(whole.text, /^📋 \*Our menu\*\n\n\*Mains\*\n• Chicken Shawarma — 1\.500 KWD/);
  assert.match(categories.text, /^Here is everything we have\.\n\nTo order, type or send a voice note/);
  assert.equal(categories.body.interactive.type, 'list');
});

test('long categories are paged with a "More items" row', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `i${i + 1}`, nameEn: `Item ${i + 1}`, price: '1', options: [] }));
  calls = mockFetch({ 'GET /categories': () => ({ json: [{ id: 'big', nameEn: 'Big', items: many }] }), 'POST /12345/messages': () => ({ json: {} }) });
  sessions.get(PHONE).greeted = true;
  await handleInbound({ phone: PHONE, replyId: 'cat:big:0', text: 'Big' });
  let rows = listOf(sentMessages(calls).at(-1));
  assert.equal(rows.length, 10);
  assert.deepEqual(rows.at(-1), { id: 'cat:big:1', title: 'More items…' });
  await handleInbound({ phone: PHONE, replyId: 'cat:big:1', text: 'More items…' });
  rows = listOf(sentMessages(calls).at(-1));
  assert.deepEqual(rows.map((r) => r.id), ['item:i10', 'item:i11', 'item:i12']);
});

test('"link" sends a payment link for the exact amount of the open order, switching a cash order to online', async () => {
  sessions.get(PHONE).greeted = true;
  await handleInbound({ phone: PHONE, text: 'link' });
  assert.match(sentTexts(calls).at(-1).text, /no order waiting for payment/);

  orders.track({ order: { id: 'order-1', orderNumber: 'MD-1001', status: 'CONFIRMED', total: '7.250', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'CASH' });
  await handleInbound({ phone: PHONE, text: 'Link' });
  const reply = sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text;
  assert.match(reply, /Order MD-1001 is reserved — total 7\.250 KWD/);
  assert.match(reply, /https:\/\/agent\.test\/payments\/mock\/pay\?ref=order-1/);
  const entry = orders.get('order-1');
  assert.equal(entry.paymentMethod, 'ONLINE');
  assert.equal(entry.paid, false);
  assert.match(sentTexts(calls).filter((m) => m.to === KITCHEN).at(-1).text, /MD-1001: customer switched to online payment/);

  // Asking again re-sends the same link rather than creating a second invoice.
  await handleInbound({ phone: PHONE, text: 'رابط' });
  assert.match(sentTexts(calls).at(-1).text, /ref=order-1/);
  assert.equal(sentTexts(calls).filter((m) => m.to === KITCHEN).length, 1);
});

test('"link" while an order is still being put together reviews it with online payment first', async () => {
  Object.assign(sessions.get(PHONE), {
    greeted: true,
    lang: 'en',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null },
    orderType: 'DELIVERY',
    paymentMethod: 'CASH',
  });
  await handleInbound({ phone: PHONE, replyId: 'menu:pay', text: 'Payment link' });
  const review = sentMessages(calls).at(-1);
  assert.match(review.text, /Payment: payment link \(KNET or card\)/);
  assert.equal(review.body.interactive.type, 'button');
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders[0].paymentMethod, 'KNET');
  assert.match(sentTexts(calls).at(-1).text, /Order MD-1001 is reserved — total 4\.000 KWD\.\n2 × Chicken Shawarma \(Garlic\)\nPay securely/);
});

test('asking for cash under the order summary does not place the order: the summary comes again, then a yes places it', async () => {
  const before = { methods: settings.paymentMethods, online: settings.onlinePayment, provider: config.payment.provider };
  Object.assign(settings, { paymentMethods: 'KNET,APPLE_PAY', onlinePayment: 'true' });
  config.payment.provider = 'website';
  try {
    Object.assign(sessions.get(PHONE), {
      greeted: true,
      lang: 'en',
      cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
      customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null },
      orderType: 'DELIVERY',
    });
    modelTurns.push(turn('en', 'Sure.', { action: 'place_order' }));
    await handleInbound({ phone: PHONE, text: "that's all" });
    assert.ok(sessions.get(PHONE).review);

    // The model answers a cash question with CASH and "place_order", as its instructions for link-only payment say.
    modelTurns.push(turn('en', 'Payment is by link only.', { paymentMethod: 'CASH', action: 'place_order' }));
    await handleInbound({ phone: PHONE, text: 'can I pay cash when it arrives?' });
    assert.equal(createdOrders.length, 0, 'a question about cash is not a yes');
    assert.match(sentMessages(calls).at(-1).text, /Please check your order:[\s\S]*\(cash is not available\)/);

    // Told once: a plain yes to that summary places it. The model is not asked.
    await handleInbound({ phone: PHONE, text: 'ok yes' });
    assert.equal(createdOrders.length, 1);
    assert.equal(createdOrders[0].paymentMethod, 'APPLE_PAY');
  } finally {
    Object.assign(settings, { paymentMethods: before.methods, onlinePayment: before.online });
    if (before.online === undefined) delete settings.onlinePayment;
    config.payment.provider = before.provider;
  }
});

test('asking to pay cash where the restaurant only takes KNET: the review says cash is not available', async () => {
  // As live: payments through the website, which takes KNET and Apple Pay only.
  const before = { methods: settings.paymentMethods, online: settings.onlinePayment, provider: config.payment.provider };
  Object.assign(settings, { paymentMethods: 'KNET,APPLE_PAY', onlinePayment: 'true' });
  config.payment.provider = 'website';
  try {
    Object.assign(sessions.get(PHONE), {
      greeted: true,
      lang: 'en',
      cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
      customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null },
      orderType: 'DELIVERY',
    });
    modelTurns.push(turn('en', 'Sure.', { paymentMethod: 'CASH', action: 'place_order' }));
    await handleInbound({ phone: PHONE, text: "that's all, cash please" });
    assert.match(sentMessages(calls).at(-1).text, /Payment: payment link \(KNET or Apple Pay\) \(cash is not available\)/);
    // The order goes to the website as APPLE_PAY, which opens its payment page with every method (KNET included).
    await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
    assert.equal(createdOrders[0].paymentMethod, 'APPLE_PAY');
  } finally {
    Object.assign(settings, { paymentMethods: before.methods, onlinePayment: before.online });
    if (before.online === undefined) delete settings.onlinePayment;
    config.payment.provider = before.provider;
  }
});

test('complaint from the menu: the next message (text or voice) is logged with a reference and the team is alerted', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar', lastOrderNumber: 'MD-1001' });
  await handleInbound({ phone: PHONE, replyId: 'menu:complaint', text: 'شكوى / مساعدة' });
  assert.match(sentTexts(calls).at(-1).text, /وصف لي المشكلة/);

  await handleInbound({ phone: PHONE, audioId: 'media-1', mimeType: 'audio/ogg' });
  // The reference is the date and time (C-MMDD-HHMM): it stays unique when the service restarts without a disk.
  const [{ ref }] = orders.listComplaints();
  assert.match(ref, /^C-\d{4}-\d{4}$/);
  assert.ok(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text.includes(`تم تسجيل شكواك برقم ${ref}`));
  assert.ok(sentTexts(calls).filter((m) => m.to === KITCHEN).at(-1).text.includes(`Complaint ${ref} from 96550001111 (order MD-1001): "أبي شاورما دجاج ثنتين بثوم"`));
  assert.deepEqual(orders.listComplaints().map((c) => [c.orderNumber, c.status]), [['MD-1001', 'OPEN']]);
  assert.equal(prompts.length, 0);
});

test('complaint references do not repeat: the date and time, and a letter for a second one in the same minute', () => {
  const now = new Date('2026-12-09T04:42:10Z'); // 07:42 in Kuwait
  const refs = [1, 2, 3].map(() => orders.recordComplaint({ phone: PHONE, text: 'cold food', now }).ref);
  assert.deepEqual(refs, ['C-1209-0742', 'C-1209-0742b', 'C-1209-0742c']);
  // After a restart on a host without a disk the list is empty again: the next reference is still a new one.
  orders.clearAll();
  assert.equal(orders.recordComplaint({ phone: PHONE, text: 'late', now: new Date('2026-12-09T04:43:00Z') }).ref, 'C-1209-0743');
});

test('free text or voice reaches the same features through the agent: complaint, payment link, menus, tracking', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar' });
  modelTurns.push(
    turn('ar', 'نعتذر منك!', { action: 'complaint', complaint: 'الأكل وصل بارد' }),
    turn('ar', 'أكيد.', { action: 'payment_link' }),
    turn('ar', 'تفضل القائمة.', { action: 'show_menu' }),
    turn('ar', 'تفضل الأقسام.', { action: 'browse_menu' }),
    turn('ar', 'لحظة أشوف.', { action: 'order_status' }),
  );
  await handleInbound({ phone: PHONE, text: 'الأكل وصلني بارد' });
  assert.equal(sentTexts(calls).at(-1).text, `نعتذر منك وايد على هالشي 🙏\n\nتم تسجيل شكواك برقم ${orders.listComplaints()[0].ref}. فريقنا بيراجعها ويتواصل معك قريب.`);
  assert.equal(orders.listComplaints()[0].text, 'الأكل وصل بارد');

  await handleInbound({ phone: PHONE, audioId: 'media-1', mimeType: 'audio/ogg' });
  assert.match(sentTexts(calls).at(-1).text, /ما عندك طلب ينتظر الدفع/);

  await handleInbound({ phone: PHONE, text: 'شنو الخيارات؟' });
  assert.deepEqual(listOf(sentMessages(calls).at(-1)).map((r) => r.id)[0], 'menu:browse');
  await handleInbound({ phone: PHONE, text: 'أبي أشوف المنيو' });
  assert.deepEqual(listOf(sentMessages(calls).at(-1)).map((r) => r.id), ['cat:cat-1:0', 'cat:cat-2:0']);

  sessions.get(PHONE).lastOrderId = 'order-1';
  orderStatus = 'OUT_FOR_DELIVERY';
  await handleInbound({ phone: PHONE, text: 'وين طلبي؟' });
  assert.match(sentTexts(calls).at(-1).text, /آخر طلب لك MD-1001 حالته الآن: طالع للتوصيل/);
});

test('every dashboard status change reaches the customer, including Out for delivery and Reached', async () => {
  orders.track({ order: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4', orderType: 'DELIVERY' }, phone: PHONE, lang: 'ar', paymentMethod: 'CASH' });
  for (const status of ['PREPARING', 'OUT_FOR_DELIVERY', 'REACHED', 'DELIVERED']) {
    orderStatus = status;
    await orders.pollOnce();
  }
  const texts = sentTexts(calls).filter((m) => m.to === PHONE).map((m) => m.text);
  assert.deepEqual(texts, ['الطلب MD-1001 قيد التجهيز.', 'طلبك MD-1001 طلع للتوصيل 🛵', 'المندوب وصل عند موقعك بالطلب MD-1001.', 'تم توصيل الطلب MD-1001.']);
});

test('"Pickup branches" lists every branch with open/closed, hours and prep time; broken Arabic names fall back to English', async () => {
  branches = [JAHRA, ARDIYA];
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar' });
  await handleInbound({ phone: PHONE, replyId: 'menu:pickup', text: 'فروع الاستلام' });
  const list = sentMessages(calls).at(-1);
  assert.match(list.text, /اختر الفرع اللي تبي تستلم منه/);
  assert.deepEqual(listOf(list).map((r) => [r.id, r.title, r.description]), [
    // Each row's description is a line of its own: one with a number starts with a right-to-left mark.
    ['branch:b-jahra', 'Al Jahra', '\u200Fمفتوح الحين · 24 ساعة · جاهز خلال ~25 دقيقة'],
    ['branch:b-ardiya', 'العارضية', '\u200Fمسكّر الحين · جاهز خلال ~30 دقيقة'],
  ]);
});

test('asked for a branch location without a pin yet: its address and the restaurant\'s own Google Maps link, and the order is untouched', async () => {
  branches = [JAHRA, ARDIYA];
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  modelTurns.push(turn('en', 'Here is the Jahra branch', { action: 'branch_location', locationBranch: 1 }));
  await handleInbound({ phone: PHONE, text: 'Where is your Jahra branch?' });
  const reply = sentTexts(calls).at(-1).text;
  assert.match(reply, /Al Jahra: Block 3, Street 10\nhttps:\/\/maps\.app\.goo\.gl\/eadptw3iVv1mGLN46$/);
  assert.equal(sessions.get(PHONE).orderType, null, 'asking where a branch is does not make the order pickup');
  assert.equal(sentMessages(calls).filter((m) => m.type === 'location').length, 0);
});

test('a branch we have no link for gets a Google Maps search for its address', async () => {
  branches = [{ ...JAHRA, id: 'b-new', nameEn: 'Salmiya', addressEn: 'Cooperative Society – B2' }, { ...JAHRA, id: 'b-ardiya', nameEn: 'Al Ardiya', addressEn: 'Block 1' }, { ...JAHRA, id: 'b-sabah', nameEn: 'Sabah Al Ahmed', addressEn: 'Co-op B2' }];
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  modelTurns.push(turn('en', 'Here it is', { action: 'branch_location', locationBranch: null }));
  await handleInbound({ phone: PHONE, text: 'Where are your branches?' });
  const reply = sentTexts(calls).at(-1).text;
  assert.match(reply, /Salmiya: Cooperative Society – B2\nhttps:\/\/www\.google\.com\/maps\/search\/\?api=1&query=Cooperative%20Society%2C%20Salmiya%2C%20Kuwait/);
  assert.match(reply, /Al Ardiya: Block 1\nhttps:\/\/maps\.app\.goo\.gl\/aEdBtXKmx4DEbPmm9$/);
  // Sabah Al Ahmed's Google page says "Permanently closed", so it goes as a pin and its link is never sent.
  assert.doesNotMatch(reply, /jAuHnMwqUrwntckB9/);
  const pin = sentMessages(calls).find((m) => m.type === 'location');
  assert.deepEqual(pin.body.location, { latitude: 28.7951374, longitude: 48.0570789, name: 'Sabah Al Ahmed', address: 'Co-op B2' });
});

test('BRANCH_LOCATIONS turns a branch into a map pin or replaces its link, without touching the others', async () => {
  const { parseBranchLocations } = await import('../src/branchLocations.js');
  const placePage = 'https://www.google.com/maps/place/B2/@28.7601,48.0102,17z/data=!3m1!4b1!4m6!3m5!1s0x3fce575f26aec6d3:0x7d6a201d97b91c94!8m2!3d28.7587312!4d48.0167921!16s%2Fg%2F11abc?entry=ttu&g_ep=EgoyMDI2';
  assert.deepEqual(parseBranchLocations(`Sabah Al Ahmed = ${placePage} | al jahra=29.3356, 47.6442\nAl Ardiya=https://maps.app.goo.gl/new | broken | Nowhere=95.0,48.0`), {
    pins: { 'sabah al ahmed': { lat: 28.7587312, lng: 48.0167921 }, 'al jahra': { lat: 29.3356, lng: 47.6442 } },
    links: { 'al ardiya': 'https://maps.app.goo.gl/new' },
  });

  const SABAH = { ...JAHRA, id: 'b-sabah', nameEn: 'Sabah Al Ahmed', addressEn: 'Co-op B2' };
  config.branchLocations = `Sabah Al Ahmed=${placePage} | Al Ardiya=https://maps.app.goo.gl/new`;
  try {
    branches = [JAHRA, { ...ARDIYA, addressEn: '5th Ring Road' }, SABAH];
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    modelTurns.push(turn('en', 'Here they are', { action: 'branch_location', locationBranch: null }));
    await handleInbound({ phone: PHONE, text: 'Where are your branches?' });
    // The pin carries our own name and address: no Google page, so no label from somebody else's listing.
    const pins = sentMessages(calls).filter((m) => m.type === 'location');
    assert.deepEqual(pins.map((p) => p.body.location), [{ latitude: 28.7587312, longitude: 48.0167921, name: 'Sabah Al Ahmed', address: 'Co-op B2' }]);
    const reply = sentTexts(calls).at(-1).text;
    assert.match(reply, /Al Jahra: Block 3, Street 10\nhttps:\/\/maps\.app\.goo\.gl\/eadptw3iVv1mGLN46/);
    assert.match(reply, /Al Ardiya: 5th Ring Road\nhttps:\/\/maps\.app\.goo\.gl\/new$/);
    assert.doesNotMatch(reply, /jAuHnMwqUrwntckB9|Sabah/);
  } finally {
    config.branchLocations = '';
  }
});

test('a branch with a pin is sent as a WhatsApp location message', async () => {
  const { BRANCH_PINS } = await import('../src/branchLocations.js');
  BRANCH_PINS['al jahra'] = { lat: 29.33, lng: 47.66 };
  try {
    branches = [JAHRA, ARDIYA];
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    modelTurns.push(turn('en', 'Here you go', { action: 'branch_location', locationBranch: 1 }));
    await handleInbound({ phone: PHONE, text: 'Send me the Jahra location' });
    const pin = sentMessages(calls).find((m) => m.type === 'location');
    assert.deepEqual(pin.body.location, { latitude: 29.33, longitude: 47.66, name: 'Al Jahra', address: 'Block 3, Street 10' });
    assert.doesNotMatch(sentTexts(calls).at(-1).text, /google\.com\/maps/);
  } finally {
    delete BRANCH_PINS['al jahra'];
  }
});

test('tapping a branch makes the order pickup from it; review, order payload, kitchen and "ready" message all name it', async () => {
  branches = [JAHRA, ARDIYA];
  Object.assign(sessions.get(PHONE), {
    greeted: true,
    lang: 'en',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    customer: { name: 'Sara', area: null, block: null, street: null, building: null, notes: null },
    paymentMethod: 'CASH',
  });
  await handleInbound({ phone: PHONE, replyId: 'branch:b-jahra', text: 'Al Jahra' });
  const chosen = sentMessages(calls).at(-1);
  assert.match(chosen.text, /📍 Al Jahra branch\nToday: open 24 hours\nOpen now — your order is ready about 25 minutes after you confirm it\.\nBlock 3, Street 10\n☎️ \+965 2200 1111/);
  assert.deepEqual(chosen.body.interactive.action.buttons.map((b) => b.reply.id), ['menu:browse', 'menu:pickup', 'order:review']);
  assert.equal(sessions.get(PHONE).orderType, 'PICKUP');

  // No address is needed for pickup: "Review my order" goes straight to the summary.
  await handleInbound({ phone: PHONE, replyId: 'order:review', text: 'Review my order' });
  assert.match(sentMessages(calls).at(-1).text, /Pickup from our Al Jahra branch \(ready about 25 min after you confirm\)\nPayment: cash at pickup/);
  assert.doesNotMatch(sentMessages(calls).at(-1).text, /Delivery fee/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders[0].orderType, 'PICKUP');
  assert.equal(createdOrders[0].pickupLocationId, 'b-jahra');
  assert.equal(createdOrders[0].address, undefined);
  assert.match(sentTexts(calls).filter((m) => m.to === KITCHEN).at(-1).text, /PICKUP — Al Jahra branch/);

  const entry = orders.get('order-1');
  entry.orderType = 'PICKUP';
  orderStatus = 'READY';
  await orders.pollOnce();
  assert.match(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text, /Order MD-1001 is ready for pickup at our Al Jahra branch!/);
});

test('by text or voice: the agent picks the branch by number, and pickup without a branch asks which one', async () => {
  branches = [JAHRA, ARDIYA];
  Object.assign(sessions.get(PHONE), {
    greeted: true,
    lang: 'ar',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    customer: { name: 'Sara', area: null, block: null, street: null, building: null, notes: null },
    paymentMethod: 'CASH',
  });
  modelTurns.push(
    turn('ar', 'تمام.', { orderType: 'PICKUP', action: 'place_order' }),
    turn('ar', 'حلو، الجهراء.', { pickupBranch: 1, action: 'place_order' }),
  );
  await handleInbound({ phone: PHONE, text: 'باخذه استلام' });
  assert.match(prompts[0].messages[0].content, /PICKUP BRANCHES[\s\S]*\[1\] Al Jahra — OPEN now, today 24h, ready ~25 min[\s\S]*\[2\] Al Ardiya \/ العارضية — CLOSED now, today closed, ready ~30 min/);
  assert.match(sentTexts(calls).at(-1).text, /قبل تأكيد الطلب أحتاج: أي فرع تبي تستلم منه/);

  await handleInbound({ phone: PHONE, text: 'من الجهراء' });
  assert.equal(sessions.get(PHONE).pickupLocationId, 'b-jahra');
  assert.match(sentMessages(calls).at(-1).text, /استلام من فرع Al Jahra \(يكون جاهز تقريباً بعد 25 دقيقة من التأكيد\)/);
});

test('a closed branch cannot take the order; the customer is told when it opens', async () => {
  branches = [JAHRA, ARDIYA];
  Object.assign(sessions.get(PHONE), {
    greeted: true,
    lang: 'en',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    customer: { name: 'Sara', area: null, block: null, street: null, building: null, notes: null },
    orderType: 'PICKUP',
    pickupLocationId: 'b-ardiya',
    paymentMethod: 'CASH',
  });
  modelTurns.push(turn('en', 'Let me check.', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.match(sentTexts(calls).at(-1).text, /Our Al Ardiya branch is closed right now\. Please choose another branch or order for delivery\./);
  assert.equal(createdOrders.length, 0);
});

test('switching to delivery drops the chosen branch', async () => {
  branches = [JAHRA];
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', orderType: 'PICKUP', pickupLocationId: 'b-jahra' });
  modelTurns.push(turn('en', 'Delivery it is. What is your address?', { orderType: 'DELIVERY' }));
  await handleInbound({ phone: PHONE, text: 'actually deliver it please' });
  assert.equal(sessions.get(PHONE).pickupLocationId, null);
});

test('place_order with missing details asks for them instead of calling the API', async () => {
  modelTurns.push(turn('en', 'Placing it.', { add: [{ item: 2, quantity: 4, options: [] }], action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'four colas, order now' });
  assert.equal(createdOrders.length, 0);
  // Only the system speaks: the model's "Placing it." must not appear next to "I still need…". The cart changed in
  // this message, so it is shown above what is missing.
  assert.equal(sentTexts(calls)[0].text, '4 × Cola: 4 × 0.500 KWD = 2.000 KWD\n\nIn your cart now: 4 × Cola\nSubtotal: 2.000 KWD\n\nBefore I place the order I still need: your name, delivery or pickup, how you want to pay.');
});

test('the message that completes the order details brings the summary, not another question', async () => {
  branches = [JAHRA];
  Object.assign(sessions.get(PHONE), {
    greeted: true,
    lang: 'ar',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    orderType: 'PICKUP',
    pickupLocationId: 'b-jahra',
  });
  modelTurns.push(turn('ar', 'تمام عبدالله. شنو عنوانك؟', { customer: { name: 'عبدالله', area: null, block: null, street: null, building: null, notes: null }, paymentMethod: 'CASH' }));
  await handleInbound({ phone: PHONE, text: 'اسمي عبدالله والدفع كاش' });
  const reply = sentMessages(calls).at(-1);
  assert.match(reply.text, /^راجع طلبك لو سمحت:/);
  assert.doesNotMatch(reply.text, /عنوانك/);
  assert.equal(reply.body.interactive.type, 'button');

  // An item added while that summary is on the table: the new summary follows by itself, with new buttons.
  const first = confirmId();
  modelTurns.push(turn('ar', 'ضفت لك كولا.', { add: [{ item: 2, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'وكولا' });
  const again = sentMessages(calls).at(-1);
  assert.match(again.text, /^راجع طلبك لو سمحت:\n1\. شاورما دجاج \(ثوم\) × 2 — 3\.000 د\.ك\n2\. كولا × 1 — 0\.500 د\.ك/);
  assert.equal(again.body.interactive.type, 'button');
  assert.notEqual(confirmId(), first);
});

test('a blocked order is never announced as placed: minimum order and old Confirm buttons get the real status', async () => {
  Object.assign(sessions.get(PHONE), {
    greeted: true,
    lang: 'en',
    cart: [{ menuItemId: 'item-cola', quantity: 1, optionIds: [] }],
    customer: { name: 'Ali', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null },
    orderType: 'DELIVERY',
    paymentMethod: 'CASH',
  });
  modelTurns.push(turn('en', 'Your order has been placed successfully!', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.equal(sentTexts(calls).at(-1).text, 'The minimum order is 2.000 KWD — shall I add something else?');

  // An old Confirm button does not reach the model: it gets the same real status.
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(sentTexts(calls).at(-1).text, 'The minimum order is 2.000 KWD — shall I add something else?');
  assert.equal(createdOrders.length, 0);
  assert.equal(prompts.length, 1);
});

test('a not-received reply alerts the kitchen', async () => {
  orders.track({ order: { id: 'order-9', orderNumber: 'MD-9', status: 'DELIVERED', total: '3', orderType: 'DELIVERY' }, phone: PHONE, lang: 'ar', paymentMethod: 'CASH' });
  await handleInbound({ phone: PHONE, replyId: 'notreceived:order-9', text: 'ليس بعد' });
  const texts = sentTexts(calls);
  assert.match(texts.find((m) => m.to === KITCHEN).text, /MD-9 NOT received/);
  assert.match(texts.find((m) => m.to === PHONE).text, /نعتذر منك/);
  assert.equal(orders.get('order-9'), null);
});

// Delivery zones as the website's GET /zones returns them.
const ZONE = (nameEn, nameAr, extra = {}) => ({ id: `z-${nameEn}`, nameEn, nameAr, branchId: 'b-jahra', deliveryFee: 0.5, minimumOrder: 2, etaMinutes: 35, isActive: true, branch: { id: 'b-jahra', nameEn: 'Al Jahra', openNow: true, nextOpen: null }, ...extra });
const deliverySession = (area) => ({
  greeted: true,
  lang: 'en',
  cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
  customer: { name: 'Sara', area, block: '3', street: '10', building: '5', notes: null },
  orderType: 'DELIVERY',
  paymentMethod: 'CASH',
});

test('with zones, an uncovered area is refused kindly with the list of areas and the pickup option', async () => {
  zones = [ZONE('Jahra', 'الجهراء'), ZONE('Ardiya', 'العارضية')];
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  modelTurns.push(turn('en', 'Placing it now!', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.equal(sentTexts(calls).at(-1).text, 'Sorry, we do not deliver to Salmiya yet. We deliver to: Jahra, Ardiya. You can also pick up your order from one of our branches.');
  assert.equal(createdOrders.length, 0);
  // Areas on the same terms are listed together, with the terms written once.
  assert.match(prompts[0].messages[0].content, /DELIVERY AREAS[^\n]*\n- Areas served by Al Jahra, OPEN now, delivery fee 0\.500 KWD, minimum 2\.000 KWD, ~35 min: Jahra \/ الجهراء; Ardiya \/ العارضية\n/);
});

test('a covered area (typed in Arabic) uses the zone fee, and the order carries the zone', async () => {
  zones = [ZONE('Jahra', 'الجهراء', { deliveryFee: 0.25 })];
  Object.assign(sessions.get(PHONE), deliverySession('الجهراء'));
  modelTurns.push(turn('en', 'Here is your order.', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.match(sentMessages(calls).at(-1).text, /Delivery fee: 0\.250 KWD/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders[0].zoneId, 'z-Jahra');
  assert.equal(createdOrders[0].area, 'Jahra');
});

test('a closed zone branch and the zone minimum are enforced before anything is placed', async () => {
  zones = [ZONE('Jahra', 'الجهراء', { branch: { id: 'b-jahra', nameEn: 'Al Jahra', openNow: false, nextOpen: { time: '13:00', daysAhead: 0 } } })];
  Object.assign(sessions.get(PHONE), deliverySession('Jahra'));
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  // With the offer to keep the order and send it to the customer to confirm at opening (its buttons).
  const closedReply = sentMessages(calls).at(-1);
  assert.match(closedReply.text, /^The branch that delivers to Jahra is closed right now and opens at 13:00\. You can order for later once it opens\.\n\nI can keep your order and send it to you to confirm as soon as we open \((today|tomorrow) at 13:00\)\./);
  assert.deepEqual(closedReply.body.interactive.action.buttons.map((b) => b.reply.id), ['schedule:open', 'schedule:no']);

  zones = [ZONE('Jahra', 'الجهراء', { minimumOrder: 5 })];
  mdawra.clearCache();
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.equal(sentTexts(calls).at(-1).text, 'The minimum order is 5.000 KWD — shall I add something else?');
  assert.equal(createdOrders.length, 0);
});

test('two taps on Confirm order, fired together, place the order once; the second tap gets the order status', async () => {
  Object.assign(sessions.get(PHONE), {
    greeted: true,
    lang: 'en',
    cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }],
    customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null },
    orderType: 'DELIVERY',
    paymentMethod: 'CASH',
  });
  await openReview();
  await Promise.all([
    handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }),
    handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }),
  ]);
  assert.equal(createdOrders.length, 1);
  const toCustomer = sentTexts(calls).filter((m) => m.to === PHONE).map((m) => m.text);
  assert.match(toCustomer.at(-2), /Order MD-1001/);
  assert.equal(toCustomer.at(-1), 'Your last order MD-1001 is currently: received, waiting for the kitchen.');
});

test('messages from one customer are answered in the order they arrived, and a failed one does not block the next', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  modelTurns.push(turn('en', 'First answer.'), turn('en', 'Second answer.'));
  const first = handleInbound({ phone: PHONE, text: 'what is in the shawarma' });
  const second = handleInbound({ phone: PHONE, text: 'and how long does delivery take' });
  await Promise.all([first, second]);
  assert.deepEqual(sentTexts(calls).filter((m) => m.to === PHONE).map((m) => m.text), ['First answer.', 'Second answer.']);

  // A message whose reply cannot be sent rejects, and the one after it is still handled.
  const mocked = globalThis.fetch;
  let failNext = true;
  globalThis.fetch = (url, init) => {
    if (failNext && String(url).includes('/12345/messages')) {
      failNext = false;
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'send refused' } }), { status: 400 }));
    }
    return mocked(url, init);
  };
  modelTurns.push(turn('en', 'Lost answer.'), turn('en', 'Third answer.'));
  const lost = handleInbound({ phone: PHONE, text: 'do you have desserts today' });
  const third = handleInbound({ phone: PHONE, text: 'and what about drinks' });
  await assert.rejects(lost, /send refused/);
  await third;
  assert.equal(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text, 'Third answer.');
});

test('the kitchen hears that an order was paid even when the message to the customer cannot be sent', async () => {
  const entry = orders.track({ order: { id: 'order-9', orderNumber: 'MD-9', status: 'PENDING', total: '5', orderType: 'PICKUP' }, phone: PHONE, lang: 'en', paymentMethod: 'ONLINE', paymentReference: 'order-9' });
  const mocked = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    String(url).includes('/12345/messages') && JSON.parse(init.body).to === PHONE
      ? Promise.resolve(new Response(JSON.stringify({ error: { message: 'Re-engagement message' } }), { status: 400 }))
      : mocked(url, init);
  await orders.markPaid(entry);
  assert.equal(entry.paid, true);
  assert.match(sentTexts(calls).find((m) => m.to === KITCHEN).text, /MD-9 PAID online/);
});

test('an order nobody closed is dropped from tracking after three days', async () => {
  const entry = orders.track({ order: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'CASH' });
  await orders.pollOnce();
  assert.ok(orders.get('order-1'), 'a fresh order stays tracked');
  entry.createdAt = Date.now() - 4 * 24 * 60 * 60 * 1000;
  await orders.pollOnce();
  assert.equal(orders.get('order-1'), null);
});

test('a flood from one number stops reaching the model after the hourly limit, with one notice', async () => {
  const limit = config.limits.messagesPerHour;
  config.limits.messagesPerHour = 3;
  try {
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    for (let i = 0; i < 3; i += 1) {
      modelTurns.push(turn('en', 'Noted.'));
      await handleInbound({ phone: PHONE, text: `message ${i}` });
    }
    assert.equal(prompts.length, 3);
    await handleInbound({ phone: PHONE, text: 'message 3' });
    await handleInbound({ phone: PHONE, text: 'message 4' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(prompts.length, 3, 'no model call over the limit');
    assert.equal(sentTexts(calls).filter((m) => /pausing/.test(m.text)).length, 1, 'one notice, not one per message');
    // Another customer is not affected.
    modelTurns.push(turn('en', 'Hello!'));
    Object.assign(sessions.get('96550002222'), { greeted: true, lang: 'en' });
    await handleInbound({ phone: '96550002222', text: 'one chicken shawarma please' });
    assert.equal(prompts.length, 4);
  } finally {
    config.limits.messagesPerHour = limit;
  }
});

test('a voice note over the size cap is never sent for transcription', async () => {
  const cap = config.limits.maxVoiceBytes;
  config.limits.maxVoiceBytes = 4;
  try {
    await handleInbound({ phone: PHONE, audioId: 'media-1', mimeType: 'audio/ogg' });
    assert.equal(calls.filter((c) => c.url.includes('/audio/transcriptions')).length, 0);
    assert.equal(prompts.length, 0);
    assert.match(sentTexts(calls).at(-1).text, /too long/);
  } finally {
    config.limits.maxVoiceBytes = cap;
  }
});

// Promo codes as the website's GET /promotions returns them.
const PROMOS = [
  { id: 'p1', code: 'MDAWRA2', titleEn: '2 KD off your next order', titleAr: 'خصم ٢ د.ك على طلبك القادم', type: 'FIXED', value: '2', minOrder: '6', maxDiscount: null },
  { id: 'p2', code: 'FREEDEL', titleEn: 'Free delivery', titleAr: 'توصيل مجاني', type: 'FREE_DELIVERY', value: '0', minOrder: '2', maxDiscount: null },
];

test('a promo code is checked against the website, shown in the summary with the total, and sent with the order', async () => {
  promotions = PROMOS;
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  modelTurns.push(turn('en', 'Let me add that.', { promoCode: 'freedel' }));
  await handleInbound({ phone: PHONE, text: 'I have a code, freedel' });
  assert.equal(sentTexts(calls).at(-1).text, 'Let me add that.\n\nCode FREEDEL is added (Free delivery). You will see it in your order summary.');
  assert.match(prompts[0].messages[0].content, /OFFERS \(promo codes\)\n- MDAWRA2: 2\.000 KWD off on orders of 6\.000 KWD or more/);

  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'that is all' });
  const review = sentMessages(calls).at(-1).text;
  assert.match(review, /Subtotal: 3\.000 KWD\nDelivery fee: free with code FREEDEL\n/);
  assert.match(review, /\nTotal: 3\.000 KWD\n/);
  assert.match(prompts[1].messages[0].content, /promo code: FREEDEL/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders[0].promoCode, 'FREEDEL');
  assert.equal(sessions.get(PHONE).promoCode, null, 'the code belongs to that order only');
});

test('a code below its minimum order is explained and not sent; an unknown code is refused in fixed words', async () => {
  promotions = PROMOS;
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  modelTurns.push(turn('en', 'Sure.', { promoCode: 'SUMMER' }));
  await handleInbound({ phone: PHONE, text: 'use code SUMMER' });
  assert.equal(sentTexts(calls).at(-1).text, 'Sure.\n\nSorry, the code "SUMMER" is not valid or has ended.');
  assert.equal(sessions.get(PHONE).promoCode, null);

  modelTurns.push(turn('en', 'Placing it!', { promoCode: 'mdawra 2', action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'then MDAWRA 2, and place it' });
  const review = sentMessages(calls).at(-1).text;
  assert.match(review, /Code MDAWRA2 is not applied: add 3\.000 KWD more to use it\.\nDelivery fee: 1\.000 KWD/);
  assert.match(review, /\nTotal: 4\.000 KWD\n/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.equal(createdOrders[0].promoCode, undefined, 'the website refuses an order whose code does not apply');
});

test('a discount comes off the total; if the website refuses the code, the order comes back without it and is not placed', async () => {
  promotions = PROMOS;
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { cart: [{ menuItemId: 'item-shawarma', quantity: 4, optionIds: ['opt-garlic'] }], promoCode: 'MDAWRA2' });
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  const review = sentMessages(calls).at(-1).text;
  assert.match(review, /Subtotal: 6\.000 KWD\nDiscount \(code MDAWRA2\): −2\.000 KWD\nDelivery fee: 1\.000 KWD/);
  assert.match(review, /\nTotal: 5\.000 KWD\n/);

  const mocked = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    String(url).endsWith('/orders') && init?.method === 'POST'
      ? Promise.resolve(new Response(JSON.stringify({ error: 'That promo code is not valid' }), { status: 404 }))
      : mocked(url, init);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  globalThis.fetch = mocked;
  const back = sentMessages(calls).at(-1).text;
  assert.match(back, /^The code MDAWRA2 is no longer valid, so I took it off\. Here is your order again:\n\nPlease check your order:/);
  assert.match(back, /\nTotal: 7\.000 KWD\n/);
  assert.equal(createdOrders.length, 0);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.equal(createdOrders[0].promoCode, undefined);
});

test('with PROMO_CODES=false the offers are not in the prompt and a code changes nothing', async () => {
  promotions = PROMOS;
  config.promoCodes = false;
  try {
    Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
    modelTurns.push(turn('en', 'We have no codes on WhatsApp.', { promoCode: 'FREEDEL', action: 'place_order' }));
    await handleInbound({ phone: PHONE, text: 'code FREEDEL please' });
    assert.doesNotMatch(prompts[0].messages[0].content, /OFFERS|FREEDEL/);
    assert.match(sentMessages(calls).at(-1).text, /Delivery fee: 1\.000 KWD/);
    assert.equal(sessions.get(PHONE).promoCode, null);
  } finally {
    config.promoCodes = true;
  }
});

test("a block with its own delivery fee is charged that fee, however the customer typed the block", async () => {
  zones = [ZONE('Sabah Al-Ahmad', 'صباح الأحمد', { blockFees: [{ block: '2', fee: 0.25 }] })];
  Object.assign(sessions.get(PHONE), deliverySession('Sabah Al-Ahmad'));
  sessions.get(PHONE).customer.block = 'قطعة ٢';
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.match(sentMessages(calls).at(-1).text, /Delivery fee: 0\.250 KWD[\s\S]*\nTotal: 3\.250 KWD\n/);

  // A change of block after the summary brings a new summary with that block's fee, not an order.
  modelTurns.push(turn('en', 'ok', { customer: { name: null, area: null, block: '3', street: null, building: null, notes: null }, action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'sorry, block 3' });
  assert.equal(createdOrders.length, 0);
  assert.match(sentMessages(calls).at(-1).text, /Delivery fee: 0\.500 KWD[\s\S]*\nTotal: 3\.500 KWD\n/);
});

test('notes are shown in the summary, reach the kitchen, and belong to that order only', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  sessions.get(PHONE).customer.notes = 'no onions, ring the bell';
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.match(sentMessages(calls).at(-1).text, /\nNotes: no onions, ring the bell\nPayment: cash on delivery\nTotal: 4\.000 KWD\n/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders[0].notes, 'no onions, ring the bell');
  const { customer } = sessions.get(PHONE);
  assert.equal(customer.notes, null, 'the next order starts without the old notes');
  assert.equal(customer.name, 'Sara');
  assert.equal(customer.street, '10');
});

test('without the inbox, "talk to our team" gives the restaurant phone (another number) and, asked again, says the team knows; a complaint without a team number gives the phone', async () => {
  const team = config.kitchen.whatsappNumber;
  settings.contactPhone = '+965 22008080';
  try {
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    // With a team number the team hears of it, and the customer has a number to call (not this WhatsApp number).
    await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
    assert.equal(sentTexts(calls).at(-1).text, 'To talk to our team, please call the restaurant on +965 22008080. They will help you right away.');
    assert.match(sentTexts(calls).find((m) => m.to === KITCHEN).text, /asked for a person/);

    // Asked again: not the same text, and the team, told a moment ago, is not alerted a second time.
    config.kitchen.whatsappNumber = '';
    await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
    assert.equal(sentTexts(calls).at(-1).text, 'Our team has already been told and is coming to help you. For a faster answer you can call us on +965 22008080.');
    await handleInbound({ phone: PHONE, replyId: 'menu:complaint', text: 'Complaint / support' });
    await handleInbound({ phone: PHONE, text: 'my order came cold' });
    assert.equal(sentTexts(calls).at(-1).text, `Your complaint is logged as ${orders.listComplaints()[0].ref}. For a quick answer, please call us on +965 22008080.`);
    orders.track({ order: { id: 'order-9', orderNumber: 'MD-9', status: 'DELIVERED', total: '3', orderType: 'DELIVERY' }, phone: PHONE, lang: 'ar', paymentMethod: 'CASH' });
    sessions.get(PHONE).lang = 'ar';
    await handleInbound({ phone: PHONE, replyId: 'notreceived:order-9', text: 'ليس بعد' });
    assert.equal(sentTexts(calls).at(-1).text, 'نعتذر منك. اتصل علينا على +965 22008080 عشان نحل الموضوع على طول.');
    assert.equal(sentTexts(calls).filter((m) => m.to === KITCHEN).length, 1, 'only the first request, sent while a team number was set, reached the team');
  } finally {
    config.kitchen.whatsappNumber = team;
    delete settings.contactPhone;
  }
});

test('a customer on a foreign WhatsApp number is asked for a Kuwait mobile; the order carries it and the kitchen sees both', async () => {
  const ABROAD = '447700900123';
  Object.assign(sessions.get(ABROAD), deliverySession('Salmiya'), { orderType: 'PICKUP' });
  modelTurns.push(turn('en', 'Placing it!', { action: 'place_order' }));
  await handleInbound({ phone: ABROAD, text: 'place it' });
  assert.equal(sentTexts(calls).at(-1).text, 'Before I place the order I still need: a Kuwait mobile number (8 digits) we can call about the order.');
  assert.match(prompts[0].messages[0].content, /Still missing: phone/);

  modelTurns.push(turn('en', 'Thanks!', { customer: { name: null, phone: '+965 5000 1234', area: null, block: null, street: null, building: null, notes: null } }));
  await handleInbound({ phone: ABROAD, text: 'my kuwait number is 5000 1234' });
  assert.match(sentMessages(calls).at(-1).text, /^Please check your order:/);
  await handleInbound({ phone: ABROAD, replyId: confirmId(ABROAD), text: 'Confirm order' });
  assert.equal(createdOrders[0].customerPhone, '50001234');
  assert.equal(createdOrders[0].notes, 'WhatsApp: +447700900123');
});

test('when the website does not answer: a short apology, never silence; with an earlier copy of the menu, service goes on', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  const mocked = globalThis.fetch;
  const down = (url, init) => (String(url).includes('mdawra.test') ? Promise.resolve(new Response('{}', { status: 503 })) : mocked(url, init));
  const cacheSeconds = config.mdawra.cacheSeconds;
  const realError = console.error;
  console.error = () => {};
  try {
    globalThis.fetch = down;
    await assert.rejects(handleInbound({ phone: PHONE, text: 'two shawarma please' }), /503/);
    assert.equal(sentTexts(calls).at(-1).text, 'Sorry, something went wrong on our side. Please send that again in a moment.');
    assert.equal(prompts.length, 0);

    // Every answer is kept past its expiry as a last copy.
    config.mdawra.cacheSeconds = 0;
    globalThis.fetch = mocked;
    modelTurns.push(turn('en', 'First answer.'));
    await handleInbound({ phone: PHONE, text: 'what do you have' });
    globalThis.fetch = down;
    modelTurns.push(turn('en', 'Second answer.'));
    await handleInbound({ phone: PHONE, text: 'and drinks?' });
    assert.equal(sentTexts(calls).at(-1).text, 'Second answer.');
    assert.match(prompts.at(-1).messages[0].content, /Chicken Shawarma/);
  } finally {
    globalThis.fetch = mocked;
    config.mdawra.cacheSeconds = cacheSeconds;
    console.error = realError;
  }
});

test('an emoji reaction or a WhatsApp system notice is not a message to answer', () => {
  assert.deepEqual(wa.extractInput({ type: 'reaction', reaction: { message_id: 'wamid.1', emoji: '👍' } }), { text: '', ignore: true });
  assert.deepEqual(wa.extractInput({ type: 'system', system: { body: 'User changed number' } }), { text: '', ignore: true });
});

test('a code that ends between the summary and the confirmation: nothing is placed at a total the customer did not see', async () => {
  promotions = PROMOS;
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { promoCode: 'FREEDEL' });
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.match(sentMessages(calls).at(-1).text, /\nTotal: 3\.000 KWD\n/);

  promotions = [];
  mdawra.clearCache('promotions');
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  const back = sentMessages(calls).at(-1).text;
  assert.match(back, /^Something in your order changed since the summary[^\n]*\n\nSorry, the code "FREEDEL" is not valid or has ended\.\n\nPlease check your order:/);
  assert.match(back, /Delivery fee: 1\.000 KWD[\s\S]*\nTotal: 4\.000 KWD\n/);
  assert.equal(createdOrders.length, 0);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
});

test('REMOVE takes the code off; an empty promoCode from the model changes nothing', async () => {
  promotions = PROMOS;
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { promoCode: 'FREEDEL' });
  modelTurns.push(turn('en', 'Anything else?', { promoCode: '' }));
  await handleInbound({ phone: PHONE, text: 'one more cola maybe' });
  assert.equal(sessions.get(PHONE).promoCode, 'FREEDEL');
  assert.equal(sentTexts(calls).at(-1).text, 'Anything else?');
  modelTurns.push(turn('en', 'Sure.', { promoCode: 'REMOVE' }));
  await handleInbound({ phone: PHONE, text: 'take the code off' });
  assert.equal(sessions.get(PHONE).promoCode, null);
  assert.equal(sentTexts(calls).at(-1).text, 'Sure.\n\nThe promo code is removed.');
});

test('a rating is read only from a short answer that is a rating, typed or spoken', () => {
  for (const [said, rating] of [['5', 5], ['٤', 4], ['4/5', 4], ['3 stars', 3], ['five', 5], ['خمسة', 5], ['four out of five', 4], ['⭐⭐⭐', 3], [' 2 ', 2]]) {
    assert.equal(ratingFrom(said), rating, said);
  }
  for (const said of ['I want 2 burgers', '2 burgers please', 'واحد برقر', '10', '0', 'great', '', 'call me on 55512345']) {
    assert.equal(ratingFrom(said), null, said);
  }
});

test('a customer who orders again instead of rating is served: the message is never kept as a rating or a comment', async () => {
  const delivered = () => orders.track({ order: { id: 'order-9', orderNumber: 'MD-0009', orderType: 'DELIVERY', total: '3.000', status: 'DELIVERED' }, phone: PHONE, lang: 'en', paymentMethod: 'CASH' });
  delivered();
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', feedback: { orderId: 'order-9', stage: 'RATING' } });
  modelTurns.push(turn('en', 'Two shawarma with garlic, added.', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }));
  await handleInbound({ phone: PHONE, text: 'I want 2 shawarma with garlic please' });
  assert.equal(sentTexts(calls).at(-1).text, 'Two shawarma with garlic, added.\n\n2 × Chicken Shawarma (Garlic): 2 × 1.500 KWD = 3.000 KWD\n\nIn your cart now: 2 × Chicken Shawarma (Garlic)\nSubtotal: 3.000 KWD');
  assert.equal(sessions.get(PHONE).feedback, null);
  assert.deepEqual(orders.listFeedback(), []);

  // A cart sent from the menu page while "any comments?" is open is an order, not a comment.
  Object.assign(sessions.get(PHONE), { feedback: { orderId: 'order-9', stage: 'COMMENT', rating: 5 } });
  modelTurns.push(turn('en', 'Thanks! Delivery or pickup?'));
  await handleInbound({ phone: PHONE, text: '', pageCart: [{ menuItemId: 'item-cola', quantity: 2, optionIds: [] }] });
  assert.equal(sentTexts(calls).at(-1).text, 'Thanks! Delivery or pickup?');
  assert.deepEqual(orders.listFeedback(), []);
  assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-cola', quantity: 2, optionIds: [] }]);

  // One reminder for a short answer that is not a number; after that the customer is no longer held.
  Object.assign(sessions.get(PHONE), { feedback: { orderId: 'order-9', stage: 'RATING' } });
  await handleInbound({ phone: PHONE, text: 'thanks' });
  assert.match(sentTexts(calls).at(-1).text, /Please reply with a number from 1 to 5/);
  modelTurns.push(turn('en', 'You are welcome!'));
  await handleInbound({ phone: PHONE, text: 'ok' });
  assert.equal(sentTexts(calls).at(-1).text, 'You are welcome!');
  assert.equal(sessions.get(PHONE).feedback, null);
});

test('a "received" button for another customer\'s order does nothing', async () => {
  orders.track({ order: { id: 'order-8', orderNumber: 'MD-0008', orderType: 'DELIVERY', total: '3.000' }, phone: '96566660000', lang: 'en', paymentMethod: 'CASH' });
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  modelTurns.push(turn('en', 'How can I help?'));
  await handleInbound({ phone: PHONE, replyId: 'received:order-8', text: 'Yes, received' });
  assert.equal(sessions.get(PHONE).feedback ?? null, null);
  assert.notEqual(orders.get('order-8'), null);
});

test('an item that sold out after the summary is taken off and the order is shown again, not placed', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), {
    cart: [
      { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] },
      { menuItemId: 'item-cola', quantity: 2, optionIds: [] },
    ],
  });
  modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'place it' });
  assert.match(sentMessages(calls).at(-1).text, /2\. 2 × Cola — 1\.000 KWD/);

  const cola = menu[1].items[0];
  cola.isOutOfStock = true;
  mdawra.clearCache('menu');
  try {
    await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
    const back = sentMessages(calls).at(-1).text;
    assert.match(back, /^Some items in your cart are no longer available and were left out\.\n\nPlease check your order:\n1\. 2 × Chicken Shawarma \(Garlic\) — 3\.000 KWD\nSubtotal: 3\.000 KWD/);
    assert.equal(createdOrders.length, 0);
    assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }]);
    await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
    assert.deepEqual(createdOrders[0].items, [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }]);
  } finally {
    delete cola.isOutOfStock;
    mdawra.clearCache('menu');
  }
});

test('"use this code and confirm" with a code that is refused shows the order again instead of placing it', async () => {
  promotions = PROMOS;
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { awaitingConfirmation: true });
  modelTurns.push(turn('en', 'ok', { promoCode: 'NOPE10', action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'use code nope10 and confirm' });
  const reply = sentMessages(calls).at(-1).text;
  assert.match(reply, /^Sorry, the code "NOPE10" is not valid or has ended\.\n\nPlease check your order:/);
  assert.equal(createdOrders.length, 0);
  assert.equal(sessions.get(PHONE).awaitingConfirmation, true);
});

test('"track my order" while the website is down says so, never "you have no orders"', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', lastOrderId: 'order-1', lastOrderNumber: 'MD-1001' });
  const mocked = globalThis.fetch;
  try {
    globalThis.fetch = (url, init) => (String(url).includes('/orders/track/') ? Promise.resolve(new Response('{}', { status: 503 })) : mocked(url, init));
    await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  } finally {
    globalThis.fetch = mocked;
  }
  assert.equal(sentTexts(calls).at(-1).text, 'I cannot reach the order system right now. Please ask again in a moment.');
});

test('asking for the menu link is not answered with the payment link message', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar' });
  modelTurns.push(turn('ar', 'تفضل', { action: 'browse_menu' }));
  await handleInbound({ phone: PHONE, text: 'ابي رابط المنيو' });
  assert.equal(prompts.length, 1, 'the agent answered it');
  assert.equal(sentMessages(calls).at(-1).type, 'interactive');
});

test('a restaurant that only offers pickup never takes a delivery order, whatever the model answers', async () => {
  branches = [JAHRA];
  settings.deliveryEnabled = 'false';
  mdawra.clearCache();
  try {
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }] });
    modelTurns.push(turn('en', 'Noted.', { customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null }, orderType: 'DELIVERY', paymentMethod: 'CASH' }));
    await handleInbound({ phone: PHONE, text: 'Sara, deliver to Salmiya block 4 street 5 building 12, cash' });
    assert.match(prompts[0].messages[0].content, /Pickup only: we do not deliver right now/);
    assert.match(prompts[0].messages[0].content, /ORDER DRAFT \(PICKUP/);
    assert.doesNotMatch(prompts[0].messages[0].content, /Delivery needs area, block, street and building/);
    assert.equal(sessions.get(PHONE).orderType, 'PICKUP');
    assert.equal(createdOrders.length, 0);
  } finally {
    settings.deliveryEnabled = 'true';
    mdawra.clearCache();
  }
});

test('a map pin sent after the summary brings the summary again before anything is placed', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { awaitingConfirmation: true });
  modelTurns.push(turn('en', 'Thanks for the pin!', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, location: { lat: 29.33, lng: 48.07, label: null } });
  assert.match(sentMessages(calls).at(-1).text, /Please check your order:[\s\S]*\(map pin received\)/);
  assert.equal(createdOrders.length, 0);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders[0].deliveryLat, 29.33);
});

test('a "200" from the website that is not JSON, or a menu that is not a list, is an outage and never becomes the menu', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  const mocked = globalThis.fetch;
  const realError = console.error;
  console.error = () => {};
  try {
    globalThis.fetch = (url, init) => (String(url).includes('/categories') ? Promise.resolve(new Response('<html>Starting up…</html>', { status: 200 })) : mocked(url, init));
    await assert.rejects(handleInbound({ phone: PHONE, text: 'two shawarma please' }), /did not answer with JSON/);
    assert.equal(sentTexts(calls).at(-1).text, 'Sorry, something went wrong on our side. Please send that again in a moment.');
    globalThis.fetch = (url, init) => (String(url).includes('/categories') ? Promise.resolve(new Response('{"error":"x"}', { status: 200 })) : mocked(url, init));
    await assert.rejects(handleInbound({ phone: PHONE, text: 'two shawarma please' }), /did not answer with a list/);
    assert.equal(prompts.length, 0);
  } finally {
    globalThis.fetch = mocked;
    console.error = realError;
  }
});

test('customers writing at the same moment share one request to the website for the menu', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  Object.assign(sessions.get('96550002222'), { greeted: true, lang: 'en' });
  modelTurns.push(turn('en', 'One.'), turn('en', 'Two.'));
  await Promise.all([handleInbound({ phone: PHONE, text: 'what do you have' }), handleInbound({ phone: '96550002222', text: 'what do you have' })]);
  assert.equal(calls.filter((c) => c.url.endsWith('/categories')).length, 1);
});

test('a conversation that went quiet is cut down to the customer and their last order; the chat and the cart are not kept for ever', () => {
  const old = sessions.get('96550003333', 'Old');
  Object.assign(old, { lang: 'ar', cart: [{ menuItemId: 'item-cola', quantity: 1, optionIds: [] }], lastOrderNumber: 'MD-0001', customer: { ...old.customer, name: 'Old', notes: 'ring the bell' } });
  sessions.remember(old, 'user', 'hello');
  sessions.save(old);
  old.updatedAt = Date.now() - (config.whatsapp.sessionTtlMinutes + 1) * 60 * 1000;
  const busy = sessions.get(PHONE);
  for (let i = 0; i < 200; i += 1) sessions.save(busy);
  // Read back without a name, as the sweep left it (a new message would renew it the same way).
  const kept = sessions.peek('96550003333');
  assert.deepEqual([kept.history, kept.cart, kept.lang, kept.customer.name, kept.customer.notes, kept.lastOrderNumber], [[], [], 'ar', 'Old', null, 'MD-0001']);
});

test('"describe the problem" waits only for the next message: an order typed after opening the menu is not logged as a complaint', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  await handleInbound({ phone: PHONE, replyId: 'menu:complaint', text: 'Complaint / support' });
  assert.equal(sessions.get(PHONE).complaint?.stage, 'DESCRIBE');
  await handleInbound({ phone: PHONE, text: 'menu' });
  assert.equal(sessions.get(PHONE).complaint, null);
  modelTurns.push(turn('en', 'Two shawarma with garlic, added.', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }));
  await handleInbound({ phone: PHONE, text: 'two shawarma with garlic' });
  assert.equal(sentTexts(calls).at(-1).text, 'Two shawarma with garlic, added.\n\nIn your cart now: 2 × Chicken Shawarma (Garlic)\nSubtotal: 3.000 KWD');
  assert.deepEqual(orders.listComplaints(), []);

  // A greeting closes it too.
  await handleInbound({ phone: PHONE, replyId: 'menu:complaint', text: 'Complaint / support' });
  await handleInbound({ phone: PHONE, text: 'hello' });
  assert.equal(sessions.get(PHONE).complaint, null);
});

test('a busy moment at OpenAI is tried once more before the customer hears "assistant offline"; a refused request is not', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  const mocked = globalThis.fetch;
  const realWarn = console.warn;
  const realError = console.error;
  console.warn = () => {};
  console.error = () => {};
  let chatCalls = 0;
  try {
    globalThis.fetch = (url, init) => {
      if (!String(url).endsWith('/chat/completions')) return mocked(url, init);
      chatCalls += 1;
      return chatCalls === 1 ? Promise.resolve(new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 })) : mocked(url, init);
    };
    modelTurns.push(turn('en', 'Here I am.'));
    await handleInbound({ phone: PHONE, text: 'what do you have' });
    assert.equal(chatCalls, 2);
    assert.equal(sentTexts(calls).at(-1).text, 'Here I am.');

    chatCalls = 0;
    globalThis.fetch = (url, init) => {
      if (!String(url).endsWith('/chat/completions')) return mocked(url, init);
      chatCalls += 1;
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400 }));
    };
    await handleInbound({ phone: PHONE, text: 'and drinks?' });
    assert.equal(chatCalls, 1);
    assert.match(sentTexts(calls).at(-1).text, /assistant is offline/);
  } finally {
    globalThis.fetch = mocked;
    console.warn = realWarn;
    console.error = realError;
  }
});

// The customer asked the price of a cola and ordered something else: the model put the cola in the cart as well.
test('an item the customer did not ask for is not added: the model is asked again and its second answer is used', async () => {
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    modelTurns.push(
      turn('en', 'A cola is 0.500 dinars. Would you like one?'),
      turn('en', 'Sure, we deliver there.'),
      turn('en', 'Added 2 Chicken Shawarma and a Cola.', { add: [{ item: 1, quantity: 2, options: ['1a'] }, { item: 2, quantity: 1, options: [] }] }),
      turn('en', 'I added 2 Chicken Shawarma with garlic. Anything else?', { add: [{ item: 1, quantity: 2, options: ['1a'] }] }),
    );
    await handleInbound({ phone: PHONE, text: 'how much is the cola' });
    await handleInbound({ phone: PHONE, text: 'do you deliver to my street' });
    await handleInbound({ phone: PHONE, text: '2 chicken shawarma with garlic' });
    assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }]);
    assert.equal(prompts.length, 4, 'the model was asked a second time for that message');
    assert.equal(prompts[3].messages.at(-1).role, 'system');
    assert.match(prompts[3].messages.at(-1).content, /did not ask for "Cola"/);
    assert.equal(sentTexts(calls).at(-1).text, 'I added 2 Chicken Shawarma with garlic. Anything else?\n\n2 × Chicken Shawarma (Garlic): 2 × 1.500 KWD = 3.000 KWD\n\nIn your cart now: 2 × Chicken Shawarma (Garlic)\nSubtotal: 3.000 KWD');
  } finally {
    console.warn = realWarn;
  }
});

test('when the model insists, the unasked item stays out, the customer is told, and a yes then adds it', async () => {
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    const both = { add: [{ item: 1, quantity: 2, options: ['1a'] }, { item: 2, quantity: 1, options: [] }] };
    modelTurns.push(turn('en', 'Added 2 shawarma and a drink.', both), turn('en', 'Added 2 shawarma and a drink.', both), turn('en', 'Added a Cola.', { add: [{ item: 2, quantity: 1, options: [] }] }));
    await handleInbound({ phone: PHONE, text: '2 chicken shawarma with garlic' });
    assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }]);
    assert.equal(sentTexts(calls).at(-1).text, 'Added 2 shawarma and a drink.\n\nI did not add Cola to your cart, because I am not sure you asked for it. Reply "yes" if you want it.\n\n2 × Chicken Shawarma (Garlic): 2 × 1.500 KWD = 3.000 KWD\n\nIn your cart now: 2 × Chicken Shawarma (Garlic)\nSubtotal: 3.000 KWD');

    // "yes" answers what was just said, so the cola goes in without a second question to the model.
    await handleInbound({ phone: PHONE, text: 'yes' });
    assert.deepEqual(sessions.get(PHONE).cart.map((l) => l.menuItemId), ['item-shawarma', 'item-cola']);
    assert.equal(prompts.length, 3);
  } finally {
    console.warn = realWarn;
  }
});

test('items the customer did ask for are added at once: misspelt, in Arabic, or after choosing a required option', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  modelTurns.push(
    turn('en', 'Which sauce: garlic or tahini?'),
    turn('en', 'Added.', { add: [{ item: 1, quantity: 1, options: ['1a'] }, { item: 2, quantity: 1, options: [] }] }),
  );
  await handleInbound({ phone: PHONE, text: 'one chiken shwarma' });
  await handleInbound({ phone: PHONE, text: 'garlic and a cola' });
  assert.deepEqual(sessions.get(PHONE).cart.map((l) => l.menuItemId), ['item-shawarma', 'item-cola']);

  sessions.clearAll();
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar' });
  modelTurns.push(turn('ar', 'تم.', { add: [{ item: 1, quantity: 2, options: ['1a'] }, { item: 2, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'أبي شاورمتين دجاج بالثوم وكولا' });
  assert.deepEqual(sessions.get(PHONE).cart.map((l) => l.menuItemId), ['item-shawarma', 'item-cola']);
  assert.equal(prompts.length, 3, 'the model was never asked twice');
});

test('"show my cart" lists the cart once, and "where is my order" answers without a lead-in', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }] });
  modelTurns.push(
    turn('en', 'You have 2 Chicken Shawarma with garlic, 3.000 dinars.', { action: 'show_cart' }),
    turn('en', 'Let me check its status for you.', { action: 'order_status' }),
    turn('en', 'Let me check its status for you.', { action: 'order_status' }),
    turn('en', 'Emptied.', { action: 'clear_cart' }),
    turn('en', 'Your cart has nothing.', { action: 'show_cart' }),
  );
  await handleInbound({ phone: PHONE, text: 'show my cart' });
  assert.equal(sentTexts(calls).at(-1).text, 'Here is your cart:\n\n1. 2 × Chicken Shawarma (Garlic) — 3.000 KWD\nSubtotal: 3.000 KWD');

  // No order known here (a new customer, or the server restarted since): never "you have no orders with us".
  await handleInbound({ phone: PHONE, text: 'where is my order' });
  assert.equal(sentTexts(calls).at(-1).text, 'I cannot find a recent order from this number. If you ordered earlier, please check with the restaurant.');
  sessions.get(PHONE).lastOrderId = 'order-1';
  await handleInbound({ phone: PHONE, text: 'where is my order' });
  assert.equal(sentTexts(calls).at(-1).text, 'Your last order MD-1001 is currently: received, waiting for the kitchen.');

  // One fixed line, not the model's "Emptied." and the system's line on top of each other.
  await handleInbound({ phone: PHONE, text: 'empty my cart' });
  assert.equal(sentTexts(calls).at(-1).text, 'Your cart is empty now. What would you like?');
  await handleInbound({ phone: PHONE, text: 'show my cart' });
  assert.equal(sentTexts(calls).at(-1).text, 'Your cart is empty. What would you like to order?');
});

test('"which areas do you deliver to" gets the whole list from the website, by branch', async () => {
  branches = [JAHRA, { ...ARDIYA, hours: [] }];
  zones = [ZONE('Jahra', 'الجهراء'), ZONE('Naseem', 'النسيم'), ZONE('Salmiya', 'السالمية', { branchId: 'b-ardiya', branch: { id: 'b-ardiya', nameEn: 'Al Ardiya', openNow: true, nextOpen: null } })];
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  modelTurns.push(turn('en', 'We deliver to Jahra, Naseem and many more.', { action: 'delivery_areas' }), turn('ar', 'تفضل.', { action: 'delivery_areas' }), turn('en', 'Yes, we deliver to Salmiya.'));
  await handleInbound({ phone: PHONE, text: 'which areas do you deliver to' });
  assert.equal(sentTexts(calls).at(-1).text, 'We deliver to these areas:\n\n*From our Al Jahra branch*\nJahra, Naseem\n\n*From our Al Ardiya branch*\nSalmiya\n\nSend me your area and I will tell you the delivery fee.');
  assert.match(prompts[0].messages[0].content, /Action "delivery_areas" when they ask which areas we deliver to/);
  assert.doesNotMatch(prompts[0].messages[0].content, /latest message has the area name/);

  await handleInbound({ phone: PHONE, text: 'وين توصلون؟' });
  assert.equal(sentTexts(calls).at(-1).text, 'نوصل لهالمناطق:\n\n*من فرع Al Jahra*\nالجهراء، النسيم\n\n*من فرع العارضية*\nالسالمية\n\nاكتب لي منطقتك وأقول لك رسوم التوصيل.');

  // An area named in the message is pointed out to the model, misspelt or not: it once said "we do not deliver there".
  await handleInbound({ phone: PHONE, text: 'do you deliver to salmia?' });
  assert.match(prompts[2].messages[0].content, /latest message has the area name "Salmiya", which is in the list above/);
});

test('a typed keyword is answered in its own language; a single Latin word keeps the language of the chat', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  await handleInbound({ phone: PHONE, text: 'المنيو' });
  assert.equal(sessions.get(PHONE).lang, 'ar');
  assert.match(sentMessages(calls).at(-1).text, /عشان تطلب/);
  // Customers writing in Arabic type "menu" too.
  await handleInbound({ phone: PHONE, text: 'menu' });
  assert.equal(sessions.get(PHONE).lang, 'ar');
  await handleInbound({ phone: PHONE, text: 'main menu' });
  assert.equal(sessions.get(PHONE).lang, 'en');
  assert.equal(sentMessages(calls).at(-1).text, 'How can I help you?');
  assert.equal(prompts.length, 0);
});

test('when the restaurant phone is the number the bot answers on, the customer is never told to call it', async () => {
  settings.contactPhone = '+965 2200 1234';
  try {
    wa.noteOwnNumber('+965 22001234');
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    // Without the inbox only the team alert is left: the customer hears that, and no number.
    await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
    assert.equal(sentTexts(calls).at(-1).text, "I've passed your request to our team.");
    assert.match(sentTexts(calls).find((m) => m.to === KITCHEN).text, /asked for a person/);
    await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
    assert.equal(sentTexts(calls).at(-1).text, 'I cannot find a recent order from this number. If you ordered earlier, please check with the restaurant.');
    sessions.get(PHONE).lang = 'ar';
    await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'كلّم فريقنا' });
    assert.equal(sentTexts(calls).at(-1).text, 'فريقنا وصله طلبك وجايين يساعدونك.');
    assert.ok(sentTexts(calls).filter((m) => m.to === PHONE).every((m) => !/2200\s?1234/.test(m.text)), 'the bot\'s own number is never given');
    // Another number is given as it is.
    wa.noteOwnNumber('+1 555 000 0000');
    sessions.get(PHONE).lang = 'en';
    sessions.get(PHONE).handoff = null;
    await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
    assert.equal(sentTexts(calls).at(-1).text, 'To talk to our team, please call the restaurant on +965 2200 1234. They will help you right away.');
  } finally {
    wa.noteOwnNumber('+1 555 000 0000');
    delete settings.contactPhone;
  }
});

// ---- Checkout integrity: the yes belongs to one exact summary ----

const lastTo = (phone = PHONE) => sentMessages(calls).filter((m) => m.to === phone).at(-1);
const buttonIds = (message) => message.body.interactive.action.buttons.map((b) => b.reply.id);
/** Stands in for the website on POST /orders; everything else goes to the usual mock. Returns a restore function. */
const onOrderPost = (answer) => {
  const mocked = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => (String(url).endsWith('/orders') && init.method === 'POST' ? answer(init, () => mocked(url, init)) : mocked(url, init));
  return () => {
    globalThis.fetch = mocked;
  };
};
const quietly = async (run) => {
  const realError = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = realError;
  }
};

test('a button under an older summary neither places the order nor undoes the newer summary', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const oldConfirm = confirmId();
  const oldChange = changeId();
  modelTurns.push(turn('en', 'I added a Cola.', { add: [{ item: 2, quantity: 1, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'add a cola' });
  // The order changed under a summary: the first summary no longer counts, and the new one comes without the
  // customer asking to finish a second time.
  assert.match(lastTo().text, /^Please check your order:\n1\. 2 × Chicken Shawarma \(Garlic\) — 3\.000 KWD\n2\. 1 × Cola — 0\.500 KWD/);
  assert.notEqual(confirmId(), oldConfirm);
  assert.deepEqual(buttonIds(lastTo()), [confirmId(), changeId()]);

  await handleInbound({ phone: PHONE, replyId: oldConfirm, text: 'Confirm order' });
  assert.equal(createdOrders.length, 0);
  const current = confirmId();
  assert.notEqual(current, oldConfirm);
  assert.match(lastTo().text, /^That button belongs to an earlier summary\. Here is your order as it stands now:\n\nPlease check your order:\n1\. 2 × Chicken Shawarma \(Garlic\) — 3\.000 KWD\n2\. 1 × Cola — 0\.500 KWD/);
  assert.deepEqual(buttonIds(lastTo()), [current, changeId()]);

  // The old Change button, and a button from before buttons carried an id: the newer summary stays as it is.
  await handleInbound({ phone: PHONE, replyId: oldChange, text: 'Change something' });
  assert.equal(confirmId(), current);
  await handleInbound({ phone: PHONE, replyId: 'order:confirm', text: 'Confirm order' });
  assert.equal(confirmId(), current);
  await handleInbound({ phone: PHONE, replyId: 'order:change', text: 'Change something' });
  assert.equal(confirmId(), current);
  assert.equal(createdOrders.length, 0);

  await handleInbound({ phone: PHONE, replyId: current, text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.deepEqual(createdOrders[0].items.map((i) => i.menuItemId), ['item-shawarma', 'item-cola']);
});

test('only a plain yes right after the summary places the order; the agent can bring the summary back but never place it', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const button = confirmId();

  // Not a plain yes: the agent answers, nothing is placed.
  modelTurns.push(turn('en', 'About 35 minutes.'));
  await handleInbound({ phone: PHONE, text: 'ok how long will it take?' });
  assert.equal(createdOrders.length, 0);

  // This yes answers "about 35 minutes", not the summary. The agent is asked, and its "place_order" only brings
  // the summary back (the same one: nothing changed, so its buttons stay good).
  modelTurns.push(turn('en', 'Placing your order now!', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'yes' });
  assert.equal(createdOrders.length, 0);
  assert.match(lastTo().text, /^Please check your order:/);
  assert.equal(confirmId(), button);

  modelTurns.push(turn('en', 'Done, your order is placed!', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'yes but can I pay by card at the door?' });
  assert.equal(createdOrders.length, 0, 'whatever the model answers, it places nothing');

  // A spoken yes in Arabic, right after the summary: placed without asking the model.
  transcript = 'إي أكد الطلب';
  await handleInbound({ phone: PHONE, audioId: 'media-1', mimeType: 'audio/ogg' });
  assert.equal(createdOrders.length, 1);
  assert.equal(modelTurns.length, 0);
  assert.match(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text, /تم تأكيد الطلب MD-1001/);
});

test('a price or a fee that changed since the summary: nothing is placed, and the new summary needs a new yes', async () => {
  zones = [ZONE('Salmiya', 'السالمية')];
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const first = confirmId();
  assert.match(lastTo().text, /Delivery fee: 0\.500 KWD[\s\S]*\nTotal: 3\.500 KWD\n/);
  assert.equal(sessions.get(PHONE).review.terms.total, 3.5);

  // The area's delivery fee goes up before the customer answers.
  zones = [ZONE('Salmiya', 'السالمية', { deliveryFee: 0.75 })];
  mdawra.clearCache('zones');
  await handleInbound({ phone: PHONE, text: 'yes' });
  assert.equal(createdOrders.length, 0);
  assert.match(lastTo().text, /^Something in your order changed since the summary[^\n]*\n\nPlease check your order:[\s\S]*Delivery fee: 0\.750 KWD[\s\S]*\nTotal: 3\.750 KWD\n/);
  const second = confirmId();
  assert.notEqual(second, first);
  assert.deepEqual(buttonIds(lastTo()), [second, changeId()]);

  // Then an item's price changes: the second summary's button places nothing either.
  const shawarma = menu[0].items[0];
  shawarma.price = '1.750';
  mdawra.clearCache('menu');
  try {
    await handleInbound({ phone: PHONE, replyId: second, text: 'Confirm order' });
    assert.equal(createdOrders.length, 0);
    assert.match(lastTo().text, /^Something in your order changed[\s\S]*2 × Chicken Shawarma \(Garlic\) — 3\.500 KWD[\s\S]*\nTotal: 4\.250 KWD\n/);
    await handleInbound({ phone: PHONE, replyId: first, text: 'Confirm order' });
    assert.equal(createdOrders.length, 0);
    await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
    assert.equal(createdOrders.length, 1);
    assert.equal(checkouts.list()[0].terms.total, 4.25);
  } finally {
    shawarma.price = '1.500';
    mdawra.clearCache('menu');
  }
});

test('a summary that waited too long is shown again before it can be confirmed', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const old = confirmId();
  sessions.get(PHONE).review.createdAt -= 31 * 60 * 1000;
  await handleInbound({ phone: PHONE, replyId: old, text: 'Confirm order' });
  assert.equal(createdOrders.length, 0);
  assert.notEqual(confirmId(), old);
  assert.match(lastTo().text, /^That button belongs to an earlier summary/);
  await handleInbound({ phone: PHONE, text: 'yes' });
  assert.equal(createdOrders.length, 1);
});

// ---- No second order while the outcome of the first is unknown ----

test('when the website does not answer an order in time, nothing is sent a second time until its outcome is known', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const button = confirmId();
  const posted = [];
  const restore = onOrderPost((init) => {
    posted.push(init);
    return Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
  });
  let attempt;
  try {
    await quietly(() => handleInbound({ phone: PHONE, replyId: button, text: 'Confirm order' }));
    const reply = sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text;
    assert.match(reply, /cannot tell yet whether your order went through/);
    assert.match(reply, /do not send it again/);
    assert.doesNotMatch(reply, /try again|reply "confirm"/);

    // The attempt and its key were recorded before the request went out, and the key travelled with it.
    [attempt] = checkouts.uncertain();
    assert.equal(attempt.phone, PHONE);
    assert.equal(attempt.terms.total, 4);
    assert.equal(posted[0].headers['Idempotency-Key'], attempt.key);
    assert.equal(JSON.parse(posted[0].body).clientReference, attempt.key);
    assert.match(sentTexts(calls).filter((m) => m.to === KITCHEN).at(-1).text, /^CHECK NEEDED: the website did not answer when Sara \(96550001111\) placed a WhatsApp order of 4\.000 KWD/);
    assert.equal(sessions.get(PHONE).cart.length, 1, 'the order is still in the chat');

    // The same button again, and asking the agent to place it: no second request goes out.
    await handleInbound({ phone: PHONE, replyId: button, text: 'Confirm order' });
    assert.match(sentTexts(calls).at(-1).text, /^I am still checking whether your earlier order went through, so I cannot take another one yet/);
    modelTurns.push(turn('en', 'Placing it now!', { action: 'place_order' }));
    await handleInbound({ phone: PHONE, text: 'yes' });
    assert.match(sentTexts(calls).at(-1).text, /^I am still checking whether your earlier order went through/);
    assert.equal(sessions.get(PHONE).review, null);
    assert.equal(posted.length, 1);
  } finally {
    restore();
  }

  // Time alone cannot verify the outcome. Staff must resolve the attempt before a new checkout.
  await reconcileOnce({ now: Date.now() + 60 * 60 * 1000 });
  assert.equal(checkouts.uncertain().length, 1);
  await reconcileOnce({ now: Date.now() + 181 * 60 * 1000 });
  assert.equal(checkouts.uncertain().length, 1);
  await resolveCheckout(attempt.key, { placed: false });
  assert.equal(checkouts.uncertain().length, 0);
  await openReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.notEqual(createdOrders[0].clientReference, attempt.key);
});

test('what counts as "maybe placed": a 5xx, a gateway page, an answer that is not an order. A clear refusal does not', async () => {
  const answers = [
    () => new Response(JSON.stringify({ error: 'Something went wrong. Please try again.' }), { status: 500 }),
    () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    () => new Response('<html>starting up</html>', { status: 200 }),
    () => new Response(JSON.stringify({ ok: true }), { status: 201 }),
    () => new Response(JSON.stringify({ error: 'Request Timeout' }), { status: 408 }),
    () => Promise.reject(new TypeError('fetch failed')),
  ];
  for (const answer of answers) {
    sessions.clearAll();
    checkouts.clearAll();
    Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
    await openReview();
    const restore = onOrderPost(() => Promise.resolve(answer()));
    try {
      await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
    } finally {
      restore();
    }
    assert.equal(checkouts.uncertain().length, 1);
    assert.match(sentTexts(calls).at(-1).text, /cannot tell yet whether your order went through/);
  }

  // The website's own "no" is certain: nothing was placed, nothing is held, and the customer can confirm again.
  sessions.clearAll();
  checkouts.clearAll();
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const restore = onOrderPost(() => Promise.resolve(new Response(JSON.stringify({ error: 'The restaurant is currently closed for orders' }), { status: 409 })));
  try {
    await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
  } finally {
    restore();
  }
  assert.equal(sentTexts(calls).at(-1).text, 'The restaurant is currently closed for orders');
  assert.equal(checkouts.uncertain().length, 0);
  await openReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
});

test('a refusal from the website reaches an Arabic customer in Arabic, with the Arabic dish and branch names', async () => {
  branches = [JAHRA, ARDIYA];
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { lang: 'ar' });
  await openReview('ar');
  const restore = onOrderPost(() => Promise.resolve(new Response(JSON.stringify({ error: 'Chicken Shawarma is sold out at our Al Ardiya branch right now' }), { status: 409 })));
  try {
    await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'تأكيد الطلب' }));
  } finally {
    restore();
  }
  assert.equal(sentTexts(calls).at(-1).text, 'شاورما دجاج خلص في فرع العارضية الحين. احذفه من الطلب أو اختر شي ثاني.');
  assert.equal(createdOrders.length, 0);
});

test('with an idempotent website, an uncertain order is sent again with the same key and the customer gets the confirmation', async () => {
  config.mdawra.idempotentOrders = true;
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const keys = [];
  let down = true;
  const restore = onOrderPost((init, pass) => {
    keys.push(init.headers['Idempotency-Key']);
    return down ? Promise.reject(new TypeError('fetch failed')) : pass();
  });
  try {
    await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
    assert.equal(checkouts.uncertain().length, 1);
    await reconcileOnce({ now: Date.now() + 30 * 1000 });
    assert.equal(keys.length, 1, 'not before a minute has passed');
    await quietly(() => reconcileOnce({ now: Date.now() + 61 * 1000 }));
    assert.equal(keys.length, 2, 'still down: tried, and still uncertain');
    assert.equal(checkouts.uncertain().length, 1);
    down = false;
    await reconcileOnce({ now: Date.now() + 10 * 60 * 1000 });
    assert.deepEqual(new Set(keys).size, 1, 'every try carries the same key');
    assert.equal(keys.length, 3);
  } finally {
    restore();
    config.mdawra.idempotentOrders = false;
  }
  assert.equal(checkouts.uncertain().length, 0);
  assert.match(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text, /^Order MD-1001 is confirmed/);
  assert.match(sentTexts(calls).filter((m) => m.to === KITCHEN).at(-1).text, /^New WhatsApp order MD-1001/);
  assert.deepEqual(sessions.get(PHONE).cart, []);
  assert.equal(orders.get('order-1').paid, true);
});

test('the team settles an uncertain order by hand: it is in the dashboard, or it is not', async () => {
  const timeOut = async () => {
    Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
    await openReview();
    const restore = onOrderPost(() => Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
    try {
      await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
    } finally {
      restore();
    }
    return checkouts.uncertain()[0];
  };
  let attempt = await timeOut();
  assert.equal(await resolveCheckout('no-such-key', { placed: false }), null);
  await resolveCheckout(attempt.key, { placed: false });
  assert.equal(sentTexts(calls).at(-1).text, 'Your earlier order did not go through and nothing was charged. Your items are still in your cart: send "my order" to see it again.');
  assert.equal(checkouts.uncertain().length, 0);
  assert.equal(sessions.get(PHONE).cart.length, 1);

  attempt = await timeOut();
  await resolveCheckout(attempt.key, { placed: true, orderId: 'order-1' });
  assert.match(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text, /^Order MD-1001 is confirmed/);
  assert.match(sentTexts(calls).filter((m) => m.to === KITCHEN).at(-1).text, /^New WhatsApp order MD-1001[\s\S]*Sara — 96550001111/);
  assert.deepEqual(sessions.get(PHONE).cart, []);
  assert.equal(createdOrders.length, 0, 'settled without sending the order again');
});

// ---- Online payment fails safely ----

test('a payment link that cannot be made leaves the order unpaid and the kitchen unnotified; it never becomes cash', async () => {
  const before = { provider: config.payment.provider, key: config.payment.myfatoorah.apiKey };
  config.payment.provider = 'myfatoorah';
  config.payment.myfatoorah.apiKey = 'mf-key';
  let gatewayUp = false;
  const mocked = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (!String(url).includes('/v2/SendPayment')) return mocked(url, init);
    return Promise.resolve(
      gatewayUp
        ? new Response(JSON.stringify({ IsSuccess: true, Data: { InvoiceURL: 'https://pay.mf.test/inv/77', InvoiceId: 77 } }), { status: 200 })
        : new Response(JSON.stringify({ IsSuccess: false, Message: 'gateway down' }), { status: 500 }),
    );
  };
  const kitchen = () => sentTexts(calls).filter((m) => m.to === KITCHEN);
  try {
    Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { paymentMethod: 'ONLINE' });
    await openReview();
    await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
    assert.equal(createdOrders[0].paymentMethod, 'KNET');
    assert.equal(sentTexts(calls).at(-1).text, 'Order MD-1001 is reserved, but the payment link could not be made just now. It is not confirmed yet and nothing was charged. Send "link" in a moment and I will try again.');
    const entry = orders.get('order-1');
    assert.deepEqual([entry.paymentMethod, entry.paid, entry.paymentUrl], ['ONLINE', false, null]);
    assert.equal(kitchen().length, 0);

    await quietly(() => handleInbound({ phone: PHONE, text: 'link' }));
    assert.match(sentTexts(calls).at(-1).text, /payment link could not be made just now/);
    assert.equal(orders.get('order-1').paymentMethod, 'ONLINE');

    gatewayUp = true;
    await handleInbound({ phone: PHONE, text: 'link' });
    assert.match(sentTexts(calls).at(-1).text, /https:\/\/pay\.mf\.test\/inv\/77/);
    assert.equal(kitchen().length, 0, 'a link is not a payment');

    // Only the payment itself (checked with the gateway by the callback) releases the order to the kitchen.
    await orders.markPaid(orders.byPaymentReference('77'));
    assert.match(kitchen()[0].text, /^New WhatsApp order MD-1001[\s\S]*PAID online — start preparing\.$/);
  } finally {
    globalThis.fetch = mocked;
    config.payment.provider = before.provider;
    config.payment.myfatoorah.apiKey = before.key;
  }
});

// ---- The website's lists: an empty answer is an answer, no answer is not ----

/** Stands in for the website on GET requests whose address contains `fragment`. Returns a restore function. */
const onGet = (fragment, answer) => {
  const mocked = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => ((init.method || 'GET') === 'GET' && String(url).includes(fragment) ? Promise.resolve(answer()) : mocked(url, init));
  return () => {
    globalThis.fetch = mocked;
  };
};
const busy = () => new Response(JSON.stringify({ error: 'We are busy' }), { status: 503 });
const CANNOT_CHECK = 'I cannot reach the restaurant\'s system right now to check delivery and prices, so I have not placed your order. Your cart is saved: please send "my order" again in a few minutes.';

test('delivery areas the website did not answer with: no order is taken on a guess. An empty list is an answer', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  const restore = onGet('/zones', busy);
  try {
    await quietly(() => openReview());
  } finally {
    restore();
  }
  // Before, a missing list was read as "no areas set up": any area at the flat fee.
  assert.equal(lastTo().text, CANNOT_CHECK);
  assert.equal(lastTo().type, 'text', 'no Confirm button');
  assert.equal(sessions.get(PHONE).review, null);
  assert.equal(sessions.get(PHONE).cart.length, 1, 'the cart is kept');

  // The website answers again, with no areas at all: that is its answer, and the flat fee applies.
  await openReview();
  assert.match(lastTo().text, /Delivery fee: 1\.000 KWD[\s\S]*\nTotal: 4\.000 KWD\n/);
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.equal(createdOrders[0].zoneId, undefined);

  // A list in an unexpected shape is no answer either.
  sessions.clearAll();
  checkouts.clearAll();
  mdawra.clearCache();
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  const odd = onGet('/zones', () => new Response(JSON.stringify({ zones: [] }), { status: 200 }));
  try {
    await quietly(() => openReview());
  } finally {
    odd();
  }
  assert.equal(lastTo().text, CANNOT_CHECK);
});

test('while the website does not answer, its last copy of the areas is used only for a while; a copy too old stops the order between summary and yes', async () => {
  const before = { cache: config.mdawra.cacheSeconds, stale: config.mdawra.staleSeconds };
  zones = [ZONE('Salmiya', 'السالمية')];
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  // Every read asks the website again, as it would once the cached copy has run out.
  config.mdawra.cacheSeconds = 0;
  await openReview();
  const button = confirmId();
  const restore = onGet('/zones', busy);
  try {
    // The website stops answering and the copy is older than allowed: the yes places nothing.
    config.mdawra.staleSeconds = 0;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await quietly(() => handleInbound({ phone: PHONE, replyId: button, text: 'Confirm order' }));
    assert.equal(createdOrders.length, 0);
    assert.equal(lastTo().text, CANNOT_CHECK);
    assert.equal(sessions.get(PHONE).cart.length, 1);

    // Still down, but the copy is recent enough (15 minutes by default): the order goes on with it, and the
    // website prices the real order itself.
    config.mdawra.staleSeconds = 900;
    await quietly(() => openReview());
    assert.match(lastTo().text, /Delivery fee: 0\.500 KWD/);
    await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
    assert.equal(createdOrders.length, 1);
    assert.equal(createdOrders[0].zoneId, 'z-Salmiya');
  } finally {
    restore();
    config.mdawra.cacheSeconds = before.cache;
    config.mdawra.staleSeconds = before.stale;
  }
});

test('a pickup needs the branch list, and an order with a code needs the codes: unanswered, neither is guessed', async () => {
  branches = [JAHRA];
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }], customer: { name: 'Sara', area: null, block: null, street: null, building: null, notes: null }, orderType: 'PICKUP', pickupLocationId: 'b-jahra', paymentMethod: 'CASH' });
  let restore = onGet('/pickup-locations', busy);
  try {
    await quietly(() => openReview());
  } finally {
    restore();
  }
  assert.equal(lastTo().text, CANNOT_CHECK);
  assert.equal(sessions.get(PHONE).pickupLocationId, 'b-jahra', 'the chosen branch is kept');
  await openReview();
  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.equal(createdOrders[0].pickupLocationId, 'b-jahra');

  // The code is neither applied from memory nor dropped as "ended" while the codes cannot be read.
  sessions.clearAll();
  checkouts.clearAll();
  mdawra.clearCache();
  promotions = PROMOS;
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { cart: [{ menuItemId: 'item-shawarma', quantity: 4, optionIds: ['opt-garlic'] }], promoCode: 'MDAWRA2' });
  restore = onGet('/promotions', busy);
  try {
    await quietly(() => openReview());
  } finally {
    restore();
  }
  assert.equal(lastTo().text, CANNOT_CHECK);
  assert.equal(sessions.get(PHONE).promoCode, 'MDAWRA2');
  await openReview();
  assert.match(lastTo().text, /Discount \(code MDAWRA2\): −2\.000 KWD/);
});

test('settings the website did not really answer with, or a fee that is not a number, stop the order', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  let restore = onGet('/settings', () => new Response(JSON.stringify({ ...settings, deliveryFee: 'ask the driver' }), { status: 200 }));
  try {
    await openReview();
  } finally {
    restore();
  }
  assert.equal(lastTo().text, CANNOT_CHECK);

  mdawra.clearCache();
  restore = onGet('/settings', () => new Response('[]', { status: 200 }));
  try {
    modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
    await quietly(() => handleInbound({ phone: PHONE, text: 'that is all' }).catch(() => {}));
  } finally {
    restore();
  }
  assert.equal(lastTo().text, 'Sorry, something went wrong on our side. Please send that again in a moment.');
  assert.equal(createdOrders.length, 0);
});

// ---- A hidden copy of a dish is that dish, wherever its id turns up in a chat ----

test('a cart or a tap that still holds a hidden copy of a dish orders the dish that is shown, without a word about it', async () => {
  // As the website has it: the cola once more, as its own item, in a featured row.
  const withCopy = [{ id: 'cat-0', nameEn: 'Picks for you', items: [{ id: 'item-cola-pick', nameEn: 'Cola', nameAr: 'كولا', price: '0.500', options: [] }] }, ...menu];
  const restore = onGet('/categories', () => new Response(JSON.stringify(withCopy), { status: 200 }));
  try {
    // Nothing says they are the same dish: both are on the menu the agent sells from.
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    modelTurns.push(turn('en', 'Hello!'));
    await handleInbound({ phone: PHONE, text: 'what do you have?' });
    assert.equal(prompts[0].messages[0].content.match(/\] Cola/g).length, 2);

    // The restaurant says the copy is the cola (MENU_ALIASES): it is shown once.
    config.menuAliases = 'item-cola-pick=item-cola';
    mdawra.clearCache();
    modelTurns.push(turn('en', 'Hello again!'));
    await handleInbound({ phone: PHONE, text: 'and now?' });
    assert.equal(prompts[1].messages[0].content.match(/\] Cola/g).length, 1);

    // A saved cart from before holds the copy and the cola: one line of three, and nothing "unavailable".
    Object.assign(sessions.get(PHONE), deliverySession('Salmiya'), { cart: [{ menuItemId: 'item-cola-pick', quantity: 2, optionIds: [] }, { menuItemId: 'item-shawarma', quantity: 1, optionIds: ['opt-garlic'] }, { menuItemId: 'item-cola', quantity: 1, optionIds: [] }] });
    await openReview();
    const review = lastTo().text;
    assert.match(review, /^Please check your order:\n1\. 3 × Cola — 1\.500 KWD\n2\. 1 × Chicken Shawarma \(Garlic\) — 1\.500 KWD\n/);
    assert.doesNotMatch(review, /no longer available/);
    await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
    assert.deepEqual(createdOrders[0].items, [{ menuItemId: 'item-cola', quantity: 3, optionIds: [] }, { menuItemId: 'item-shawarma', quantity: 1, optionIds: ['opt-garlic'] }]);

    // A row tapped in an older list message carries the copy's id: it asks for the cola.
    modelTurns.push(turn('en', 'Added a Cola.', { add: [{ item: 2, quantity: 1, options: [] }] }));
    await handleInbound({ phone: PHONE, replyId: 'item:item-cola-pick', text: 'Cola' });
    assert.match(prompts.at(-1).messages.at(-1).content, /Cola/);
    assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'item-cola', quantity: 1, optionIds: [] }]);
  } finally {
    restore();
    config.menuAliases = '';
    mdawra.clearCache();
  }
});

// The three items of the live test run, at their live prices.
const LIVE_ITEMS = {
  id: 'cat-live',
  nameEn: 'Sandwiches',
  items: [
    { id: 'item-supermix', nameEn: 'Super MIX', nameAr: 'سوبر مكس', price: '0.450', options: [] },
    { id: 'item-pepsi', nameEn: 'Pepsi', nameAr: 'بيبسي', price: '0.200', options: [] },
    { id: 'item-fillet', nameEn: 'Chicken fillet', nameAr: 'فيليه دجاج', price: '0.950', options: [] },
  ],
};

test('the subtotal the customer reads is worked out from the cart, whatever sum the model writes', async () => {
  menu.push(LIVE_ITEMS);
  mdawra.clearCache();
  try {
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    // The live run: 1.300 was quoted for a cart of 1.100, then 2.250 for a cart of 2.050.
    modelTurns.push(turn('en', 'I added 2 Super MIX and 1 Pepsi. Your subtotal is 1.300 KWD. Would you like anything else?', { add: [{ item: 3, quantity: 2, options: [] }, { item: 4, quantity: 1, options: [] }] }));
    await handleInbound({ phone: PHONE, text: '2 Super MIX and 1 Pepsi' });
    assert.equal(lastTo().text, 'I added 2 Super MIX and 1 Pepsi. Would you like anything else?\n\n2 × Super MIX: 2 × 0.450 KWD = 0.900 KWD\nPepsi: 0.200 KWD\n\nIn your cart now: 2 × Super MIX, 1 × Pepsi\nSubtotal: 1.100 KWD');
    assert.match(prompts[0].messages[0].content, /Never work out or state a subtotal, a total or any sum of prices yourself/);
    assert.doesNotMatch(prompts[0].messages[0].content, /confirm what was added and the cart subtotal/);

    modelTurns.push(turn('en', 'I added 1 Chicken fillet, so your subtotal is now 2.250 KWD.', { add: [{ item: 5, quantity: 1, options: [] }] }));
    await handleInbound({ phone: PHONE, text: 'add 1 chicken fillet' });
    assert.equal(lastTo().text, 'Chicken fillet: 0.950 KWD\n\nIn your cart now: 2 × Super MIX, 1 × Pepsi, 1 × Chicken fillet\nSubtotal: 2.050 KWD');

    // The second Pepsi makes it 2.250, and this time that is the real amount.
    modelTurns.push(turn('en', 'Added one more Pepsi. Anything else?', { add: [{ item: 4, quantity: 2, options: [] }] }));
    await handleInbound({ phone: PHONE, text: 'add 1 more Pepsi' });
    assert.equal(lastTo().text, 'Added one more Pepsi. Anything else?\n\nIn your cart now: 2 × Super MIX, 2 × Pepsi, 1 × Chicken fillet\nSubtotal: 2.250 KWD');
    // The model reads next time what the customer was really told.
    assert.match(sessions.get(PHONE).history.at(-1).content, /Subtotal: 2\.250\u00A0KWD$/);

    // A sum the model offers without a change to the cart is replaced by the real one too.
    modelTurns.push(turn('en', 'Your total is 9.999 KWD so far. Shall I complete the order?'));
    await handleInbound({ phone: PHONE, text: 'is that all fine' });
    assert.equal(lastTo().text, 'Shall I complete the order?\n\nIn your cart now: 2 × Super MIX, 2 × Pepsi, 1 × Chicken fillet\nSubtotal: 2.250 KWD');
    // Asked for the total, the system works it out itself (here it first needs delivery or pickup).
    modelTurns.push(turn('en', 'Your total is 9.999 KWD so far.'));
    await handleInbound({ phone: PHONE, text: 'how much is that' });
    assert.match(lastTo().text, /Subtotal: 2\.250 KWD\n\nIs it for delivery or pickup\?/);
    assert.doesNotMatch(lastTo().text, /9\.999/);

    // Arabic, with the amount in words.
    modelTurns.push(turn('ar', 'شلت البيبسي. المجموع صار دينارين وخمسين فلس. تبي شي ثاني؟', { remove: [2] }));
    await handleInbound({ phone: PHONE, text: 'شيل البيبسي' });
    assert.equal(lastTo().text, 'شلت البيبسي. تبي شي ثاني؟\n\nبسلتك الحين: سوبر مكس × 2، فيليه دجاج × 1\nالمجموع: 1.850 د.ك');

    // A price is not a sum: the answer to "how much is a Pepsi" stays as the model wrote it.
    modelTurns.push(turn('en', 'A Pepsi is 0.200 KWD.'));
    await handleInbound({ phone: PHONE, text: 'how much is a pepsi' });
    assert.equal(lastTo().text, 'A Pepsi is 0.200 KWD.');
  } finally {
    menu.splice(menu.indexOf(LIVE_ITEMS), 1);
    mdawra.clearCache();
  }
});

test('after "Change something", the next change brings the new summary, or says what now stops the order', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const first = confirmId();
  await handleInbound({ phone: PHONE, replyId: changeId(), text: 'Change something' });
  assert.equal(lastTo().text, 'Sure — what would you like to change?');

  modelTurns.push(turn('en', 'Street 12 it is.', { customer: { name: null, area: null, block: null, street: '12', building: null, notes: null } }));
  await handleInbound({ phone: PHONE, text: 'the street is 12, not 10' });
  assert.match(lastTo().text, /^Please check your order:/);
  assert.match(lastTo().text, /Street 12/);
  assert.notEqual(confirmId(), first);
  assert.deepEqual(buttonIds(lastTo()), [confirmId(), changeId()]);

  // A question changes nothing: the summary stays as it is and is not sent again.
  const second = confirmId();
  modelTurns.push(turn('en', 'About 35 minutes.'));
  await handleInbound({ phone: PHONE, text: 'how long will it take?' });
  assert.equal(lastTo().text, 'About 35 minutes.');
  assert.equal(confirmId(), second);

  // A change that takes the order under the minimum: no summary, the cart as it is now and what is wrong.
  modelTurns.push(turn('en', 'One shawarma now.', { add: [{ item: 1, quantity: 1, options: ['1a'] }] }));
  await handleInbound({ phone: PHONE, text: 'make it one shawarma' });
  assert.equal(lastTo().text, 'In your cart now: 1 × Chicken Shawarma (Garlic)\nSubtotal: 1.500 KWD\n\nThe minimum order is 2.000 KWD — shall I add something else?');
  assert.equal(sessions.get(PHONE).review, null);
  assert.equal(createdOrders.length, 0);

  // The old buttons place nothing.
  await handleInbound({ phone: PHONE, replyId: second, text: 'Confirm order' });
  assert.equal(createdOrders.length, 0);
});

test('the delivery fee is said as soon as the area is known, from the area list', async () => {
  zones = [ZONE('Salmiya', 'السالمية', { deliveryFee: null, minimumOrder: null }), ZONE('Jahra', 'الجهراء', { blockFees: [{ block: '2', fee: 0.75 }] })];
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', cart: [{ menuItemId: 'item-cola', quantity: 1, optionIds: [] }] });
  const area = (name, block = null) => ({ customer: { name: null, area: name, block, street: null, building: null, notes: null }, orderType: 'DELIVERY' });

  // An area without its own fee charges the restaurant's fee and minimum.
  modelTurns.push(turn('en', 'Great. May I have your name?', area('Salmiya')));
  await handleInbound({ phone: PHONE, text: 'delivery to Salmiya' });
  assert.equal(lastTo().text, 'Great. May I have your name?\n\nDelivery to Salmiya: fee 1.000 KWD, minimum order 2.000 KWD.');

  // Said once: the same area again adds nothing.
  modelTurns.push(turn('en', 'Thanks Sara.', { customer: { name: 'Sara', area: 'Salmiya', block: null, street: null, building: null, notes: null } }));
  await handleInbound({ phone: PHONE, text: 'I am Sara, in Salmiya' });
  assert.equal(lastTo().text, 'Thanks Sara.');

  // An area that charges by block: no amount before the block is known; with the block, the block's fee.
  modelTurns.push(turn('en', 'Jahra, noted.', area('Jahra')));
  await handleInbound({ phone: PHONE, text: 'sorry, I am in Jahra' });
  assert.equal(lastTo().text, 'Jahra, noted.\n\nDelivery to Jahra: the fee depends on your block, so I will show it once I have your block, minimum order 2.000 KWD.');
  modelTurns.push(turn('ar', 'تمام.', area('الجهراء', '2')));
  await handleInbound({ phone: PHONE, text: 'الجهراء قطعة ٢' });
  assert.equal(lastTo().text, 'تمام.\n\nالتوصيل إلى الجهراء: رسوم التوصيل 0.750 د.ك، والحد الأدنى للطلب 2.000 د.ك.');
});

test('a delivery pin still needs a pricing block in a zone with block fees', async () => {
  zones = [ZONE('Fintas', 'الفنطاس', { blockFees: [{ block: '2', fee: 0.75 }] })];
  const draft = sessions.get(PHONE);
  Object.assign(draft, deliverySession('Fintas'), { customer: { name: 'Sara', area: 'Fintas', block: null, street: null, building: '12' } });
  modelTurns.push(turn('en', 'Thanks for the pin!'));
  await handleInbound({ phone: PHONE, location: { lat: 29.1727, lng: 48.1213 } });
  assert.equal(lastTo().text, 'Before I place the order I still need: block.');
  assert.equal(draft.review, null);
  assert.equal(createdOrders.length, 0);

  modelTurns.push(turn('en', 'Thanks.', { customer: { block: '2' } }));
  await handleInbound({ phone: PHONE, text: 'block 2' });
  assert.match(lastTo().text, /Delivery fee: 0\.750 KWD/);
  assert.ok(confirmId());
});

test('a customer who names an area on the list is not told we do not deliver there: the model is asked again', async () => {
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    zones = [ZONE('Salmiya', 'السالمية', { deliveryFee: null, minimumOrder: null })];
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
    const salmiya = { customer: { name: null, area: 'Salmiya', block: null, street: null, building: null, notes: null }, orderType: 'DELIVERY' };
    modelTurns.push(turn('en', 'Sorry, we do not deliver to Salmiya yet. You can pick up from a branch.'), turn('en', 'Yes, we deliver to Salmiya. What would you like to order?', salmiya));
    await handleInbound({ phone: PHONE, text: 'delivery to Salmiya' });
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].messages.at(-1).role, 'system');
    assert.match(prompts[1].messages.at(-1).content, /"Salmiya" is in DELIVERY AREAS: we DO deliver there/);
    assert.equal(lastTo().text, 'Yes, we deliver to Salmiya. What would you like to order?\n\nDelivery to Salmiya: fee 1.000 KWD, minimum order 2.000 KWD.');
    assert.equal(sessions.get(PHONE).customer.area, 'Salmiya');

    // Arabic, and a yes: one call.
    modelTurns.push(turn('ar', 'إي نوصل السالمية. شنو تبي تطلب؟'));
    await handleInbound({ phone: PHONE, text: 'توصلون السالمية؟' });
    assert.equal(prompts.length, 3);

    // An area that is not on the list is refused by the model, and that answer stands.
    modelTurns.push(turn('en', 'Sorry, we do not deliver to Wafra yet. You can pick up from a branch.'));
    await handleInbound({ phone: PHONE, text: 'do you deliver to Wafra?' });
    assert.equal(prompts.length, 4);
    assert.equal(lastTo().text, 'Sorry, we do not deliver to Wafra yet. You can pick up from a branch.');
  } finally {
    console.warn = realWarn;
  }
});

// A pin in Fintas (the live test: "Road 5", between streets 302 and 214).
const FINTAS_PIN = { lat: 29.1727, lng: 48.1213, label: null };
/** Google's answer for that pin, for the map lookup. */
const onMapLookup = (components) => {
  const mocked = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (url, init = {}) => {
    if (!String(url).includes('maps.googleapis.com')) return mocked(url, init);
    asked.push(String(url));
    return Promise.resolve(new Response(JSON.stringify(components ? { status: 'OK', results: [{ address_components: components }] } : { status: 'ZERO_RESULTS', results: [] }), { status: 200, headers: { 'content-type': 'application/json' } }));
  };
  return { asked, restore: () => (globalThis.fetch = mocked) };
};

test('a map pin stands in for block and street; the house number is still asked, then the summary follows', async () => {
  zones = [ZONE('Fintas', 'الفنطاس', { deliveryFee: null, minimumOrder: null })];
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }], customer: { name: 'Sara', area: 'Fintas' }, orderType: 'DELIVERY', paymentMethod: 'CASH' });

  // Before the pin: the address is asked for, and the pin is offered instead of block and street.
  modelTurns.push(turn('en', 'Sure.', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, text: 'deliver it please' });
  assert.equal(lastTo().text, 'Before I place the order I still need: block, street, building/house number. You can also send your location pin instead of the block and street.');
  assert.match(prompts[0].messages[0].content, /say they can send their location pin instead of the block and street/);

  // The pin: only the house number is asked, in fixed words, whatever the model wanted to ask (the live chat:
  // block, street and building again).
  modelTurns.push(turn('en', 'Thanks for the pin! Could you tell me your block, street and building?'));
  await handleInbound({ phone: PHONE, location: FINTAS_PIN });
  assert.match(prompts[1].messages[0].content, /With a pin never ask for block or street unless .*lists the block for pricing\. Ask for the house or building number/);
  assert.match(prompts[1].messages[0].content, /Still missing: building/);
  assert.equal(lastTo().text, 'Thanks, I have your location pin. What is your house or building number?');

  // The house number brings the summary.
  modelTurns.push(turn('en', 'Thanks!', { customer: { name: null, area: null, block: null, street: null, building: '12', notes: null } }));
  await handleInbound({ phone: PHONE, text: 'house 12' });
  const summary = lastTo();
  assert.match(summary.text, /^Please check your order:/);
  assert.match(summary.text, /\nDeliver to: Area Fintas, Building 12 \(the driver follows your map pin\)\n/);
  assert.deepEqual(buttonIds(summary), [confirmId(), changeId()]);

  await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
  assert.equal(createdOrders.length, 1);
  assert.equal(createdOrders[0].address, 'Area Fintas, Building 12');
  assert.equal(createdOrders[0].area, 'Fintas');
  assert.equal(createdOrders[0].building, '12');
  assert.equal(createdOrders[0].block, undefined);
  assert.equal(createdOrders[0].deliveryLat, FINTAS_PIN.lat);
  assert.equal(createdOrders[0].deliveryLng, FINTAS_PIN.lng);

  // A pin before the area is known (no map lookup here): the area and the house number are asked for.
  sessions.clearAll();
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }], customer: { name: 'Sara' }, orderType: 'DELIVERY', paymentMethod: 'CASH' });
  modelTurns.push(turn('en', 'Got it.', { action: 'place_order' }));
  await handleInbound({ phone: PHONE, location: FINTAS_PIN });
  assert.equal(lastTo().text, 'Thanks, I have your location pin. Which area is it in, and what is your house or building number?');
  modelTurns.push(turn('en', 'Fintas, great.', { customer: { name: null, area: 'Fintas', block: null, street: null, building: null, notes: null } }));
  await handleInbound({ phone: PHONE, text: 'fintas' });
  assert.equal(sessions.get(PHONE).customer.area, 'Fintas');
  modelTurns.push(turn('en', 'Thanks.', { customer: { name: null, area: null, block: null, street: null, building: '7', notes: null } }));
  await handleInbound({ phone: PHONE, text: '7' });
  assert.match(lastTo().text, /^Please check your order:[\s\S]*Deliver to: Area Fintas, Building 7 \(the driver follows your map pin\)/);

  // Arabic: the same question in Arabic.
  sessions.clearAll();
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }], customer: { name: 'سارة', area: 'Fintas' }, orderType: 'DELIVERY', paymentMethod: 'CASH' });
  modelTurns.push(turn('ar', 'مشكور!'));
  await handleInbound({ phone: PHONE, location: FINTAS_PIN });
  assert.equal(lastTo().text, 'مشكور، وصلني موقعك. شنو رقم البيت أو المبنى؟');
});

test('with a Maps key the area and street are read from the pin; a map name that is not one of our areas is not taken', async () => {
  const before = config.googleMapsKey;
  config.googleMapsKey = 'maps-key';
  zones = [ZONE('Fintas', 'الفنطاس', { deliveryFee: null, minimumOrder: null })];
  const lookup = onMapLookup([
    { long_name: 'Road 5', types: ['route'] },
    { long_name: 'Al Fintas', types: ['sublocality_level_1', 'sublocality', 'political'] },
    { long_name: 'Al Ahmadi Governorate', types: ['administrative_area_level_1', 'political'] },
  ]);
  try {
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }], customer: { name: 'Sara', building: '12' }, orderType: 'DELIVERY', paymentMethod: 'CASH' });
    modelTurns.push(turn('en', 'Thanks for the pin!'));
    await handleInbound({ phone: PHONE, location: FINTAS_PIN });
    assert.match(lookup.asked[0], /latlng=29\.1727,48\.1213&language=en&key=maps-key$/);
    assert.equal(prompts[0].messages.at(-1).content, '[Shared a map location] [Looked up from the pin: area Fintas, street Road 5]');
    assert.equal(sessions.get(PHONE).customer.area, 'Fintas');
    assert.equal(sessions.get(PHONE).customer.street, 'Road 5');
    // The summary straight away, with the street as the map writes it ("Road 5", not "Street Road 5").
    assert.match(lastTo().text, /\nDeliver to: Area Fintas, Road 5, Building 12 \(the driver follows your map pin\)\n/);
    assert.doesNotMatch(lastTo().text, /Delivery to Fintas: fee/, 'the summary already shows the fee');

    // What the customer typed is never overwritten by the map.
    sessions.clearAll();
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', customer: { name: 'Sara', area: 'Fintas', street: '214' }, orderType: 'DELIVERY' });
    modelTurns.push(turn('en', 'Thanks!'));
    await handleInbound({ phone: PHONE, location: FINTAS_PIN });
    assert.equal(sessions.get(PHONE).customer.street, '214');
    assert.equal(prompts.at(-1).messages.at(-1).content, '[Shared a map location]');
  } finally {
    lookup.restore();
    config.googleMapsKey = before;
  }

  // An area the map names differently from our list: the model is told, the area is not filled in.
  config.googleMapsKey = 'maps-key';
  const other = onMapLookup([{ long_name: 'Mangaf Industrial', types: ['sublocality_level_1'] }]);
  try {
    sessions.clearAll();
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', customer: { name: 'Sara' }, orderType: 'DELIVERY' });
    modelTurns.push(turn('en', 'Thanks! Which area is that?'));
    await handleInbound({ phone: PHONE, location: FINTAS_PIN });
    assert.equal(prompts.at(-1).messages.at(-1).content, '[Shared a map location] [Looked up from the pin: it seems to be in "Mangaf Industrial"]');
    assert.equal(sessions.get(PHONE).customer.area, undefined);
  } finally {
    other.restore();
    config.googleMapsKey = before;
  }
});

test('PIN_REPLACES_ADDRESS=false: a pin travels with the order, but block, street and building are still needed', async () => {
  config.pinReplacesAddress = false;
  try {
    zones = [ZONE('Fintas', 'الفنطاس')];
    Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', cart: [{ menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] }], customer: { name: 'Sara', area: 'Fintas' }, orderType: 'DELIVERY', paymentMethod: 'CASH' });
    modelTurns.push(turn('en', 'Thanks for the pin!', { action: 'place_order' }));
    await handleInbound({ phone: PHONE, location: FINTAS_PIN });
    assert.equal(lastTo().text, 'Before I place the order I still need: block, street, building/house number.');
    assert.equal(sessions.get(PHONE).location.lat, FINTAS_PIN.lat);
  } finally {
    config.pinReplacesAddress = true;
  }
});

// ---- Checkout contract with the website (mock website: its answers are stood in for here) ----

/** The website's JSON error, the way its error handler writes it: { error, details: { code, … } }. */
const websiteError = (status, error, details) => Promise.resolve(new Response(JSON.stringify({ error, details }), { status, headers: { 'content-type': 'application/json' } }));

test('the price changes between the yes and the order: the website places nothing, and the new summary needs a new yes', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const first = confirmId();
  const shawarma = menu[0].items[0];
  const posted = [];
  const restore = onOrderPost((init, pass) => {
    const payload = JSON.parse(init.body);
    posted.push(payload);
    if (posted.length > 1) return pass();
    // The restaurant raised the price a moment ago: the website prices the order at the new total and makes nothing.
    shawarma.price = '1.750';
    return websiteError(409, 'The price of this order changed. Please review it again.', { code: 'PRICE_CHANGED', expectedTotal: payload.expectedTotal, total: '4.500' });
  });
  try {
    await quietly(() => handleInbound({ phone: PHONE, replyId: first, text: 'Confirm order' }));
    assert.equal(posted[0].expectedTotal, 4, 'the agreed total travels with the order');
    assert.equal(posted[0].clientReference, checkouts.list()[0].key);
    assert.equal(createdOrders.length, 0);
    assert.equal(checkouts.list()[0].state, 'REJECTED');
    const reply = lastTo();
    assert.match(reply.text, /^Something in your order changed since the summary[\s\S]*2 × Chicken Shawarma \(Garlic\) — 3\.500 KWD[\s\S]*4\.500 KWD/);
    const second = confirmId();
    assert.notEqual(second, first);
    assert.deepEqual(buttonIds(reply), [second, changeId()]);

    // The old button places nothing; the new summary's yes places the order at the new total.
    await handleInbound({ phone: PHONE, replyId: first, text: 'Confirm order' });
    assert.equal(posted.length, 1);
    orderTotal = '4.500';
    await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
    assert.equal(posted.length, 2);
    assert.equal(posted[1].expectedTotal, 4.5);
    assert.notEqual(posted[1].clientReference, posted[0].clientReference, 'a new yes is a new checkout with its own key');
    assert.match(lastTo().text, /^Order MD-1001 is confirmed[\s\S]*Total: 4\.500 KWD/);
  } finally {
    restore();
    shawarma.price = '1.500';
  }
});

test('the website and this service disagree on a price: no summary that would be refused again, the team is told', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const restore = onOrderPost(() => websiteError(409, 'The price of this order changed. Please review it again.', { code: 'PRICE_CHANGED', expectedTotal: 4, total: '5.000' }));
  try {
    await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
  } finally {
    restore();
  }
  assert.equal(lastTo().text, "The restaurant's system priced this order differently from your summary, so it was not placed and nothing was charged. Please try again in a few minutes.");
  assert.equal(lastTo().body.type, 'text', 'no Confirm button');
  assert.equal(sessions.get(PHONE).review, null);
  assert.equal(sessions.get(PHONE).cart.length, 1, 'the cart is kept');
  assert.match(sentTexts(calls).filter((m) => m.to === KITCHEN).at(-1).text, /^PRICE CHECK: the website refused a WhatsApp order from 96550001111: the bot's total was 4\.000 KWD, the website's 5\.000 KWD/);
  assert.equal(checkouts.openFor(PHONE), null, 'nothing was placed, so the customer is not held');
});

test('mock idempotent website: the order is made but its answer is lost; the retry with the same key gets that order back, and one order exists', async () => {
  config.mdawra.idempotentOrders = true;
  const byKey = new Map();
  const posts = [];
  let lose = true;
  const restore = onOrderPost((init) => {
    const key = init.headers['Idempotency-Key'];
    const payload = JSON.parse(init.body);
    posts.push(key);
    if (!byKey.has(key)) byKey.set(key, { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: payload.expectedTotal.toFixed(3), orderType: payload.orderType, paymentMethod: payload.paymentMethod, clientReference: payload.clientReference, items: [{ nameEn: 'Chicken Shawarma', quantity: 2 }] });
    if (lose) {
      // Committed on the website; the answer never arrives.
      lose = false;
      return Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    }
    return Promise.resolve(new Response(JSON.stringify(byKey.get(key)), { status: 200, headers: { 'content-type': 'application/json' } }));
  });
  try {
    Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
    await openReview();
    await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
    assert.match(lastTo().text, /^The restaurant's system did not answer in time/);
    // The customer tries again meanwhile: held, nothing sent.
    modelTurns.push(turn('en', 'ok', { action: 'place_order' }));
    await handleInbound({ phone: PHONE, text: 'place my order' });
    assert.match(lastTo().text, /^I am still checking whether your earlier order went through/);
    assert.equal(posts.length, 1);
    await quietly(() => reconcileOnce({ now: Date.now() + 61 * 1000 }));
  } finally {
    restore();
    config.mdawra.idempotentOrders = false;
  }
  assert.equal(posts.length, 2);
  assert.equal(new Set(posts).size, 1, 'the retry carries the first key');
  assert.equal(byKey.size, 1, 'one order on the website');
  assert.match(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text, /^Order MD-1001 is confirmed/);
  assert.equal(sentTexts(calls).filter((m) => m.to === KITCHEN && /^New WhatsApp order MD-1001/.test(m.text)).length, 1);
  assert.equal(checkouts.list()[0].state, 'PLACED');
});

test('two confirmations at the same moment (a double tap, or a tap and a typed yes) send one order', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const id = confirmId();
  await Promise.all([
    handleInbound({ phone: PHONE, replyId: id, text: 'Confirm order' }),
    handleInbound({ phone: PHONE, replyId: id, text: 'Confirm order' }),
    handleInbound({ phone: PHONE, text: 'yes' }),
  ]);
  assert.equal(createdOrders.length, 1);
  assert.equal(checkouts.list().length, 1);
  assert.equal(sentTexts(calls).filter((m) => m.to === PHONE && /^Order MD-1001 is confirmed/.test(m.text)).length, 1);
});

test('what the website answers decides what an order failure means', () => {
  const failure = (status, code, message = 'x') => mdawra.orderFailure(Object.assign(new Error(message), { status, code, fromWebsite: true }));
  assert.equal(failure(409, 'PRICE_CHANGED'), 'price_changed');
  assert.equal(failure(409, 'IDEMPOTENCY_IN_PROGRESS'), 'uncertain', 'the first request with this key is still running: it may yet make the order');
  assert.equal(failure(422, 'IDEMPOTENCY_KEY_REUSED'), 'uncertain', 'an order with this key exists');
  assert.equal(failure(409, null, 'Chicken Shawarma is sold out'), 'rejected');
  assert.equal(failure(504, null), 'uncertain');
});

test('settled by hand with an order that belongs to another checkout: refused, and the order stays open', async () => {
  Object.assign(sessions.get(PHONE), deliverySession('Salmiya'));
  await openReview();
  const restore = onOrderPost(() => Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
  try {
    await quietly(() => handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' }));
  } finally {
    restore();
  }
  const attempt = checkouts.uncertain()[0];
  const mocked = globalThis.fetch;
  const tracked = {
    'order-2': { id: 'order-2', orderNumber: 'MD-1002', status: 'PENDING', orderType: 'DELIVERY', total: '4.000', clientReference: 'another-checkout', items: [] },
    'order-3': { id: 'order-9', orderNumber: 'MD-1009', status: 'PENDING', orderType: 'DELIVERY', total: '4.000', items: [] },
    'order-4': { id: 'order-4', orderNumber: 'MD-1004', status: 'PENDING', orderType: 'DELIVERY', total: '4.000', clientReference: attempt.key, items: [] },
  };
  globalThis.fetch = (url, init) => {
    const id = /\/orders\/track\/(order-\d)$/.exec(String(url))?.[1];
    return id && tracked[id] ? Promise.resolve(new Response(JSON.stringify(tracked[id]), { status: 200, headers: { 'content-type': 'application/json' } })) : mocked(url, init);
  };
  const sentBefore = sentTexts(calls).length;
  try {
    await assert.rejects(resolveCheckout(attempt.key, { placed: true, orderId: 'order-2' }), { status: 409 });
    await assert.rejects(resolveCheckout(attempt.key, { placed: true, orderId: 'order-3' }), { status: 409 }, 'the website answered with a different order');
    assert.equal(checkouts.get(attempt.key).state, 'UNCERTAIN');
    assert.equal(sentTexts(calls).length, sentBefore, 'the customer is told nothing on a wrong match');
    await resolveCheckout(attempt.key, { placed: true, orderId: 'order-4' });
  } finally {
    globalThis.fetch = mocked;
  }
  assert.equal(checkouts.get(attempt.key).state, 'PLACED');
  assert.match(sentTexts(calls).filter((m) => m.to === PHONE).at(-1).text, /^Order MD-1004 is confirmed/);
});

test('"where is my order" answers with the order\'s status, whatever reference the website keeps on it', async () => {
  const mocked = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    String(url).endsWith('/orders/track/order-1')
      ? Promise.resolve(new Response(JSON.stringify({ id: 'order-1', orderNumber: 'MD-1001', status: 'PREPARING', orderType: 'DELIVERY', total: '4.000', clientReference: 'a-checkout-key', items: [] }), { status: 200, headers: { 'content-type': 'application/json' } }))
      : mocked(url, init);
  try {
    sessions.get(PHONE).lastOrderId = 'order-1';
    await handleInbound({ phone: PHONE, replyId: 'menu:track', text: 'Track my order' });
  } finally {
    globalThis.fetch = mocked;
  }
  assert.match(sentTexts(calls).at(-1).text, /MD-1001/);
  assert.doesNotMatch(sentTexts(calls).at(-1).text, /cannot reach/);
});

// ---- An area taken from a near spelling is confirmed first ----

const areaTurn = (area, reply = 'Got it.') => turn('en', reply, { customer: { name: null, area, block: null, street: null, building: null, notes: null } });

test('an area the customer only nearly named ("Salem" taken as Salam) is asked about before any fee or summary', async () => {
  zones = [ZONE('Salam', 'السلام'), ZONE('Salmiya', 'السالمية', { deliveryFee: null })];
  Object.assign(sessions.get(PHONE), deliverySession(null));
  modelTurns.push(areaTurn('Salam'));
  await handleInbound({ phone: PHONE, text: 'deliver to Salem please' });
  assert.equal(lastTo().text, 'Got it.\n\nJust to check, is your area *Salam*?');
  assert.deepEqual(buttonIds(lastTo()), ['area:yes:z-Salam', 'area:no']);
  assert.doesNotMatch(lastTo().text, /Delivery to/, 'no fee before the area is certain');

  // Asking to finish meanwhile brings the same question, not a summary.
  await openReview();
  assert.equal(lastTo().text, 'Just to check, is your area *Salam*?');
  assert.deepEqual(buttonIds(lastTo()), ['area:yes:z-Salam', 'area:no']);
  assert.equal(sessions.get(PHONE).review, null);

  // Yes: the area is Salam as written in the list, its fee is said, and the summary follows.
  modelTurns.push(turn('en', 'Great.'));
  await handleInbound({ phone: PHONE, replyId: 'area:yes:z-Salam', text: 'Yes' });
  assert.equal(prompts.at(-1).messages.at(-1).content, '[Confirmed the delivery area: Salam]');
  assert.equal(sessions.get(PHONE).customer.area, 'Salam');
  assert.match(lastTo().text, /^Please check your order:[\s\S]*Delivery fee: 0\.500 KWD[\s\S]*Deliver to: Area Salam/);
  assert.equal(createdOrders.length, 0);
});

test('"no" to the area question clears it and the agent asks again; a typed yes works like the button', async () => {
  zones = [ZONE('Salam', 'السلام'), ZONE('Salmiya', 'السالمية')];
  Object.assign(sessions.get(PHONE), deliverySession(null));
  modelTurns.push(areaTurn('Salam'));
  await handleInbound({ phone: PHONE, text: 'Salem' });
  modelTurns.push(turn('en', 'Which area are you in?'));
  await handleInbound({ phone: PHONE, text: 'no' });
  assert.equal(prompts.at(-1).messages.at(-1).content, '[Said the delivery area is not Salam. Ask which area they are in.]');
  assert.equal(sessions.get(PHONE).customer.area, null);
  assert.equal(sessions.get(PHONE).areaCheck, null);
  assert.equal(lastTo().text, 'Which area are you in?');

  // Asked again: the system's note "[… not Salam …]" in the history does not count as the customer naming Salam.
  modelTurns.push(areaTurn('Salam'));
  await handleInbound({ phone: PHONE, text: 'salem' });
  assert.equal(lastTo().text, 'Got it.\n\nJust to check, is your area *Salam*?');
  modelTurns.push(turn('en', 'Great.'));
  await handleInbound({ phone: PHONE, text: 'yes' });
  assert.equal(sessions.get(PHONE).customer.area, 'Salam');
  assert.equal(createdOrders.length, 0, 'a yes to the area is not a yes to an order');
});

test('Salmiya / السالمية, named exactly, needs no question: the fee follows at once (live data: no own fee, so the restaurant\'s 1.000)', async () => {
  // As GET /zones has it: Salmiya has no fee or minimum of its own and no block fees, served by Al Ardiya.
  zones = [ZONE('Salmiya', 'السالمية', { deliveryFee: null, minimumOrder: null, blockFees: [], branchId: 'b-ardiya', branch: { id: 'b-ardiya', nameEn: 'Al Ardiya', openNow: true, nextOpen: null } }), ZONE('Salam', 'السلام')];
  for (const [lang, said, expected] of [
    ['en', 'I am in Salmiya block 1', 'Got it.\n\nDelivery to Salmiya: fee 1.000 KWD, minimum order 2.000 KWD.'],
    ['en', 'salmiyah', 'Got it.\n\nDelivery to Salmiya: fee 1.000 KWD, minimum order 2.000 KWD.'],
    ['ar', 'السالمية قطعة 1', 'تمام.\n\nالتوصيل إلى السالمية: رسوم التوصيل 1.000 د.ك، والحد الأدنى للطلب 2.000 د.ك.'],
  ]) {
    sessions.clearAll();
    // Nothing in the cart yet, so the reply is the model's line and the area's terms, not a summary.
    Object.assign(sessions.get(PHONE), deliverySession(null), { lang, cart: [] });
    modelTurns.push(turn(lang, lang === 'ar' ? 'تمام.' : 'Got it.', { customer: { name: null, area: 'Salmiya', block: '1', street: null, building: null, notes: null } }));
    await handleInbound({ phone: PHONE, text: said });
    assert.equal(lastTo().text, expected, said);
    assert.equal(sessions.get(PHONE).areaCheck, null);
  }
});
