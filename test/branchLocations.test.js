import { test } from 'node:test';
import assert from 'node:assert/strict';
import { branchPin, branchMapUrl } from '../src/branchLocations.js';

test('Sabah Al Ahmed is sent as a map pin, not the co-op Google page marked "Permanently closed"', () => {
  assert.deepEqual(branchPin({ nameEn: 'Sabah Al Ahmed' }), { lat: 28.7951374, lng: 48.0570789 });
});

test('branches without a pin keep the restaurant\'s own Google Maps link', () => {
  assert.equal(branchPin({ nameEn: 'Al Jahra' }), null);
  assert.equal(branchMapUrl({ nameEn: 'Al Jahra' }), 'https://maps.app.goo.gl/eadptw3iVv1mGLN46');
});
