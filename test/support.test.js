// The dashboard's support inbox: the bot copies every chat message, complaint and "talk to our team" request to
// the website, and staff answer customers from the dashboard through POST /support/reply.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { mockFetch, menu, settings, bodyOf } = await import('./helpers.js');
const { app } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const sessions = await import('../src/sessions.js');
const orders = await import('../src/orders.js');
const support = await import('../src/support.js');
const { handleInbound } = await import('../src/flow.js');

const PHONE = '96555123456';
const KITCHEN = '96599990000';
const KEY = 'inbox-key';

let server;
let base;
let realFetch;
let calls;
let modelCalls;
let logAnswer;
let sendAnswer;
let transcriptions;

before(async () => {
  realFetch = globalThis.fetch;
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  config.support.key = '';
});

beforeEach(() => {
  config.support.key = KEY;
  sessions.clearAll();
  orders.clearAll();
  support.clearAll();
  modelCalls = 0;
  transcriptions = 0;
  logAnswer = () => ({ json: { ok: true } });
  sendAnswer = () => ({ json: { messages: [{ id: `wamid.out${calls.length}` }] } });
  calls = mockFetch({
    'GET /categories': () => ({ json: menu }),
    'GET /settings': () => ({ json: { ...settings, contactPhone: '+965 22008080' } }),
    'GET /pickup-locations': () => ({ json: [] }),
    'GET /zones': () => ({ json: [] }),
    'POST /support/log': (_url, init) => logAnswer(JSON.parse(init.body).entries),
    'POST /12345/messages': () => sendAnswer(),
    'GET /staff-voice': () => ({ json: { url: 'https://cdn.test/long.ogg', mime_type: 'audio/ogg' } }),
    'GET https://cdn.test/long.ogg': () => ({ buffer: Buffer.alloc(16) }),
    'POST /audio/transcriptions': () => {
      transcriptions += 1;
      return { json: { text: 'A transcribed message.' } };
    },
    'POST /chat/completions': () => {
      modelCalls += 1;
      return { json: { choices: [{ message: { content: JSON.stringify({ lang: 'en', reply: 'Hello! What would you like?', add: [], remove: [], photos: [], customer: {}, orderType: null, paymentMethod: null, action: 'none' }) } }] } };
    },
  });
  const mocked = globalThis.fetch;
  globalThis.fetch = (url, init) => (String(url).startsWith(base) ? realFetch(url, init) : mocked(url, init));
});

const logged = () => calls.filter((c) => c.url.endsWith('/support/log')).flatMap((c) => bodyOf(c).entries);
const sentTo = (phone) => calls.filter((c) => c.url.includes('/12345/messages')).map(bodyOf).filter((b) => b.to === phone);
const post = (path, body, key = KEY) =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-support-key': key } : {}) }, body: JSON.stringify(body) });

test('off without SUPPORT_INBOX_KEY: nothing is copied and the reply routes do not exist', async () => {
  config.support.key = '';
  await handleInbound({ phone: PHONE, waName: 'Ali', text: 'hello there', eventId: 'wamid.in1' });
  assert.deepEqual(support.queued(), []);
  assert.equal((await post('/support/reply', { phone: PHONE, text: 'Hi' })).status, 404);
  assert.equal(logged().length, 0);
});

test('a chat is copied in words staff can read: the customer, the bot, a tap, "talk to our team"; never the team number', async () => {
  await handleInbound({ phone: PHONE, waName: 'Ali', text: 'hello there', eventId: 'wamid.in1' });
  await handleInbound({ phone: PHONE, waName: 'Ali', replyId: 'menu:team', text: 'Talk to our team', eventId: 'wamid.in2' });
  await support.flush();

  const posted = calls.find((c) => c.url.endsWith('/support/log'));
  assert.equal(posted.init.headers['X-Support-Key'], KEY);
  assert.equal(posted.init.headers['X-Tenant'], 'mdawra');
  const entries = logged();
  assert.deepEqual(
    entries.map((e) => [e.direction, e.kind, e.body]),
    [
      ['INBOUND', 'MESSAGE', 'hello there'],
      ['OUTBOUND', 'MESSAGE', 'Hello! What would you like?'],
      ['INBOUND', 'MESSAGE', '[Tapped: Talk to our team]'],
      ['INBOUND', 'HANDOFF', 'Asked to talk to the team: Tapped "Talk to our team"'],
      // With the inbox on, staff answer in this chat: no phone number to call.
      ['OUTBOUND', 'MESSAGE', "I've passed your chat to our team, someone will reply here in this chat."],
    ],
  );
  assert.ok(entries.every((e) => e.phone === PHONE));
  assert.equal(entries[0].name, 'Ali');
  assert.equal(entries[0].waMessageId, 'wamid.in1');
  assert.match(entries[1].waMessageId, /^wamid\.out/);
  // The team was alerted on its own number, told where to answer, and that alert is not part of the customer's conversation.
  assert.equal(sentTo(KITCHEN).length, 1);
  assert.match(sentTo(KITCHEN)[0].text.body, /Reply in the dashboard Inbox\./);
  assert.ok(!entries.some((e) => e.phone === KITCHEN));
  assert.deepEqual(support.queued(), []);
});

