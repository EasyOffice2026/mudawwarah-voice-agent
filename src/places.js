import { config } from './config.js';

/**
 * Turns a shared map pin into the area and street a customer would otherwise type, the way the website's
 * checkout does (its lib/geocode.js): Google's Geocoding API, and only what it gives with confidence, the
 * neighbourhood and the road. Block and building are never guessed.
 *
 * Needs GOOGLE_MAPS_API_KEY: a server key with the Geocoding API switched on (the website's own key is a browser
 * key and does not work from here). Without it, or when the lookup fails or is slow, the answer is empty: the pin
 * still travels with the order, and the customer is asked for the area.
 */
const AREA_TYPES = ['sublocality_level_1', 'sublocality', 'neighborhood', 'locality', 'administrative_area_level_2'];
const TIMEOUT_MS = 4000;

export const isEnabled = () => Boolean(config.googleMapsKey);

/** { areas: names the pin may be in, most local first; street } — empty when nothing is known. */
export const addressAt = async (lat, lng) => {
  const nothing = { areas: [], street: '' };
  if (!isEnabled() || !Number.isFinite(lat) || !Number.isFinite(lng)) return nothing;
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&language=en&key=${encodeURIComponent(config.googleMapsKey)}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const data = await response.json();
    if (data?.status !== 'OK' || !Array.isArray(data.results)) {
      if (data?.status && data.status !== 'ZERO_RESULTS') console.error('[places] the address lookup was refused:', data.status);
      return nothing;
    }
    const parts = data.results.slice(0, 4).flatMap((result) => result.address_components || []);
    const areas = [];
    for (const type of AREA_TYPES) {
      for (const part of parts) if (part.types?.includes(type) && part.long_name && !areas.includes(part.long_name)) areas.push(part.long_name);
    }
    const street = parts.find((part) => part.types?.includes('route') && part.long_name && !/unnamed/i.test(part.long_name))?.long_name || '';
    return { areas, street };
  } catch (error) {
    console.error('[places] the address lookup failed:', error.message);
    return nothing;
  }
};
