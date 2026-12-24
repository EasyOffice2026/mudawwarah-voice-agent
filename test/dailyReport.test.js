import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mockFetch, bodyOf } from './helpers.js';
import { config } from '../src/config.js';
import * as sessions from '../src/sessions.js';
import * as notices from '../src/notices.js';
import * as support from '../src/support.js';
import * as dailyReport from '../src/dailyReport.js';

// Made-up numbers only.
const OWNER = '96550007001';
const PARTNER = '96550007002';
const KEY = 'test-bot-key';
// 2026-12-23 at 23:30 in Kuwait (UTC+3).
const AT = Date.UTC(2026, 11, 23, 20, 30);
const MIN = 60 * 1000;
const REPORT_EN = 'Daily report · Test Kitchen · All branches\n2026-12-23\nOrders: 12 · Sales: KWD 48.250 · Average: KWD 4.021';
const REPORT_AR = 'التقرير اليومي · مطبخ تجريبي · كل الفروع\n2026-12-23\nالطلبات: 12 · المبيعات: KWD 48.250';

let website;
let calls;
let dir;

const reportCalls = () => calls.filter((c) => c.url.includes('/reports/daily/text'));
const whatsapp = () => calls.filter((c) => c.url.includes('/12345/messages')).map(bodyOf);
const wrote = (phone, ago) => {
  sessions.get(phone).lastInboundAt = AT - ago;
};
// The errors and warnings a test expects, kept out of the test output and returned to look at.
const logged = (t) => {
  const lines = [];
  for (const level of ['error', 'warn', 'log']) t.mock.method(console, level, (...args) => lines.push(args.join(' ')));
  return lines;
};

const answer = () => mockFetch({
  'GET /reports/daily/text': (url) => website(url),
  'POST /12345/messages': () => ({ json: { messages: [{ id: `wamid.${calls.length}` }] } }),
  'POST /support': () => ({ json: { ok: true } }),
});

beforeEach(() => {
  // The clock stands at the report time: notices drop records days old by the real clock, and the tests must not
  // depend on the day they are run.
  mock.timers.enable({ apis: ['Date'], now: AT });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mudawwarah-daily-'));
  config.dataDir = dir;
  Object.assign(config.dailyReport, { to: [OWNER, PARTNER], time: '23:30', lang: 'en', template: '', templateLang: '' });
  config.support.key = KEY;
  sessions.clearAll();
  notices.clearAll();
  support.clearAll();
  dailyReport.reload();
  website = () => ({ json: { date: '2026-12-23', branchId: null, lang: 'en', text: REPORT_EN } });
  calls = answer();
  wrote(OWNER, 2 * 60 * MIN);
  wrote(PARTNER, 5 * 60 * MIN);
});

afterEach(() => {
  mock.timers.reset();
  dailyReport.stop();
  config.dataDir = null;
  config.support.key = '';
  config.dailyReport.to = [];
  fs.rmSync(dir, { recursive: true, force: true });
});

test('off while DAILY_REPORT_TO is empty: the website is not even asked', async () => {
  config.dailyReport.to = [];
  const result = await dailyReport.tick({ now: AT + MIN });
  assert.equal(result.state, 'off');
  assert.equal(calls.length, 0);
});

// The client's choice for launch: no nightly report for now (DAILY_REPORT_TO left empty).
test('DAILY_REPORT_TO empty: nothing is ever sent, over two whole days, with the key, a template and the timer set', async (t) => {
  logged(t);
  Object.assign(config.dailyReport, { to: [], template: 'daily_report', templateLang: 'en' });
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: AT - 12 * 60 * MIN });
  // The service starting: no timer is set, so two days of clock time run nothing.
  dailyReport.start();
  mock.timers.tick(48 * 60 * MIN);
  // A check every 10 minutes anyway, through both report times and the 3 hours after them.
  for (let now = AT - 12 * 60 * MIN; now <= AT + 36 * 60 * MIN; now += 10 * MIN) {
    assert.equal((await dailyReport.tick({ now })).state, 'off');
  }
  await Promise.resolve();
  assert.equal(calls.length, 0, 'neither the website nor WhatsApp is called');
  assert.equal(notices.queued().length, 0);
  assert.equal(dailyReport.get('2026-12-23'), null);
  assert.equal(fs.existsSync(path.join(dir, 'daily-report.json')), false, 'nothing is written for any day');
});