test('a complaint reaches the inbox with its reference', async () => {
  Object.assign(sessions.get(PHONE, 'Ali'), { greeted: true, lang: 'en', complaint: { stage: 'DESCRIBE' } });
  await handleInbound({ phone: PHONE, waName: 'Ali', text: 'the food arrived cold', eventId: 'wamid.c1' });
  await support.flush();
  const complaint = logged().find((e) => e.kind === 'COMPLAINT');
  assert.equal(complaint.body, 'the food arrived cold');
  assert.equal(complaint.ref, orders.listComplaints()[0].ref);
  assert.equal(complaint.id, `complaint:${complaint.ref}`);
});

test('while the website does not answer the copies wait; a batch it refuses as malformed is dropped', async () => {
  const realError = console.error;
  console.error = () => {};
  try {
    logAnswer = () => ({ status: 503, json: { error: 'down' } });
    await handleInbound({ phone: PHONE, waName: 'Ali', text: 'hello there', eventId: 'wamid.in1' });
    assert.equal(await support.flush(), false);
    assert.equal(support.queued().length, 2, 'the message and the reply wait');

    logAnswer = () => ({ json: { ok: true } });
    assert.equal(await support.flush(), true);
    assert.deepEqual(support.queued(), []);

    logAnswer = () => ({ status: 400, json: { error: 'bad entry' } });
    support.record({ phone: PHONE, body: 'x' });
    assert.equal(await support.flush(), true);
    assert.deepEqual(support.queued(), []);
  } finally {
    console.error = realError;
  }
});

test('a staff answer from the inbox reaches the customer, and the bot keeps quiet until it is handed back', async () => {
  assert.equal((await post('/support/reply', { phone: PHONE, text: 'Hi' }, null)).status, 401);
  assert.equal((await post('/support/reply', { phone: PHONE, text: 'Hi' }, 'wrong-key')).status, 401);
  assert.equal((await post('/support/reply', { phone: 'abc', text: 'Hi' })).status, 400);

  const res = await post('/support/reply', { phone: `+${PHONE}`, text: 'Hi Ali, this is Mona from Modawrah. How can I help?', author: 'Mona' });
  assert.equal(res.status, 200);
  const answer = await res.json();
  assert.equal(answer.ok, true);
  assert.match(answer.waMessageId, /^wamid\.out/);
  assert.ok(Date.parse(answer.botPausedUntil) > Date.now() + 29 * 60_000);
  assert.equal(sentTo(PHONE).at(-1).text.body, 'Hi Ali, this is Mona from Modawrah. How can I help?');

  // The customer answers: copied to the inbox, and the bot says nothing.
  const sent = sentTo(PHONE).length;
  await handleInbound({ phone: PHONE, waName: 'Ali', text: 'my order is late', eventId: 'wamid.in3' });
  assert.equal(modelCalls, 0);
  assert.equal(sentTo(PHONE).length, sent);

  // Handed back: the bot answers again, knowing what staff said.
  assert.equal((await post('/support/release', { phone: PHONE })).status, 200);
  await handleInbound({ phone: PHONE, waName: 'Ali', text: 'thanks, one more thing', eventId: 'wamid.in4' });
  assert.equal(modelCalls, 1);
  assert.equal(sentTo(PHONE).length, sent + 1);
  assert.ok(sessions.get(PHONE).history.some((h) => h.content === '[Staff, Mona]: Hi Ali, this is Mona from Modawrah. How can I help?'));

  await support.flush();
  const entries = logged();
  const staff = entries.find((e) => e.author === 'Mona');
  assert.equal(staff.direction, 'OUTBOUND');
  assert.equal(staff.body, 'Hi Ali, this is Mona from Modawrah. How can I help?');
  assert.ok(entries.some((e) => e.direction === 'INBOUND' && e.body === 'my order is late'));
});

test('one invalid inbox entry does not prevent the others from reaching the dashboard', async () => {
  const accepted = [];
  logAnswer = (entries) => {
    if (entries.some(({ body }) => body === 'invalid')) return { status: 400 };
    accepted.push(...entries.map(({ body }) => body));
    return { json: { ok: true } };
  };
  for (const body of ['first', 'invalid', 'last']) support.record({ phone: PHONE, body });
  assert.equal(await support.flush(), true);
  assert.deepEqual(accepted, ['first', 'last']);
});

