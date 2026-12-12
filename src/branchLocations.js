/**
 * Map pins for the pickup branches. The website keeps each branch's address as text only, with no position, so the
 * pins live here, keyed by the branch's English name in lower case, as { lat, lng }. Take them from the branch's
 * Google Maps link (the numbers after "@" or in "?q=").
 *
 * A branch with a pin is sent as a WhatsApp location message (opens in Google / Apple Maps); one without gets its
 * address and a Google Maps link, so a customer asking "where is the branch?" always gets something to tap: the
 * restaurant's own link to the place when we have it, a Google Maps search otherwise.
 */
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

const key = (branch) => String(branch?.nameEn || '').trim().toLowerCase();

export const branchPin = (branch) => {
  const pin = BRANCH_PINS[key(branch)];
  return pin && Number.isFinite(pin.lat) && Number.isFinite(pin.lng) ? pin : null;
};

/** A Google Maps search for the branch: its place (the address up to the first comma or dash), its area, Kuwait. */
export const mapsSearchUrl = (branch) => {
  const place = String(branch?.addressEn || '').split(/\s[–-]\s|,/)[0].trim();
  const query = [place, branch?.nameEn, 'Kuwait'].filter(Boolean).join(', ');
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
};

/** The link sent for a branch without a pin. */
export const branchMapUrl = (branch) => BRANCH_MAP_LINKS[key(branch)] || mapsSearchUrl(branch);
