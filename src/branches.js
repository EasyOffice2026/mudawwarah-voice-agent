/**
 * Pickup branches from the Mdawra API, with open/closed worked out in Kuwait
 * time (UTC+3, no daylight saving) from each branch's weekly hours:
 * [{ day: 0-6 (Sunday = 0), open: "09:00", close: "23:00", closed: false }].
 */
import * as mdawra from './mdawra.js';
import { wordsOf, editDistance, sameWord } from './words.js';
import { config } from './config.js';
import { parseTeamHours } from './teamHours.js';

const KUWAIT_OFFSET_MINUTES = 180;

// Whether the last read of each list got an answer from the website. An empty list is an answer ("no branches",
// "no delivery areas set up"), and so is a 404 from a website that has no such list. No answer is neither: the
// menus still work from it, but no order is accepted on a guess (flow.js, orderBlocker).
const answered = { branches: true, zones: true };
/** Which of the two lists an order depends on could not be read just now. */
export const fulfilmentDataDown = () => ({ branches: !answered.branches, zones: !answered.zones });

/** Branches are optional: a website without them lets pickup work without choosing one. */
export const getBranches = async () => {
  try {
    const branches = await mdawra.getPickupLocations();
    answered.branches = true;
    return (Array.isArray(branches) ? branches : []).filter((b) => b.isActive !== false);
  } catch (error) {
    answered.branches = error.status === 404;
    console.error('[branches] could not load pickup branches', error.message);
    return [];
  }
};

const kuwaitClock = (now) => {
  const local = new Date(now.getTime() + KUWAIT_OFFSET_MINUTES * 60 * 1000);
  return { day: local.getUTCDay(), minutes: local.getUTCHours() * 60 + local.getUTCMinutes() };
};

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  return Number.isFinite(h) ? h * 60 + (Number.isFinite(m) ? m : 0) : null;
};

let storeRead = { text: null, hours: null };
/** STORE_HOURS, read once per value: the hours of a branch the website gives none for. Unreadable: logged, unused. */
const storeHours = () => {
  const text = config.storeHours;
  if (storeRead.text !== text) {
    const parsed = parseTeamHours(text);
    if (parsed?.error) console.error(`[branches] STORE_HOURS is ignored: ${parsed.error}`);
    storeRead = { text, hours: parsed?.error ? null : parsed };
  }
  return storeRead.hours;
};
/** A branch's weekly hours from the website; without any, STORE_HOURS; without that, none (open at all times). */
const hoursOf = (branch) => (Array.isArray(branch?.hours) && branch.hours.length ? branch.hours : storeHours() || []);
const hasHours = (branch) => hoursOf(branch).length > 0;
const dayEntry = (branch, day) => (hasHours(branch) ? hoursOf(branch).find((h) => Number(h.day) === day) : null);

// Breaks close a branch for part of a day, e.g. Friday prayer { from: "11:30", to: "13:00" }.
const inBreak = (entry, minutes) =>
  (entry?.breaks || []).some((b) => {
    const from = toMinutes(b?.from);
    const to = toMinutes(b?.to);
    if (from === null || to === null || from === to) return false;
    return from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
  });

/** Open now? Handles windows past midnight (18:00–02:00), equal open/close meaning 24 hours, and breaks. */
export const isBranchOpen = (branch, now = new Date()) => {
  if (!hasHours(branch)) return true;
  const { day, minutes } = kuwaitClock(now);
  const today = dayEntry(branch, day);
  if (today && !today.closed && !inBreak(today, minutes)) {
    const open = toMinutes(today.open);
    const close = toMinutes(today.close);
    if (open === null || close === null || open === close) return true;
    if (close > open ? minutes >= open && minutes < close : minutes >= open) return true;
  }
  const yesterday = dayEntry(branch, (day + 6) % 7);
  if (yesterday && !yesterday.closed && !inBreak(yesterday, minutes)) {
    const open = toMinutes(yesterday.open);
    const close = toMinutes(yesterday.close);
    if (open !== null && close !== null && close < open && minutes < close) return true;
  }
  return false;
};

