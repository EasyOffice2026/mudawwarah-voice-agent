import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { settings, menu, mockFetch } from './helpers.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as notices from '../src/notices.js';
import * as mdawra from '../src/mdawra.js';
import { handleInbound } from '../src/flow.js';

const PHONE = '96550001111';
const KITCHEN = '96599990000';
const CONTACT = '+965 2200 1111';

let orderStatus;
// Numbers WhatsApp refuses to send to for now.
let refuse;
// Every message WhatsApp accepted, in order: { to, type, text, id }.
let accepted;
let trackCalls;
// When set, the website's tracking answer waits for it.
let holdTrack;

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
const text = (body) => ({ type: 'text', text: body });
const track = (extra = {}) =>
  orders.track({ order: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '4', orderType: 'DELIVERY' }, phone: PHONE, lang: 'en', paymentMethod: 'CASH', ...extra });

beforeEach(() => {
  sessions.clearAll();
  orders.clearAll();
  mdawra.clearCache();
  orderStatus = 'PENDING';
  refuse = new Set();
  accepted = [];
  trackCalls = 0;
  holdTrack = null;
  mockFetch({
    'GET /settings': () => ({ json: { ...settings, contactPhone: CONTACT } }),
    'GET /categories': () => ({ json: menu }),
    'GET /orders/track/order-1': async () => {
      trackCalls += 1;
      if (holdTrack) await holdTrack;
      return { json: { id: 'order-1', orderNumber: 'MD-1001', status: orderStatus, orderType: 'DELIVERY' } };
    },
    'POST /12345/messages': (_url, init) => {
      const body = JSON.parse(init.body);
      if (refuse.has(body.to)) return { status: 500, json: { error: { message: 'WhatsApp is busy' } } };
      const id = `wamid.out-${accepted.length + 1}`;
      accepted.push({ to: body.to, type: body.type, text: body.text?.body ?? body.interactive?.body?.text ?? '', id });
      return { json: { messages: [{ id }] } };
    },
  });
});

test('what the website says about an order is recorded at once; a message WhatsApp refuses is sent again later, not lost', async () => {
  const entry = track();
  refuse.add(PHONE);
  orderStatus = 'PREPARING';
  await quietly(() => orders.pollOnce());
  // The status is known, whether or not the customer could be told.
  assert.equal(entry.status, 'PREPARING');
  assert.ok(entry.statusAt >= entry.createdAt);
  const notice = notices.get('status:order-1:PREPARING');
  assert.deepEqual([notice.state, notice.tries, notice.error], ['QUEUED', 1, 'WhatsApp is busy']);
  assert.deepEqual(textsTo(PHONE), []);

  // WhatsApp works again. The next try waits its time; then the message goes out, once.
  refuse.clear();
  await orders.pollOnce();
  assert.equal(notice.tries, 1, 'not tried again before it is due');
  await notices.deliverDue({ now: Date.now() + 31_000 });
  assert.deepEqual(textsTo(PHONE), ['Order MD-1001 is being prepared.']);
  assert.deepEqual([notice.state, notice.tries, notice.waId], ['SENT', 2, 'wamid.out-1']);
  await orders.pollOnce();
  await notices.deliverDue({ now: Date.now() + 60 * 60_000 });
  assert.equal(textsTo(PHONE).length, 1);
});

test('a status message that never got out is dropped when a newer status of the same order is known', async () => {
  track();
  refuse.add(PHONE);
  orderStatus = 'PREPARING';
  await quietly(() => orders.pollOnce());
  orderStatus = 'OUT_FOR_DELIVERY';
  await quietly(() => orders.pollOnce());
  assert.equal(notices.get('status:order-1:PREPARING').state, 'SUPERSEDED');
  refuse.clear();
  await notices.deliverDue({ now: Date.now() + 10 * 60_000 });
  assert.deepEqual(textsTo(PHONE), ['Order MD-1001 is out for delivery 🛵']);
});

