import { test } from 'node:test';
import assert from 'node:assert/strict';
import { branchPin, branchMapUrl, parseBranchLocations } from '../src/branchLocations.js';
import { config } from '../src/config.js';

// Whatever a local .env sets: these tests are about what the code itself holds.
config.branchLocations = '';

test('Sabah Al Ahmed is sent as a map pin, not the co-op Google page marked "Permanently closed"', () => {
  assert.deepEqual(branchPin({ nameEn: 'Sabah Al Ahmed' }), { lat: 28.7951374, lng: 48.0570789 });
});

test('branches without a pin keep the restaurant\'s own Google Maps link', () => {
  assert.equal(branchPin({ nameEn: 'Al Jahra' }), null);
  assert.equal(branchMapUrl({ nameEn: 'Al Jahra' }), 'https://maps.app.goo.gl/eadptw3iVv1mGLN46');
});

const quietly = (run) => {
  const realWarn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    return { result: run(), warned };
  } finally {
    console.warn = realWarn;
  }
};

test('coordinates are taken as whole numbers or decimals, with or without a sign, and must be on the globe', () => {
  const { result, warned } = quietly(() =>
    parseBranchLocations('A=29,48 | B=29.5, 48 | C=-1,+2.25 | D= 28.7587 ,48.0168 | E=91,48 | F=29,181 | G=29;48 | H=29'),
  );
  assert.deepEqual(result, {
    pins: { a: { lat: 29, lng: 48 }, b: { lat: 29.5, lng: 48 }, c: { lat: -1, lng: 2.25 }, d: { lat: 28.7587, lng: 48.0168 } },
    links: {},
  });
  assert.equal(warned.length, 4, 'off the globe or not a pair: said, and left out');
  // A Google Maps place page whose position happens to be written without decimals.
  assert.deepEqual(parseBranchLocations('A=https://www.google.com/maps/place/X/@28.7,48.0,17z/data=!3d29!4d48!16s').pins, { a: { lat: 29, lng: 48 } });
});

test('a branch can be named by its id or its order code, which outlive a new name; names keep working', () => {
  const SABAH = { id: '4bba25b7-41db-45fb-96cb-11c54e2ca78d', orderCode: 'SAB', nameEn: 'Sabah Al Ahmed' };
  const JAHRA = { id: 'fefbc153-d518-4bd2-85fe-22a8965c9d7f', orderCode: 'JAH', nameEn: 'Al Jahra' };
  const ARDIYA = { id: '70252b24-0d5f-41a5-a0f9-f79b0b6adf33', orderCode: 'ARD', nameEn: 'Al Ardiya' };
  try {
    // What this file holds is found by id: the restaurant renames the branch and its pin and link stay.
    assert.deepEqual(branchPin({ ...SABAH, nameEn: 'Sabah Al-Ahmad Sea City' }), { lat: 28.7951374, lng: 48.0570789 });
    assert.equal(branchMapUrl({ ...JAHRA, nameEn: 'Jahra (new)' }), 'https://maps.app.goo.gl/eadptw3iVv1mGLN46');
    // And a branch from somewhere else that only shares the name is still found by it, as before.
    assert.deepEqual(branchPin({ id: 'b-other', nameEn: 'Sabah Al Ahmed' }), { lat: 28.7951374, lng: 48.0570789 });

    // BRANCH_LOCATIONS by id, by order code and by name.
    config.branchLocations = `${SABAH.id}=29,48 | jah=https://maps.app.goo.gl/by-code | Al Ardiya=28.5,47.5`;
    assert.deepEqual(branchPin({ ...SABAH, nameEn: 'Renamed' }), { lat: 29, lng: 48 });
    assert.equal(branchPin(JAHRA), null);
    assert.equal(branchMapUrl({ ...JAHRA, nameEn: 'Renamed too' }), 'https://maps.app.goo.gl/by-code');
    assert.deepEqual(branchPin(ARDIYA), { lat: 28.5, lng: 47.5 });
    assert.deepEqual(branchPin({ nameEn: 'al ardiya' }), { lat: 28.5, lng: 47.5 }, 'an entry by name needs no id');

    // The id decides when the same branch is also listed by name.
    config.branchLocations = `Sabah Al Ahmed=https://maps.app.goo.gl/by-name | ${SABAH.id}=29.1,48.1`;
    assert.deepEqual(branchPin(SABAH), { lat: 29.1, lng: 48.1 });
    // A link set under the id replaces the pin kept in this file.
    config.branchLocations = `${SABAH.id}=https://maps.app.goo.gl/new-place`;
    assert.equal(branchPin(SABAH), null);
    assert.equal(branchMapUrl(SABAH), 'https://maps.app.goo.gl/new-place');
  } finally {
    config.branchLocations = '';
  }
});