/** Today's hours as "09:00–23:00", "24 hours", "closed today", or null when the branch has none. */
export const todaysHours = (branch, now = new Date()) => {
  const today = dayEntry(branch, kuwaitClock(now).day);
  if (!today) return null;
  if (today.closed) return 'closed';
  return today.open === today.close ? '24h' : `${today.open}–${today.close}`;
};

/** The moment it next opens within the coming week, or null. */
export const nextOpeningAt = (branch, now = new Date()) => {
  if (!hasHours(branch)) return null;
  // Checked in 15-minute steps over the coming week, so breaks (Friday prayer) and late windows are respected.
  const step = 15 * 60 * 1000;
  for (let t = Math.ceil(now.getTime() / step) * step; t < now.getTime() + 7 * 24 * 3600 * 1000; t += step) {
    if (isBranchOpen(branch, new Date(t))) return new Date(t);
  }
  return null;
};

/** A moment as Kuwait's clock shows it: { day: 0-6 (Sunday = 0), time: "09:00", date: "2026-12-21" }. */
export const kuwaitTime = (moment) => {
  const local = new Date(moment.getTime() + KUWAIT_OFFSET_MINUTES * 60 * 1000);
  const { day, minutes } = kuwaitClock(moment);
  return { day, time: `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`, date: local.toISOString().slice(0, 10) };
};

/** The next opening time ("09:00") within the coming week, or null. */
export const nextOpening = (branch, now = new Date()) => {
  const at = nextOpeningAt(branch, now);
  return at ? kuwaitTime(at).time : null;
};

/** Delivery zones from the website; none (or no website support yet) means delivery works as before. */
export const getZones = async () => {
  try {
    const zones = await mdawra.getZones();
    answered.zones = true;
    return Array.isArray(zones) ? zones.filter((z) => z.isActive !== false) : [];
  } catch (error) {
    answered.zones = error.status === 404;
    if (error.status !== 404) console.error('[zones] could not load delivery zones', error.message);
    return [];
  }
};

// Same loose matching as the website: case, "Al-" prefixes and Arabic letter forms do not matter.
const normaliseArea = (text) =>
  String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/^(ال|al[\s-]+|el[\s-]+)/, '')
    .replace(/[^a-z0-9؀-ۿ]+/g, '');

// An area name as its words, without "Al" / "ال" ("Sabah Al-Ahmad" and "صباح الأحمد" are two words each).
const areaWords = (text) =>
  wordsOf(text)
    .filter((word) => !/^(al|el)$/.test(word))
    .map((word) => word.replace(/^(?:وال|بال|لل|ال)(?=.{3})/, ''));

/**
 * The delivery areas named in a sentence ("do you deliver to salmia?", "أنا في الفحيحيل"), longest name first.
 * Whole words only, so "do have" is not Doha; a slip of one letter is allowed in words of six letters or more
 * ("Salmia", "Fahahel", "Ahmed" inside "Sabah Al Ahmed" counts through the exact "Sabah" beside it).
 */
export const zonesNamedIn = (text, zones) => {
  const said = areaWords(text);
  if (!said.length) return [];
  const found = [];
  for (const zone of zones || []) {
    for (const name of [zone.nameEn, zone.nameAr].filter(Boolean)) {
      const wanted = areaWords(name);
      if (!wanted.length || wanted.join('').length < 3) continue;
      // A one-word name may be misspelled only when it is long; in a longer name one word must be exact.
      for (let start = 0; start + wanted.length <= said.length; start += 1) {
        const pairs = wanted.map((word, index) => [word, said[start + index]]);
        const exact = pairs.filter(([a, b]) => a === b).length;
        const close = pairs.every(([a, b]) => sameWord(a, b, wanted.length > 1 ? 5 : 6));
        if (close && (exact > 0 || wanted.length === 1)) found.push({ zone, start, length: wanted.length, slips: wanted.length - exact });
      }
    }
  }
  // The longest name wins a place in the sentence ("Sabah Al-Salem" over "Salem"), an exact one over a near one.
  found.sort((a, b) => b.length - a.length || a.slips - b.slips);
  const taken = new Set();
  const zonesFound = [];
  for (const hit of found) {
    const places = Array.from({ length: hit.length }, (_, index) => hit.start + index);
    if (places.some((place) => taken.has(place))) continue;
    places.forEach((place) => taken.add(place));
    if (!zonesFound.includes(hit.zone)) zonesFound.push(hit.zone);
  }
  return zonesFound;
};

