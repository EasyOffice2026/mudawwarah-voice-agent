/**
 * Where the pickup branches are. The website keeps each branch's address as text only, with no position, so the
 * locations live here.
 *
 * A branch is known by three things, tried in this order: its id on the website (it never changes), its short
 * order code there ("SAB"), and its English name in lower case. A location set under the id or the code stays with
 * the branch when the restaurant renames it; one set under the name keeps working as before.
 *
 * A branch with a pin is sent as a WhatsApp location message (opens in Google / Apple Maps under the branch's own
 * name); one without gets its address and a Google Maps link, so a customer asking "where is the branch?" always
 * gets something to tap: the restaurant's own link to the place when we have it, a Google Maps search otherwise.
 *
 * The restaurant can correct a branch without a code change through BRANCH_LOCATIONS (see parseBranchLocations).
 * A pin is the better choice where the Google page behind a link belongs to someone else: the Sabah Al Ahmed link
 * opens the co-op's page, which Google labels "Permanently closed", while a pin shows only our name and address.
 */
import { config } from './config.js';

// The branches' ids on the website (read 2026-12-13), so a renamed branch keeps its location.
const SABAH_AL_AHMED = '4bba25b7-41db-45fb-96cb-11c54e2ca78d';
const AL_AQEELAH = '44ffd14f-0264-44c4-b2e6-4cd89502df17';
const AL_ARDIYA = '70252b24-0d5f-41a5-a0f9-f79b0b6adf33';
const AL_JAHRA = 'fefbc153-d518-4bd2-85fe-22a8965c9d7f';

// From the restaurant's link (maps.app.goo.gl/jAuHnMwqUrwntckB9, !3d/!4d). That Google page is the co-op B2 and is
// labelled "Permanently closed", so this branch gets a pin instead of the link.
const SABAH_PIN = { lat: 28.7951374, lng: 48.0570789 };
export const BRANCH_PINS = {
  [SABAH_AL_AHMED]: SABAH_PIN,
  'sabah al ahmed': SABAH_PIN,
};

/** The restaurant's own Google Maps links (received 2026-12-12 and 13), keyed like the pins. */
export const BRANCH_MAP_LINKS = {
  [AL_AQEELAH]: 'https://maps.app.goo.gl/d1YHzTKYp77SmJ3q8',
  [AL_ARDIYA]: 'https://maps.app.goo.gl/aEdBtXKmx4DEbPmm9',
  [AL_JAHRA]: 'https://maps.app.goo.gl/eadptw3iVv1mGLN46',
  [SABAH_AL_AHMED]: 'https://maps.app.goo.gl/jAuHnMwqUrwntckB9',
  'al aqeelah': 'https://maps.app.goo.gl/d1YHzTKYp77SmJ3q8',
  'al ardiya': 'https://maps.app.goo.gl/aEdBtXKmx4DEbPmm9',
  'al jahra': 'https://maps.app.goo.gl/eadptw3iVv1mGLN46',
  'sabah al ahmed': 'https://maps.app.goo.gl/jAuHnMwqUrwntckB9',
};

const validPin = (lat, lng) => (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null);

// A coordinate as people write it: "29", "29.3375", "-0.5", "+48". Whether it is on the globe is checked after.
const DEGREES = '([-+]?\\d{1,3}(?:\\.\\d+)?)';
const PAIR = new RegExp(`^${DEGREES}\\s*,\\s*${DEGREES}$`);
const PLACE = new RegExp(`!3d${DEGREES}!4d${DEGREES}`);

/**
 * A pin from "28.7587, 48.0168" (whole numbers count too: "29, 48") or from the long address of a Google Maps
 * place page. In that address "!3d<lat>!4d<lng>" is the place itself; "@lat,lng" is only the middle of the map on
 * screen, so it is not used.
 */
const pinFrom = (value) => {
  const found = value.match(PAIR) || value.match(PLACE);
  return found ? validPin(Number(found[1]), Number(found[2])) : null;
};

/**
 * BRANCH_LOCATIONS: "Branch=location", several separated by "|" or new lines. The branch is its id on the
 * website, its order code there, or its English name (see `keysOf`); the location is "lat,lng", the address of a
 * Google Maps place page (its pin is taken) or any other https link (sent as it is). An entry replaces what this
 * file holds for that branch.
 */
export const parseBranchLocations = (text) => {
  const pins = {};
  const links = {};
  for (const entry of String(text || '').split(/[|\r\n]+/)) {
    const at = entry.indexOf('=');
    const name = at > 0 ? entry.slice(0, at).trim().toLowerCase() : '';
    const value = at > 0 ? entry.slice(at + 1).trim() : '';
    if (!name || !value) {
      if (entry.trim()) console.warn(`[branches] BRANCH_LOCATIONS: "${entry.trim().slice(0, 40)}" is not "Branch name=location", ignored`);
      continue;
    }
    const pin = pinFrom(value);
    if (pin) pins[name] = pin;
    else if (/^https:\/\/\S+$/i.test(value)) links[name] = value;
    else console.warn(`[branches] BRANCH_LOCATIONS: the location for "${name}" is neither "lat,lng" nor an https link, ignored`);
  }
  return { pins, links };
};

// Read again only when the setting changes (tests change it; in production it is read once).
let parsedFrom = null;
let parsed = { pins: {}, links: {} };
const configured = () => {
  if (config.branchLocations !== parsedFrom) {
    parsedFrom = config.branchLocations;
    parsed = parseBranchLocations(parsedFrom);
  }
  return parsed;
};

/** What a branch can be listed under, most lasting first: its id, its order code, its English name. */
const keysOf = (branch) => [branch?.id, branch?.orderCode, branch?.nameEn].map((value) => String(value ?? '').trim().toLowerCase()).filter(Boolean);

/**
 * The location set for a branch in BRANCH_LOCATIONS ({ pin } or { link }), or null. The first key that has an
 * entry decides, so one under the id wins over one under the name.
 */
const configuredFor = (branch) => {
  const { pins, links } = configured();
  for (const key of keysOf(branch)) {
    if (pins[key]) return { pin: pins[key] };
    if (links[key]) return { link: links[key] };
  }
  return null;
};
const builtIn = (table, branch) => keysOf(branch).map((key) => table[key]).find(Boolean) || null;

export const branchPin = (branch) => {
  const set = configuredFor(branch);
  // A link set for the branch replaces a pin kept in this file.
  if (set) return set.pin || null;
  const pin = builtIn(BRANCH_PINS, branch);
  return pin ? validPin(pin.lat, pin.lng) : null;
};

/** A Google Maps search for the branch: its place (the address up to the first comma or dash), its area, Kuwait. */
export const mapsSearchUrl = (branch) => {
  const place = String(branch?.addressEn || '').split(/\s[–-]\s|,/)[0].trim();
  const query = [place, branch?.nameEn, 'Kuwait'].filter(Boolean).join(', ');
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
};

/** The link sent for a branch without a pin. */
export const branchMapUrl = (branch) => configuredFor(branch)?.link || builtIn(BRANCH_MAP_LINKS, branch) || mapsSearchUrl(branch);