test('DAILY_REPORT_TO unset, empty or only separators reads as no numbers', async () => {
  const { execFileSync } = await import('child_process');
  for (const value of [undefined, '', ' ', ' , ; ']) {
    const env = { ...process.env, DAILY_REPORT_TIME: '', DAILY_REPORT_LANG: '', DAILY_REPORT_TEMPLATE: '', DAILY_REPORT_TEMPLATE_LANG: '' };
    if (value === undefined) delete env.DAILY_REPORT_TO;
    else env.DAILY_REPORT_TO = value;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', "const { config } = await import('./src/config.js'); console.log(JSON.stringify(config.dailyReport.to))"], { env, encoding: 'utf8' });
    // dotenv may print a line of its own first.
    assert.deepEqual(JSON.parse(out.trim().split(/\r?\n/).pop()), [], JSON.stringify(value));
  }
});

test('at 23:30 Kuwait time the day\'s text goes to every number, once, and never into the inbox', async (t) => {
  logged(t);
  // 23:29: not yet.
  await dailyReport.tick({ now: AT - MIN });
  assert.equal(reportCalls().length, 0);

  const result = await dailyReport.tick({ now: AT });
  assert.equal(result.state, 'sent');
  assert.equal(reportCalls().length, 1);
  const asked = reportCalls()[0];
  assert.match(asked.url, /\/api\/reports\/daily\/text\?date=2026-12-23&lang=en$/);
  assert.equal(asked.init.headers['X-Support-Key'], KEY);
  assert.equal(asked.init.headers['X-Tenant'], config.mdawra.tenant);

  const sent = whatsapp();
  assert.deepEqual(sent.map((m) => m.to), [OWNER, PARTNER]);
  for (const m of sent) {
    assert.equal(m.type, 'text');
    // Each amount is joined to its currency by a no-break space, so a narrow bubble never splits them.
    assert.equal(m.text.body, 'Daily report · Test Kitchen · All branches\n2026-12-23\nOrders: 12 · Sales: KWD\u00A048.250 · Average: KWD\u00A04.021');
  }
  // The sales figures are for the owner, not for every staff member who opens the inbox.
  assert.deepEqual(support.queued(), []);
  assert.equal(calls.filter((c) => c.url.includes('/support')).length, 0);

  // Later the same night: nothing more.
  await dailyReport.tick({ now: AT + 15 * MIN });
  await dailyReport.tick({ now: AT + 2 * 60 * MIN });
  assert.equal(reportCalls().length, 1);
  assert.equal(whatsapp().length, 2);
});

test('sent once per day also after a restart: what was done is read back from DATA_DIR', async (t) => {
  logged(t);
  await dailyReport.tick({ now: AT });
  assert.equal(whatsapp().length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'daily-report.json'), 'utf8'))['2026-12-23'].state, 'sent');

  // The service restarts at 23:40: everything in memory is gone and read again from the disk.
  sessions.clearAll();
  notices.load();
  dailyReport.reload();
  await dailyReport.tick({ now: AT + 10 * MIN });
  assert.equal(reportCalls().length, 1, 'the website is not asked again');
  assert.equal(whatsapp().length, 2, 'nobody gets it twice');

  // The next night it goes again, for the new day.
  website = () => ({ json: { date: '2026-12-24', lang: 'en', text: 'Daily report\n2026-12-24' } });
  wrote(OWNER, -24 * 60 * MIN + 60 * MIN);
  wrote(PARTNER, -24 * 60 * MIN + 60 * MIN);
  await dailyReport.tick({ now: AT + 24 * 60 * MIN });
  assert.match(reportCalls()[1].url, /date=2026-12-24/);
  assert.equal(whatsapp().length, 4);
});

test('a restart while the website was being asked counts as a try: never more than 2 requests a day', async (t) => {
  logged(t);
  // The first request "never came back": the service stopped in the middle of it.
  website = () => new Promise(() => {});
  dailyReport.tick({ now: AT });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reportCalls().length, 1);

  dailyReport.reload();
  website = () => ({ status: 503, json: { error: 'Service unavailable' } });
  // Back at 23:32, waiting out the 10 minutes from that first try, which counted.
  const early = await dailyReport.tick({ now: AT + 2 * MIN });
  assert.equal(early.state, 'fetching');
  assert.equal(reportCalls().length, 1);
});

