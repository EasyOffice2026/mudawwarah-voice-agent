// Arabic lines with numbers, as WhatsApp lays them out on a phone (src/rtl.js): the item name first, then the
// quantity and the price ("شاورما دجاج (ثوم) × 2 = 3.000 د.ك"), د.ك instead of KWD, and a right-to-left mark at the
// start of every Arabic line with a number. English stays exactly as it was.
// Every phone number, name, address and message here is made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { menu as baseMenu, settings as baseSettings, mockFetch, sentMessages, checkouts } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import { handleInbound } from '../src/flow.js';
import { config } from '../src/config.js';
import { rtl, isArabic } from '../src/rtl.js';
import { money, itemLine } from '../src/agent.js';

const RLM = '\u200F';
const LRM = '\u200E';
const PHONE = '96550008888';

// 1. The marks themselves

test('an Arabic line with numbers starts with a right-to-left mark and says د.ك after the amount', () => {
  // The line from the client's phone, as the model might still write it.
  assert.equal(rtl('2 × شاورما دجاج (ثوم): 2 × 1.500 KWD = 3.000 KWD'), `${RLM}2 × شاورما دجاج (ثوم): 2 × 1.500 د.ك = 3.000 د.ك`);
  // The website's daily report writes the currency first.
  assert.equal(rtl('المبيعات: KWD 48.250 · المتوسط: KWD 4.021'), `${RLM}المبيعات: 48.250 د.ك · المتوسط: 4.021 د.ك`);
  // Only lines with a number; a line with a link is left as it is (the link must stay a link).
  assert.equal(
    rtl('تم حفظ الطلب TST-0101 — المجموع 3.000 د.ك.\nادفع من هنا:\nhttps://pay.test/charge/a1b2c3'),
    `${RLM}تم حفظ الطلب TST-0101 — المجموع 3.000 د.ك.\nادفع من هنا:\nhttps://pay.test/charge/a1b2c3`,
  );
});

test('a phone number in groups stays left to right; dates, times and order numbers need nothing more', () => {
  assert.equal(rtl('اتصل فينا على +965 2200 1111'), `${RLM}اتصل فينا على ${LRM}+965 2200 1111`);
  assert.equal(rtl('اتصل على 2200 1111 أو 9900 1122'), `${RLM}اتصل على ${LRM}2200 1111 أو ${LRM}9900 1122`);
  assert.equal(rtl('الرقم 2200-1111'), `${RLM}الرقم 2200-1111`);
  assert.equal(rtl('التاريخ 2026-12-23، من 11:00 إلى 23:00'), `${RLM}التاريخ 2026-12-23، من 11:00 إلى 23:00`);
  assert.equal(rtl('الطلب AQE20261215-0002 جاهز'), `${RLM}الطلب AQE20261215-0002 جاهز`);
});

test('English is not touched, even with numbers, KWD, phones or an Arabic name in it', () => {
  for (const text of [
    '2 × Chicken Shawarma (Garlic): 2 × 1.500 KWD = 3.000 KWD',
    'Your total:\n1. 2 × Falafel — 0.600 KWD\nTotal: 1.600 KWD',
    'Call us on +965 2200 1111',
    'Complaint C-1 from 96550001234 (order TST-1): "الطلب متأخر"',
  ]) {
    assert.equal(rtl(text), text);
  }
  assert.equal(isArabic('Delivery to Salmiya: fee 1.000 KWD'), false);
  // An Arabic message with an English item name and a long link is still Arabic.
  assert.equal(isArabic('بسلتك الحين: Super Mix × 2\nhttps://menu.test/m/abcdefghijklmnopqrstuvwxyz'), true);
});

test('applying it twice changes nothing more; د.ك and the order of an item line in each language', () => {
  const once = rtl('اتصل على +965 2200 1111\nالإجمالي: 4.800 KWD');
  assert.equal(rtl(once), once);
  assert.equal(money(1.5), '1.500 KWD');
  assert.equal(money(1.5, 'ar'), '1.500 د.ك');
  assert.equal(itemLine(2, 'Falafel'), '2 × Falafel');
  assert.equal(itemLine(2, 'فلافل', 'ar'), 'فلافل × 2');
});

// 2. The bot's real replies, end to end through the flow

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

const FALAFEL = { id: 'item-falafel', nameEn: 'Falafel', nameAr: 'فلافل', price: '0.300', options: [] };
const BRANCH = { id: 'b-west', nameEn: 'West', nameAr: 'الغرب', hours: Array.from({ length: 7 }, (_, day) => ({ day, open: '00:00', close: '00:00', closed: false })), prepMinutes: 20, isActive: true };
const SALMIYA = { id: 'z-salmiya', nameEn: 'Salmiya', nameAr: 'السالمية', branchId: 'b-west', deliveryFee: 1, minimumOrder: 2, isActive: true, branch: { id: 'b-west', nameEn: 'West', openNow: true, nextOpen: null } };