/**
 * The zone an area name belongs to, or null. An exact name wins; otherwise the
 * longest zone name inside the text, so "Sabah Al Ahmad block A" or
 * "مدينة صباح الأحمد" still match (very short names only match exactly). Last, a spelling
 * that is one letter off a single area ("Sabah Al Ahmed", "Salmia", "Hawalli"): Kuwait's areas have several
 * English spellings, and a customer was told "we do not deliver there" over one letter.
 */
export const matchZone = (area, zones) => {
  const wanted = normaliseArea(area);
  if (!wanted) return null;
  const names = (z) => [z.nameEn, z.nameAr].filter(Boolean).map(normaliseArea);
  const exact = zones.find((z) => names(z).includes(wanted));
  if (exact) return exact;
  let best = null;
  let bestLength = 0;
  for (const zone of zones) {
    for (const name of names(zone)) {
      if (name.length >= 4 && name.length > bestLength && wanted.includes(name)) {
        best = zone;
        bestLength = name.length;
      }
    }
  }
  if (best) return best;
  // One letter off (two in a long name), and only when a single area is that close: "Nasem" could be Naseem or
  // Naeem, so it matches neither and the customer is asked again.
  let nearest = [];
  let nearestDistance = Infinity;
  for (const zone of zones) {
    const distance = Math.min(...names(zone).map((name) => (Math.min(name.length, wanted.length) >= 5 ? editDistance(name, wanted, 2) : 3)));
    const allowed = wanted.length >= 8 ? 2 : 1;
    if (distance > allowed) continue;
    if (distance < nearestDistance) {
      nearest = [zone];
      nearestDistance = distance;
    } else if (distance === nearestDistance) nearest.push(zone);
  }
  if (nearest.length === 1) return nearest[0];
  if (nearest.length > 1) return null;
  // "Sabah Al Ahmed block 2": a near spelling with more words around it.
  const named = zonesNamedIn(area, zones);
  return named.length === 1 ? named[0] : null;
};

/**
 * Whether the customer's own words name this area exactly: its English or Arabic name as whole words ("I am in
 * Sabah Al Salem"), or run together inside a longer word ("Salmiyah" holds "Salmiya"). A near spelling ("Salem" for
 * Salam) does not count: the customer is asked to confirm such an area before its fee is said or an order is made.
 */
export const namesZoneExactly = (text, zone) => {
  const said = ` ${areaWords(text).join(' ')} `;
  const compact = normaliseArea(text.replace(/\s+/g, ''));
  return [zone?.nameEn, zone?.nameAr].filter(Boolean).some((name) => {
    const words = areaWords(name).join(' ');
    if (words && said.includes(` ${words} `)) return true;
    const whole = normaliseArea(name);
    return whole.length >= 5 && compact.includes(whole);
  });
};

export const zoneName = (zone, lang) => (lang === 'ar' && zone.nameAr ? zone.nameAr : zone.nameEn);

/** Arabic name when it is real text; some branches were saved as "???????" and fall back to English. */
export const branchName = (branch, lang) => {
  const ar = String(branch.nameAr || '');
  return lang === 'ar' && ar && !/^[?\s]+$/.test(ar) ? ar : branch.nameEn;
};