test('a website error is logged and tried once more 10 minutes later; then the report is sent', async (t) => {
  const lines = logged(t);
  website = () => ({ status: 500, json: { error: 'Database is waking up' } });
  const first = await dailyReport.tick({ now: AT });
  assert.equal(first.state, 'retry');
  assert.equal(whatsapp().length, 0, 'no message about it to anyone');
  assert.ok(lines.some((l) => /no report for 2026-12-23 \(500 Database is waking up\): trying once more in 10 minutes/.test(l)));

  // Ticks every minute in between ask nothing.
  for (let m = 1; m < 10; m += 1) await dailyReport.tick({ now: AT + m * MIN });
  assert.equal(reportCalls().length, 1);

  website = () => ({ json: { date: '2026-12-23', lang: 'en', text: REPORT_EN } });
  const second = await dailyReport.tick({ now: AT + 10 * MIN });
  assert.equal(second.state, 'sent');
  assert.equal(reportCalls().length, 2);
  assert.equal(whatsapp().length, 2);
});

test('two errors: the day is given up on, logged, and nobody is spammed', async (t) => {
  const lines = logged(t);
  website = () => ({ status: 401, json: { error: 'Unknown sender' } });
  await dailyReport.tick({ now: AT });
  await dailyReport.tick({ now: AT + 10 * MIN });
  for (let m = 11; m < 3 * 60; m += 7) await dailyReport.tick({ now: AT + m * MIN });
  assert.equal(reportCalls().length, 2, 'asked exactly twice');
  assert.equal(whatsapp().length, 0);
  assert.equal(dailyReport.get('2026-12-23').state, 'failed');
  assert.ok(lines.some((l) => /401 Unknown sender\): no report is sent for that day/.test(l)));

  // An answer without a text counts as an error too, never sent as an empty report.
  website = () => ({ json: { date: '2026-12-24', lang: 'en', text: '' } });
  await dailyReport.tick({ now: AT + 24 * 60 * MIN });
  assert.equal(dailyReport.get('2026-12-24').state, 'retry');
  assert.equal(whatsapp().length, 0);
});

test('DAILY_REPORT_LANG=ar asks the website for the Arabic text; sent with د.ك and right-to-left marks', async (t) => {
  logged(t);
  config.dailyReport.lang = 'ar';
  config.dailyReport.to = [OWNER];
  website = (url) => ({ json: { date: '2026-12-23', lang: new URL(url).searchParams.get('lang'), text: REPORT_AR } });
  await dailyReport.tick({ now: AT });
  assert.match(reportCalls()[0].url, /lang=ar$/);
  // The website writes "KWD 48.250": in an Arabic line that becomes "48.250 د.ك", and each line with a number
  // starts with a right-to-left mark (src/rtl.js). The date line has nothing that could come apart.
  assert.equal(whatsapp()[0].text.body, 'التقرير اليومي · مطبخ تجريبي · كل الفروع\n\u200F2026-12-23\n\u200Fالطلبات: 12 · المبيعات: 48.250\u00A0د.ك');
});

test('24-hour window closed: the approved template goes instead, with the date and the report on one line', async (t) => {
  logged(t);
  Object.assign(config.dailyReport, { to: [OWNER], template: 'daily_report', templateLang: 'en_US' });
  // The owner last wrote 2 days ago.
  wrote(OWNER, 48 * 60 * MIN);
  await dailyReport.tick({ now: AT });
  const [message] = whatsapp();
  assert.equal(message.type, 'template');
  assert.equal(message.template.name, 'daily_report');
  assert.deepEqual(message.template.language, { code: 'en_US' });
  const values = message.template.components[0].parameters.map((p) => p.text);
  assert.equal(values[0], '2026-12-23');
  assert.equal(values[1], 'Daily report · Test Kitchen · All branches | 2026-12-23 | Orders: 12 · Sales: KWD\u00A048.250 · Average: KWD\u00A04.021');
  assert.doesNotMatch(values[1], /[\n\t]| {4}/);
  assert.equal(support.queued().length, 0);
});

test('a number the bot never heard from: the template too, in the report language when no template language is set', async (t) => {
  logged(t);
  Object.assign(config.dailyReport, { to: ['96550007003'], template: 'daily_report_ar', lang: 'ar' });
  website = () => ({ json: { date: '2026-12-23', lang: 'ar', text: REPORT_AR } });
  await dailyReport.tick({ now: AT });
  const [message] = whatsapp();
  assert.equal(message.type, 'template');
  assert.deepEqual(message.template.language, { code: 'ar' });
});