let calls;
let modelTurns;

beforeEach(() => {
  sessions.clearAll();
  checkouts.clearAll();
  orders.clearAll();
  mdawra.clearCache();
  config.priceBeforeAdd = false;
  config.storeHours = '';
  const menu = structuredClone(baseMenu);
  menu[0].items.splice(1, 0, structuredClone(FALAFEL));
  modelTurns = [];
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: { ...baseSettings, paymentMethods: 'CASH', onlinePayment: 'false' } }),
    'GET /pickup-locations': () => ({ json: [BRANCH] }),
    'GET /zones': () => ({ json: [SALMIYA] }),
    'POST /chat/completions': () => {
      const next = modelTurns.shift();
      assert.ok(next, 'model called more times than scripted');
      return { json: { choices: [{ message: { content: JSON.stringify(next) } }] } };
    },
    'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
  });
});

const start = (extra = {}) => {
  const session = sessions.get(PHONE);
  Object.assign(session, { greeted: true, lang: 'en', ...extra });
  session.customer = { ...session.customer, name: 'Test Customer', ...(extra.customer || {}) };
  return session;
};
// The text exactly as it goes to WhatsApp, marks included.
const raw = () => {
  const body = sentMessages(calls).at(-1).body;
  return body.text?.body ?? body.interactive?.body?.text;
};
const linesWithNumbers = (text) => text.split('\n').filter((l) => /\d/.test(l) && !/https?:/.test(l));

test('Arabic price: the name first, then the quantity, the total and the price of one, in د.ك, read right to left', async () => {
  start({ lang: 'ar' });
  modelTurns.push(turn('ar', 'أكيد', { quote: [{ item: 1, quantity: 2, options: ['1a'] }] }));
  await handleInbound({ phone: PHONE, text: 'بكم 2 شاورما بالثوم؟' });
  assert.equal(raw(), `أكيد\n\n${RLM}شاورما دجاج (ثوم) × 2 = 3.000 د.ك (سعر الحبة 1.500 د.ك)\n\nأضيفهم لسلتك؟`);
});

test('English price: exactly as before, no marks', async () => {
  start();
  modelTurns.push(turn('en', 'Sure', { quote: [{ item: 1, quantity: 2, options: ['1a'] }] }));
  await handleInbound({ phone: PHONE, text: 'how much are 2 shawarma with garlic?' });
  assert.equal(raw(), 'Sure\n\n2 × Chicken Shawarma (Garlic): 2 × 1.500 KWD = 3.000 KWD\n\nShall I add them to your cart?');
});

test('Arabic cart, total and delivery fee: every line with a number starts right to left, no KWD anywhere', async () => {
  start({
    lang: 'ar',
    orderType: 'DELIVERY',
    cart: [
      { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] },
      { menuItemId: 'item-falafel', quantity: 1, optionIds: [] },
      { menuItemId: 'item-cola', quantity: 1, optionIds: [] },
    ],
    customer: { area: 'Salmiya', block: '4', street: '2', building: '7' },
  });
  modelTurns.push(turn('ar', 'الحساب 3.800 KWD', { action: 'show_total' }));
  await handleInbound({ phone: PHONE, text: 'كم الحساب مع التوصيل؟' });
  const text = raw();
  assert.doesNotMatch(text, /KWD/);
  assert.match(text, new RegExp(`${RLM}1\\. شاورما دجاج \\(ثوم\\) × 2 — 3\\.000 د\\.ك\\n${RLM}2\\. فلافل × 1 — 0\\.300 د\\.ك\\n${RLM}3\\. كولا × 1 — 0\\.500 د\\.ك\\n${RLM}المجموع: 3\\.800 د\\.ك\\n${RLM}رسوم التوصيل: 1\\.000 د\\.ك \\(السالمية\\)\\n${RLM}الإجمالي: 4\\.800 د\\.ك`));
  for (const line of linesWithNumbers(text)) assert.ok(line.startsWith(RLM), line);
});

test('the Arabic cart after a change, and a sentence of the model\'s with KWD, read right to left in د.ك', async () => {
  start({ lang: 'ar', cart: [{ menuItemId: 'item-cola', quantity: 1, optionIds: [] }] });
  modelTurns.push(turn('ar', 'زدت لك فلافل. الكولا بـ 0.500 KWD.', { add: [{ item: 2, quantity: 3, options: [] }] }));
  await handleInbound({ phone: PHONE, text: 'زيد 3 فلافل' });
  const text = raw();
  assert.doesNotMatch(text, /KWD/);
  assert.match(text, new RegExp(`${RLM}بسلتك الحين: كولا × 1، فلافل × 3\\n${RLM}المجموع: 1\\.400 د\\.ك`));
  for (const line of linesWithNumbers(text)) assert.ok(line.startsWith(RLM), line);
});
