import { isBranchOpen, nextOpeningAt, kuwaitTime } from './branches.js';
import { teamHoursText } from './teamSettings.js';

/**
 * When the restaurant's team answers chats, in Kuwait time: TEAM_HOURS, or else what the owner saved on the website
 * (Admin -> Settings -> WhatsApp team alerts, read by teamSettings.js). It is the team's own hours, not the
 * branches': the website says every branch is open 24 hours, which is the kitchen, not the people who answer.
 *
 * Written as day ranges with one window each, separated by "," ";" "|" or a new line:
 *   "Sat-Thu 10:00-23:00, Fri 14:00-23:00"   a day not named is a day off
 *   "10:00-22:00"                            the same window every day
 *   "Sun-Thu 09:00-17:00, Fri closed"        "closed" is allowed too, for clarity
 * A window may run past midnight ("18:00-02:00"); "00:00-00:00" or "24h" is the whole day.
 * Empty: no hours are known, and the customer is never told the team is away.
 */

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const dayOf = (word) => {
  const index = DAYS.indexOf(String(word).trim().toLowerCase().slice(0, 3));
  return index === -1 || !/^[a-z]+$/i.test(String(word).trim()) ? null : index;
};

/** Sat-Thu → [6, 0, 1, 2, 3, 4]: a range runs forward through the week and wraps past Saturday. */
const daysOf = (text) => {
  const [from, to, extra] = text.split('-');
  if (extra !== undefined) return null;
  const first = dayOf(from);
  const last = to === undefined ? first : dayOf(to);
  if (first === null || last === null) return null;
  const days = [first];
  for (let day = first; day !== last; ) {
    day = (day + 1) % 7;
    days.push(day);
  }
  return days;
};

const pad = (time) => time.padStart(5, '0');

/**
 * The hours as the branches' weekly hours are written ([{ day, open, close, closed }], branches.js), or
 * { error } when the text cannot be read. Null for an empty text.
 */
export const parseTeamHours = (text) => {
  const source = String(text || '').trim();
  if (!source) return null;
  const week = new Map();
  for (const part of source.split(/[,;|\n]+/).map((p) => p.trim()).filter(Boolean)) {
    const words = part.split(/\s+/);
    const window = words.pop();
    if (words.length > 1) return { error: `"${part}": write the days without spaces, e.g. "Sat-Thu 10:00-23:00"` };
    const days = words.length ? daysOf(words[0]) : [0, 1, 2, 3, 4, 5, 6];
    if (!days) return { error: `"${part}": unknown day; use Sun, Mon, Tue, Wed, Thu, Fri, Sat` };
    let entry;
    if (/^closed$/i.test(window)) entry = { closed: true };
    else if (/^24h$/i.test(window)) entry = { open: '00:00', close: '00:00' };
    else {
      const [open, close, extra] = window.split('-');
      if (extra !== undefined || !TIME.test(open || '') || !TIME.test(close || '')) return { error: `"${part}": write the hours as 10:00-23:00` };
      entry = { open: pad(open), close: pad(close) };
    }
    for (const day of days) week.set(day, { day, ...entry });
  }
  // A day that was never named is a day off.
  return DAYS.map((_, day) => week.get(day) || { day, closed: true });
};

let read = { text: null, hours: null };
/** The team's hours, read once per value: a text that cannot be read is logged and treated as no hours known. */
const teamHours = () => {
  const text = teamHoursText();
  if (read.text !== text) {
    const parsed = parseTeamHours(text);
    if (parsed?.error) console.error(`[team-hours] the team hours are ignored: ${parsed.error}`);
    read = { text, hours: parsed?.error ? null : parsed };
  }
  return read.hours;
};

/** Whether the team is at work now, and if not, when it is next: { open, next: Date | null }. */
export const teamAvailability = (now = new Date()) => {
  const hours = teamHours();
  if (!hours) return { open: true, next: null };
  const team = { hours };
  return isBranchOpen(team, now) ? { open: true, next: null } : { open: false, next: nextOpeningAt(team, now) };
};

const DAY_NAMES = {
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  ar: ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'],
};

/** "today at 10:00", "tomorrow at 10:00", "on Friday at 14:00" (Arabic alike), in Kuwait time. */
export const whenText = (moment, lang, now = new Date()) => {
  if (!moment) return null;
  const at = kuwaitTime(moment);
  const today = kuwaitTime(now);
  const tomorrow = kuwaitTime(new Date(now.getTime() + 24 * 3600 * 1000));
  const ar = lang === 'ar';
  if (at.date === today.date) return ar ? `اليوم الساعة ${at.time}` : `today at ${at.time}`;
  if (at.date === tomorrow.date) return ar ? `بكرة الساعة ${at.time}` : `tomorrow at ${at.time}`;
  return ar ? `يوم ${DAY_NAMES.ar[at.day]} الساعة ${at.time}` : `on ${DAY_NAMES.en[at.day]} at ${at.time}`;
};

/** When the team is next back, as words for the customer; null while it is at work or its hours are not known. */
export const teamBackText = (lang, now = new Date()) => {
  const { open, next } = teamAvailability(now);
  return open ? null : whenText(next, lang, now);
};
