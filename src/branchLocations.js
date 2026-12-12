/**
 * Where the pickup branches are. The website keeps each branch's address as text only, with no position, so the
 * locations live here, keyed by the branch's English name in lower case.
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

export const BRANCH_PINS = {
  // From the restaurant's link (maps.app.goo.gl/jAuHnMwqUrwntckB9, !3d/!4d). That Google page is the co-op B2 and is
  // labelled "Permanently closed", so this branch gets a pin instead of the link.
  'sabah al ahmed': { lat: 28.7951374, lng: 48.0570789 },
};

/** The restaurant's own Google Maps links (received 2026-12-12 and 13), keyed like the pins. */
export const BRANCH_MAP_LINKS = {
  'al aqeelah': 'https://maps.app.goo.gl/d1YHzTKYp77SmJ3q8',
  'al ardiya': 'https://maps.app.goo.gl/aEdBtXKmx4DEbPmm9',
  'al jahra': 'https://maps.app.goo.gl/eadptw3iVv1mGLN46',
  'sabah al ahmed': 'https://maps.app.goo.gl/jAuHnMwqUrwntckB9',
};

const validPin = (lat, lng) => (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null);

/**
 * A pin from "28.7587, 48.0168" or from the long address of a Google Maps place page. In that address
 * "!3d<lat>!4d<lng>" is the place itself; "@lat,lng" is only the middle of the map on screen, so it is not used.
 */
const pinFrom = (value) => {
  const found = value.match(/^(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)$/) || value.match(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/);
  return found ? validPin(Number(found[1]), Number(found[2])) : null;
};

/**
 * BRANCH_LOCATIONS: "Branch name=location", several separated by "|" or new lines. The name is the branch's
 * English name on the website; the location is "lat,lng", the address of a Google Maps place page (its pin is
 * taken) or any other https link (sent as it is). An entry replaces what this file holds for that branch.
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

const key = (branch) => String(branch?.nameEn || '').trim().toLowerCase();

export const branchPin = (branch) => {
  const name = key(branch);
  const { pins, links } = configured();
  if (pins[name]) return pins[name];
  // A link set for the branch replaces a pin kept in this file.
  if (links[name]) return null;
  const pin = BRANCH_PINS[name];
  return pin ? validPin(pin.lat, pin.lng) : null;
};

/** A Google Maps search for the branch: its place (the address up to the first comma or dash), its area, Kuwait. */
export const mapsSearchUrl = (branch) => {
  const place = String(branch?.addressEn || '').split(/\s[–-]\s|,/)[0].trim();
  const query = [place, branch?.nameEn, 'Kuwait'].filter(Boolean).join(', ');
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
};

/** The link sent for a branch without a pin. */
export const branchMapUrl = (branch) => configured().links[key(branch)] || BRANCH_MAP_LINKS[key(branch)] || mapsSearchUrl(branch);