test('every inbox copy has an id the website takes, so one copy without an id never blocks the others', async () => {
  // The website's supportLogSchema: an id of 1 to 200 characters once trimmed, or the whole batch is refused.
  const accepted = [];
  logAnswer = (entries) => {
    if (entries.some((e) => typeof e.id !== 'string' || !e.id.trim() || e.id.trim().length > 200)) return { status: 400, json: { error: 'id' } };
    accepted.push(...entries);
    return { json: { ok: true } };
  };
  const long = 'x'.repeat(300);
  support.record({ phone: PHONE, body: 'no id at all' });
  support.record({ id: undefined, phone: PHONE, body: 'id undefined' });
  support.record({ id: null, phone: PHONE, body: 'id null' });
  support.record({ id: '   ', phone: PHONE, body: 'id blank' });
  support.record({ id: 42, phone: PHONE, body: 'id a number' });
  support.record({ id: long, phone: PHONE, body: 'id too long' });
  support.record({ id: long, phone: PHONE, body: 'id too long, sent again' });
  support.record({ id: 'complaint:C-TEST1', phone: PHONE, kind: 'COMPLAINT', body: 'a good id' });
  // A message that went out while WhatsApp gave back no message id (noteSent passes id: undefined).
  support.noteSent({ to: PHONE, type: 'text', text: { body: 'sent without a message id' } }, undefined);
  support.noteSent({ to: PHONE, type: 'text', text: { body: 'sent with one' } }, 'wamid.TEST2');

  assert.equal(await support.flush(), true);
  assert.equal(calls.filter((c) => c.url.endsWith('/support/log')).length, 1, 'all in one batch: none was refused');
  assert.equal(accepted.length, 10);
  for (const entry of accepted) assert.ok(typeof entry.id === 'string' && entry.id.length >= 1 && entry.id.length <= 200, entry.body);
  const idOf = (body) => accepted.find((e) => e.body === body).id;
  assert.equal(idOf('id a number'), '42');
  assert.equal(idOf('a good id'), 'complaint:C-TEST1');
  assert.equal(idOf('sent with one'), 'wa:wamid.TEST2');
  assert.match(idOf('id too long'), /^h:[0-9a-f]{64}$/);
  assert.equal(idOf('id too long, sent again'), idOf('id too long'), 'the same long id stays the same, so the website takes it once');
  const others = accepted.filter((e) => !e.body.startsWith('id too long')).map((e) => e.id);
  assert.equal(new Set(others).size, others.length, 'a new id is unique each time');
});

test('copies saved on disk without an id get one when they are read back, and go out with the rest', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-ids-'));
  const realDir = config.dataDir;
  config.dataDir = dir;
  try {
    const at = '2026-12-24T10:00:00.000Z';
    fs.writeFileSync(path.join(dir, 'support-outbox.json'), JSON.stringify([
      { at, phone: PHONE, direction: 'INBOUND', kind: 'MESSAGE', body: 'saved without an id' },
      { id: '', at, phone: PHONE, direction: 'OUTBOUND', kind: 'MESSAGE', body: 'saved with an empty id' },
      { id: 'in:wamid.TEST3', at, phone: PHONE, direction: 'INBOUND', kind: 'MESSAGE', body: 'saved with an id' },
      null,
    ]));
    const sent = [];
    logAnswer = (entries) => {
      if (entries.some((e) => typeof e.id !== 'string' || !e.id.trim())) return { status: 400, json: { error: 'id' } };
      sent.push(...entries);
      return { json: { ok: true } };
    };
    assert.equal(support.resume(), 3, 'the empty line is left out');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'support-outbox.json'), 'utf8'));
    assert.ok(onDisk.every((e) => typeof e.id === 'string' && e.id), 'the ids are saved back at once');
    assert.equal(await support.flush(), true);
    assert.deepEqual(sent.map((e) => e.body), ['saved without an id', 'saved with an empty id', 'saved with an id']);
    assert.equal(sent[2].id, 'in:wamid.TEST3');
  } finally {
    support.clearAll();
    config.dataDir = realDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the bot remains active when WhatsApp returns no message ID for a staff reply', async () => {
  sendAnswer = () => ({ json: {} });
  assert.equal((await post('/support/reply', { phone: PHONE, text: 'Hi' })).status, 502);
  assert.equal(sessions.peek(PHONE)?.staffUntil ?? null, null);
});

test('voice notes over the size limit are not transcribed during staff takeover', async () => {
  const limit = config.limits.maxVoiceBytes;
  config.limits.maxVoiceBytes = 8;
  try {
    sessions.get(PHONE).staffUntil = Date.now() + 60_000;
    await handleInbound({ phone: PHONE, audioId: 'staff-voice' });
    await support.flush();
    assert.equal(transcriptions, 0);
    assert.ok(logged().some(({ body }) => body === '[Voice note exceeds the transcription size limit]'));
  } finally {
    config.limits.maxVoiceBytes = limit;
  }
});

test('WhatsApp refusing a staff answer (more than 24 hours since the customer wrote) comes back with its code', async () => {
  const realError = console.error;
  console.error = () => {};
  try {
    sendAnswer = () => ({ status: 400, json: { error: { message: 'Re-engagement message', code: 131047 } } });
    const res = await post('/support/reply', { phone: PHONE, text: 'Hello again', author: 'Mona' });
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: 'Re-engagement message', code: 131047 });
    assert.equal(sessions.peek(PHONE)?.staffUntil ?? null, null, 'nothing was sent, so the bot is not paused');
  } finally {
    console.error = realError;
  }
});
