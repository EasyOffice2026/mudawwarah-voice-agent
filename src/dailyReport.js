import { config } from './config.js';
import * as mdawra from './mdawra.js';
import * as notices from './notices.js';
import * as sessions from './sessions.js';
import { readJson, writeJson } from './storage.js';

/**
 * The owner's daily report on WhatsApp. Every night at DAILY_REPORT_TIME (Kuwait time) the bot asks the website
 * for that day's report as a short text (GET /reports/daily/text) and sends it to the numbers in DAILY_REPORT_TO.
 * Off while DAILY_REPORT_TO is empty.
 *
 * Once a day, also across a restart: what was done for each day is kept in DATA_DIR (daily-report.json), and each
 * message is a notice with an id of its own per day and number (notices.js), so queueing it again sends nothing.
 * The website is asked at most twice a day: when it answers with an error, once more 10 minutes later, then the
 * day is given up on (logged). A report not sent within 3 hours of its time (the service was down) is skipped.
 *
 * WhatsApp delivers a plain message only to a number that wrote to the bot in the last 24 hours. A number the bot
 * has not heard from in that time gets DAILY_REPORT_TEMPLATE (an approved Meta template) when one is set, and a
 * plain message refused for that reason is sent again as the template.
 */

const NAME = 'daily-report.json';
const KUWAIT_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const RETRY_MS = 10 * 60 * 1000;
export const LATE_MS = 3 * 60 * 60 * 1000;
// The 24 hours less a margin: a plain message that would arrive just after the window closes is refused.
const WINDOW_MS = 23.5 * 60 * 60 * 1000;
const MAX_TRIES = 2;
const KEEP_DAYS = 14;
const TICK_MS = 60 * 1000;
const DEFAULT_TIME = { h: 23, m: 30 };
// A template value must be one line, and Meta refuses a template message much over 1024 characters.
const TEMPLATE_TEXT_MAX = 900;

const tail = (number) => `…${String(number || '').slice(-4)}`;

let days = null;
const record = () => (days ??= readJson(NAME, {}) || {});
const persist = () => {
  const keys = Object.keys(days).sort();
  for (const old of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete days[old];
  writeJson(NAME, days);
};

let unreadable = null;
/** DAILY_REPORT_TIME as { h, m }; a value that cannot be read is logged (once) and 23:30 is used. */
export const timeOfDay = (value = config.dailyReport.time) => {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim());
  if (match) return { h: Number(match[1]), m: Number(match[2]) };
  if (unreadable !== value) console.error(`[daily-report] DAILY_REPORT_TIME "${value}" cannot be read (HH:MM, Kuwait time): using 23:30`);
  unreadable = value;
  return DEFAULT_TIME;
};

const kuwaitDate = (ms) => new Date(ms + KUWAIT_MS).toISOString().slice(0, 10);

/**
 * The last moment the report was due, at or before `now`, and the day it is about: that same Kuwait day, or for
 * a time before 06:00 the day that just ended ("00:30" sends the report of the day before).
 */
export const dueAt = (now = Date.now(), time = timeOfDay()) => {
  const local = new Date(now + KUWAIT_MS);
  let at = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), time.h, time.m) - KUWAIT_MS;
  if (at > now) at -= DAY_MS;
  return { at, day: kuwaitDate(time.h < 6 ? at - DAY_MS : at) };
};

/** The report as one line, for a template value: Meta refuses new lines, tabs and runs of spaces in one. */
export const oneLine = (text, max = TEMPLATE_TEXT_MAX) => {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' | ');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** True when the number wrote to the bot recently enough for a plain message to reach it. */
const windowOpen = (phone, now) => {
  const last = sessions.peek(phone)?.lastInboundAt;
  return Boolean(last) && now - last < WINDOW_MS;
};

const templateMessage = (day, text) => {
  const { template, templateLang, lang } = config.dailyReport;
  if (!template) return null;
  return { type: 'template', text, template: { name: template, language: templateLang || lang, params: [day, oneLine(text)] } };
};