test('window closed and no template set: tried as a plain message, and the log says a template is needed', async (t) => {
  const lines = logged(t);
  config.dailyReport.to = [OWNER];
  wrote(OWNER, 30 * 60 * MIN);
  await dailyReport.tick({ now: AT });
  assert.equal(whatsapp()[0].type, 'text');
  assert.ok(lines.some((l) => /…7001 has not written to the bot in the last 24 hours and DAILY_REPORT_TEMPLATE is not set/.test(l)));
});

test('a plain message Meta later refuses for the closed window (131047) is sent again as the template, once', async (t) => {
  logged(t);
  Object.assign(config.dailyReport, { to: [OWNER], template: 'daily_report', templateLang: 'en' });
  // The bot thinks the window is open (the owner wrote 23 hours ago)…
  wrote(OWNER, 23 * 60 * MIN);
  await dailyReport.tick({ now: AT });
  assert.equal(whatsapp()[0].type, 'text');
  const notice = notices.get(`daily-report:2026-12-23:${OWNER}`);

  // …but Meta's delivery report says it was not delivered: re-engagement needed.
  notices.onStatus({ id: notice.waId, status: 'failed', errors: [{ code: 131047, title: 'Re-engagement message' }] });
  await notices.deliverDue();
  const sent = whatsapp();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, 'template');
  assert.equal(sent[1].template.components[0].parameters[0].text, '2026-12-23');

  // Another failure report, or another pass, sends nothing more.
  notices.onStatus({ id: notice.waId, status: 'failed', errors: [{ code: 131047 }] });
  await notices.deliverDue();
  await dailyReport.tick({ now: AT + 30 * MIN });
  assert.equal(whatsapp().length, 2);
});

test('a refusal for another reason does not switch to the template', async (t) => {
  logged(t);
  Object.assign(config.dailyReport, { to: [OWNER], template: 'daily_report' });
  await dailyReport.tick({ now: AT });
  const notice = notices.get(`daily-report:2026-12-23:${OWNER}`);
  notices.onStatus({ id: notice.waId, status: 'failed', errors: [{ code: 131026, title: 'Message undeliverable' }] });
  await notices.deliverDue();
  assert.equal(whatsapp().length, 1);
  assert.equal(notices.get(`daily-report:2026-12-23:${OWNER}:template`), null);
});

test('down at report time: sent when the service is back within 3 hours, skipped after that', async (t) => {
  logged(t);
  await dailyReport.tick({ now: AT + 2 * 60 * MIN + 50 * MIN });
  assert.equal(dailyReport.get('2026-12-23').state, 'sent');

  dailyReport.clearAll();
  calls.length = 0;
  const late = await dailyReport.tick({ now: AT + 3 * 60 * MIN + MIN });
  assert.equal(late.state, 'missed');
  assert.equal(calls.length, 0);
});

test('a time after midnight reports the day that just ended; an unreadable time falls back to 23:30', (t) => {
  const lines = logged(t);
  // 00:30 on 2026-12-24 in Kuwait.
  const after = Date.UTC(2026, 11, 23, 21, 30);
  assert.deepEqual(dailyReport.dueAt(after, dailyReport.timeOfDay('00:30')), { at: after, day: '2026-12-23' });
  // 22:00 on the 23rd, before the 23:30 of that day: the one due last was the 22nd's.
  assert.equal(dailyReport.dueAt(Date.UTC(2026, 11, 23, 19, 0), dailyReport.timeOfDay('23:30')).day, '2026-12-22');
  assert.deepEqual(dailyReport.timeOfDay('half past eleven'), { h: 23, m: 30 });
  assert.deepEqual(dailyReport.timeOfDay('7:05'), { h: 7, m: 5 });
  assert.ok(lines.some((l) => /DAILY_REPORT_TIME "half past eleven" cannot be read/.test(l)));
});

test('the numbers are read from DAILY_REPORT_TO as digits, with or without + or 00', async () => {
  const { execFileSync } = await import('child_process');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', "const { config } = await import('./src/config.js'); console.log(JSON.stringify(config.dailyReport))"], {
    env: { ...process.env, DAILY_REPORT_TO: '+965 5000 7001, 0096550007002;96550007003', DAILY_REPORT_TIME: '', DAILY_REPORT_LANG: 'ar', DAILY_REPORT_TEMPLATE: '', DAILY_REPORT_TEMPLATE_LANG: '' },
    encoding: 'utf8',
  });
  // dotenv may print a line of its own first.
  const read = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.deepEqual(read.to, ['96550007001', '96550007002', '96550007003']);
  assert.equal(read.time, '23:30');
  assert.equal(read.lang, 'ar');
});