test('the customer\'s and the team\'s notices are separate: one failing neither skips nor delays the other, and each is retried alone', async () => {
  const entry = track({ paymentMethod: 'ONLINE', paymentReference: 'order-1', kitchenText: 'New WhatsApp order MD-1001' });
  refuse.add(PHONE);
  await quietly(() => orders.markPaid(entry));
  assert.equal(entry.paid, true);
  assert.deepEqual(textsTo(KITCHEN), ['New WhatsApp order MD-1001\nPAID online — start preparing.']);
  assert.deepEqual(textsTo(PHONE), []);
  refuse.clear();
  await notices.deliverDue({ now: Date.now() + 31_000 });
  assert.deepEqual(textsTo(PHONE), ['Payment received for order MD-1001 — thank you! The kitchen is starting on it now.']);
  assert.equal(textsTo(KITCHEN).length, 1, 'the kitchen is not told twice');
  await orders.markPaid(entry);
  assert.equal(accepted.length, 2, 'marking it paid again says nothing more');

  // The other way round: the team number cannot be reached, the customer still hears at once.
  orders.clearAll();
  accepted = [];
  const second = track({ paymentMethod: 'ONLINE', paymentReference: 'order-1' });
  refuse.add(KITCHEN);
  await quietly(() => orders.markPaid(second));
  assert.equal(textsTo(PHONE).length, 1);
  assert.deepEqual(textsTo(KITCHEN), []);
  refuse.clear();
  await notices.deliverDue({ now: Date.now() + 31_000 });
  assert.deepEqual(textsTo(KITCHEN), ['Order MD-1001 PAID online — start preparing.']);
  assert.equal(textsTo(PHONE).length, 1);
});

test('notices about one order reach a customer in order, and one that keeps failing is given up on after the last try', async () => {
  track();
  refuse.add(PHONE);
  orderStatus = 'DELIVERED';
  await quietly(() => orders.pollOnce());
  // "Delivered" could not go out, so "did you receive it?" was not sent ahead of it.
  assert.equal(notices.get('status:order-1:DELIVERED').tries, 1);
  assert.equal(notices.get('receipt:order-1').tries, 0);
  refuse.clear();
  await notices.deliverDue({ now: Date.now() + 31_000 });
  assert.deepEqual(accepted.map((m) => [m.type, m.text]), [['text', 'Order MD-1001 has been delivered.'], ['interactive', 'Did you receive order MD-1001 in good condition?']]);

  refuse.add(PHONE);
  const stuck = await quietly(() => notices.send({ to: PHONE, kind: 'payment-failed', message: text('never arrives') }));
  await quietly(async () => {
    for (let hour = 1; hour <= 12; hour += 1) await notices.deliverDue({ now: Date.now() + hour * 60 * 60_000 });
  });
  assert.deepEqual([stuck.state, stuck.tries], ['FAILED', 8]);
  assert.deepEqual(notices.failed().map((n) => n.id), [stuck.id]);
  assert.deepEqual(notices.queued(), []);
});

test('Meta\'s delivery reports are matched to the message they are about: delivered, read, failed and sent again, failed for good', async () => {
  const one = await notices.send({ to: PHONE, kind: 'status-preparing', message: text('one') });
  assert.deepEqual([one.state, one.waId], ['SENT', 'wamid.out-1']);
  assert.equal(notices.onStatus({ id: 'wamid.out-1', status: 'sent' }).state, 'SENT');
  assert.equal(notices.onStatus({ id: 'wamid.out-1', status: 'delivered' }).state, 'DELIVERED');
  assert.equal(notices.onStatus({ id: 'wamid.out-1', status: 'read' }).state, 'READ');
  assert.equal(notices.onStatus({ id: 'wamid.out-1', status: 'delivered' }).state, 'READ', 'a late "delivered" does not undo "read"');
  assert.equal(notices.onStatus({ id: 'wamid.someone-elses', status: 'delivered' }), null, 'a chat reply is not a notice');

  // Meta could not deliver it for a reason that passes: it goes out again, as a new message.
  const two = await notices.send({ to: PHONE, kind: 'status-ready', message: text('two') });
  await quietly(async () => notices.onStatus({ id: two.waId, status: 'failed', errors: [{ code: 131016, title: 'Service unavailable' }] }));
  assert.deepEqual([two.state, two.error], ['QUEUED', '131016 Service unavailable']);
  await notices.deliverDue({ now: Date.now() + 31_000 });
  assert.deepEqual([two.state, two.tries, two.waId], ['SENT', 2, 'wamid.out-3']);
  assert.deepEqual(textsTo(PHONE), ['one', 'two', 'two']);

  // The 24-hour window is closed: another try cannot help, so there is none.
  const three = await notices.send({ to: PHONE, kind: 'status-delivered', message: text('three') });
  await quietly(async () => notices.onStatus({ id: three.waId, status: 'failed', errors: [{ code: 131047, title: 'Re-engagement message' }] }));
  assert.equal(three.state, 'FAILED');
  await notices.deliverDue({ now: Date.now() + 60 * 60_000 });
  assert.equal(textsTo(PHONE).filter((t) => t === 'three').length, 1);
});