const send = async (day, text, now) => {
  const sent = [];
  for (const phone of config.dailyReport.to) {
    const plain = { type: 'text', text, inbox: false };
    const template = templateMessage(day, text);
    const open = windowOpen(phone, now);
    if (!open && !template) {
      console.warn(`[daily-report] ${tail(phone)} has not written to the bot in the last 24 hours and DAILY_REPORT_TEMPLATE is not set: WhatsApp will probably not deliver the report`);
    }
    const message = open || !template ? plain : template;
    const notice = await notices.send(
      { id: `daily-report:${day}:${phone}`, to: phone, audience: 'owner', kind: 'daily-report', message, windowFallback: message === plain ? template : null },
      { now },
    );
    sent.push({ to: tail(phone), as: message.type, state: notice.state });
  }
  return sent;
};

const step = async (now) => {
  const { to, lang } = config.dailyReport;
  if (!to.length) return { state: 'off' };
  if (!config.support.key) return { state: 'no-key' };
  const { at, day } = dueAt(now);
  const days = record();
  const done = days[day];
  if (done?.state === 'sent' || done?.state === 'failed') return { day, ...done };
  if (now - at > LATE_MS) {
    // Too late now: a report at breakfast time is not what was asked for. Only a day that was started is noted.
    if (done) {
      days[day] = { ...done, state: 'failed', error: done.error || 'not sent in time' };
      persist();
      console.error(`[daily-report] the report for ${day} was not sent within 3 hours of its time: skipped`);
    }
    return { day, state: done ? 'failed' : 'missed' };
  }
  if (done && now < done.nextTryAt) return { day, ...done };

  const tries = (done?.tries || 0) + 1;
  if (tries > MAX_TRIES) {
    // The second try started but never finished (a restart in the middle): that was the last one.
    days[day] = { ...done, state: 'failed' };
    persist();
    return { day, ...days[day] };
  }
  // Counted before the request: a restart in the middle of it can never lead to a third.
  days[day] = { state: 'fetching', tries, nextTryAt: now + RETRY_MS, error: done?.error || null };
  persist();
  let report;
  try {
    report = await mdawra.dailyReportText(day, lang);
  } catch (error) {
    const why = `${error.status ? `${error.status} ` : ''}${error.message}`.slice(0, 300);
    const again = tries < MAX_TRIES;
    days[day] = { state: again ? 'retry' : 'failed', tries, nextTryAt: now + RETRY_MS, error: why };
    persist();
    console.error(`[daily-report] the website gave no report for ${day} (${why}): ${again ? 'trying once more in 10 minutes' : 'no report is sent for that day'}`);
    return { day, ...days[day] };
  }
  const sent = await send(day, report.text, now);
  days[day] = { state: 'sent', tries, sentAt: now, error: null, to: sent };
  persist();
  console.log(`[daily-report] the report for ${day} went to ${sent.map((s) => `${s.to} (${s.as}, ${s.state})`).join(', ')}`);
  return { day, ...days[day] };
};

let running = null;
/** One check: sends the report when it is due. Exported for tests; a call while one runs joins it. */
export const tick = ({ now = Date.now() } = {}) => {
  if (running) return running;
  running = step(now).finally(() => {
    running = null;
  });
  return running;
};

/** What was done for a day (for tests and the logs), or null. */
export const get = (day) => record()[day] || null;

let timer = null;
/** Checks once a minute, and at once (a report the service was down for, within its 3 hours). */
export const start = () => {
  if (timer || !config.dailyReport.to.length) return;
  const check = () => tick().catch((error) => console.error('[daily-report] check failed', error.message));
  timer = setInterval(check, TICK_MS);
  timer.unref?.();
  check();
};
export const stop = () => {
  clearInterval(timer);
  timer = null;
};

/** Forgets what is held in memory: the next check reads DATA_DIR again (a restart, in tests). */
export const reload = () => {
  days = null;
  running = null;
};
export const clearAll = () => {
  days = {};
};
