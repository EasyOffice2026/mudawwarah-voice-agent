import { config } from './config.js';
import * as mdawra from './mdawra.js';
import { readJson, writeJson } from './storage.js';

/**
 * The team's WhatsApp number (alerts: new orders, payments, ratings, complaints, "talk to our team") and the hours
 * the team answers chats.
 *
 * The owner sets both on the website (Admin -> Settings -> WhatsApp team alerts); the bot reads them every few
 * minutes (GET /settings/team, by the key it shares with the support inbox, SUPPORT_INBOX_KEY) and keeps the last
 * answer in DATA_DIR, so a restart does not leave the team without alerts while the website wakes up.
 *
 * Render still wins: KITCHEN_WHATSAPP_NUMBER or TEAM_HOURS, when set, is used instead of the website's value, so a
 * deploy changes nothing for a restaurant set up there. Without SUPPORT_INBOX_KEY the website is not asked.
 */

const FILE = 'team-settings.json';
export const REFRESH_MS = 5 * 60 * 1000;

const digits = (value) => String(value ?? '').replace(/\D/g, '');
const EMPTY = { number: '', hours: '', at: null };

let site = null;
let lastProblem = null;

const fromWebsite = () => {
  if (!site) site = { ...EMPTY, ...readJson(FILE, {}) };
  return site;
};

/** The number team alerts go to: Render's, else the website's; empty for none. */
export const teamNumber = () => digits(config.kitchen.whatsappNumber) || fromWebsite().number;

/** The team's hours as written (teamHours.js reads them): Render's, else the website's; empty when not known. */
export const teamHoursText = () => String(config.support.teamHours || '').trim() || fromWebsite().hours;

/** Where each value comes from ('render', 'website' or null), for /health and the logs. */
export const sources = () => ({
  number: digits(config.kitchen.whatsappNumber) ? 'render' : fromWebsite().number ? 'website' : null,
  hours: String(config.support.teamHours || '').trim() ? 'render' : fromWebsite().hours ? 'website' : null,
});

const problem = (text) => {
  // Said once until it changes or goes away, not every five minutes.
  if (text !== lastProblem) console.error(`[team-settings] ${text}`);
  lastProblem = text;
};

/**
 * Asks the website once. On an answer the values are kept (and written to DATA_DIR); a website that has no team
 * settings (404, before its update) means none are set there. When the website cannot be reached or refuses the
 * key, the last values are kept.
 */
export const refresh = async () => {
  if (!config.support.key) return fromWebsite();
  try {
    const body = await mdawra.getTeamSettings();
    const next = { number: digits(body?.teamWhatsappNumber), hours: String(body?.teamHours ?? '').trim(), at: new Date().toISOString() };
    const changed = next.number !== fromWebsite().number || next.hours !== fromWebsite().hours;
    site = next;
    if (changed) {
      writeJson(FILE, site);
      console.log(`[team-settings] from the website: team number ${site.number ? 'set' : 'not set'}, team hours ${site.hours ? 'set' : 'not set'}`);
    }
    lastProblem = null;
  } catch (error) {
    if (error.status === 404) {
      if (fromWebsite().number || fromWebsite().hours) writeJson(FILE, { ...EMPTY });
      site = { ...EMPTY };
      problem('the website has no team settings yet (GET /settings/team: 404)');
    } else if (error.status === 401 || error.status === 403) {
      problem(`the website refused SUPPORT_INBOX_KEY for the team settings (${error.status}); the last values are kept`);
    } else {
      problem(`could not read the team settings from the website, the last values are kept: ${error.message}`);
    }
  }
  return fromWebsite();
};

let timer = null;
/** Reads again every REFRESH_MS (the first read is the caller's: index.js waits for it to log the result). */
export const start = () => {
  if (timer) return;
  const check = () => refresh().catch((error) => console.error('[team-settings] refresh failed', error.message));
  timer = setInterval(check, REFRESH_MS);
  timer.unref?.();
};
export const stop = () => {
  clearInterval(timer);
  timer = null;
};

/** Forgets what is held in memory: the next read uses DATA_DIR again (a restart, in tests). */
export const reload = () => {
  site = null;
  lastProblem = null;
};