test('a polling pass that is still running is not joined by a second one', async () => {
  track();
  orderStatus = 'PREPARING';
  let release;
  holdTrack = new Promise((resolve) => {
    release = resolve;
  });
  const first = orders.pollOnce();
  const second = orders.pollOnce();
  assert.equal(second, first, 'the second call gets the pass already under way');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(trackCalls, 1);
  assert.equal(orders.pollingState().busy, true);
  release();
  await first;
  assert.deepEqual(textsTo(PHONE), ['Order MD-1001 is being prepared.']);
  assert.equal(orders.pollingState().busy, false);
  // The same holds for sending: two calls, one pass.
  const sending = notices.deliverDue();
  assert.equal(notices.deliverDue(), sending);
  await sending;
  holdTrack = null;
  orderStatus = 'OUT_FOR_DELIVERY';
  await orders.pollOnce();
  assert.equal(trackCalls, 2, 'a new pass runs once the first is over');
});

test('"Talk to our team": the customer is told what really happened to the alert', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en' });
  await handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' });
  assert.deepEqual(textsTo(KITCHEN), [`Customer ${PHONE} asked for a person: "Tapped "Talk to our team""`]);
  assert.equal(textsTo(PHONE).at(-1), `I have passed this to the restaurant team; someone will get back to you here shortly. For anything urgent, call ${CONTACT}.`);

  // Meta reports later that the alert never reached the team (nobody there wrote to the bot in the last 24 hours):
  // the customer is not left waiting for an answer that will not come.
  const alert = notices.list().find((n) => n.audience === 'team');
  await quietly(async () => notices.onStatus({ id: alert.waId, status: 'failed', errors: [{ code: 131047, title: 'Re-engagement message' }] }));
  await notices.deliverDue();
  assert.equal(textsTo(PHONE).at(-1), `I could not reach our team on WhatsApp just now. Please call us on ${CONTACT}.`);

  // WhatsApp refuses the alert outright: nothing is promised. The alert is still tried again for the team, and the
  // customer, who already knows, hears nothing more about it.
  refuse.add(KITCHEN);
  await quietly(() => handleInbound({ phone: PHONE, replyId: 'menu:team', text: 'Talk to our team' }));
  assert.equal(textsTo(PHONE).at(-1), `I could not reach our team on WhatsApp just now. Please call us on ${CONTACT}.`);
  const told = textsTo(PHONE).length;
  refuse.clear();
  await notices.deliverDue({ now: Date.now() + 31_000 });
  assert.equal(textsTo(KITCHEN).length, 2);
  const retried = notices.list().find((n) => n.audience === 'team' && n.tries === 2);
  await quietly(async () => notices.onStatus({ id: retried.waId, status: 'failed', errors: [{ code: 131047, title: 'Re-engagement message' }] }));
  await notices.deliverDue();
  assert.equal(textsTo(PHONE).length, told);
});

test('a complaint and "not received" promise a call back only when the team was alerted', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'en', complaint: { stage: 'DESCRIBE' } });
  await handleInbound({ phone: PHONE, text: 'the food arrived cold' });
  assert.match(textsTo(PHONE).at(-1), /^Your complaint is logged as C-\d{4}-\d{4}\. Our team will review it and contact you shortly\.$/);
  assert.match(textsTo(KITCHEN).at(-1), /^Complaint C-\d{4}-\d{4} from 96550001111: "the food arrived cold"$/);

  refuse.add(KITCHEN);
  sessions.get(PHONE).complaint = { stage: 'DESCRIBE' };
  await quietly(() => handleInbound({ phone: PHONE, text: 'and the bread was missing' }));
  assert.match(textsTo(PHONE).at(-1), /^Your complaint is logged as C-\d{4}-\d{4}b?\. I could not reach our team on WhatsApp just now\. Please call us on \+965 2200 1111\.$/);
  assert.equal(orders.listComplaints().length, 2, 'the complaint is logged either way');

  track({ status: 'DELIVERED' });
  await quietly(() => handleInbound({ phone: PHONE, replyId: 'notreceived:order-1', text: 'No' }));
  assert.equal(textsTo(PHONE).at(-1), `Sorry about that. Please call us on ${CONTACT} so we can sort it out right away.`);
  refuse.clear();
  track({ status: 'DELIVERED' });
  await handleInbound({ phone: PHONE, replyId: 'notreceived:order-1', text: 'No' });
  assert.equal(textsTo(PHONE).at(-1), 'Sorry about that. I have alerted the restaurant and someone will contact you right away.');
});
