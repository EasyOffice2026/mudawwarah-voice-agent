import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mockFetch, bodyOf } from './helpers.js';
import { config } from '../src/config.js';
import * as teamSettings from '../src/teamSettings.js';
import * as orders from '../src/orders.js';
import * as notices from '../src/notices.js';
import { teamAvailability, teamBackText } from '../src/teamHours.js';

// Made-up numbers only.
const RENDER_NUMBER = '96599990000';
const SITE_NUMBER = '96550008001';
const KEY = 'team-test-key';
// Monday 2026-12-21, 08:00 in Kuwait (UTC+3).
const MONDAY_8AM = new Date('2026-12-21T05:00:00Z');

let website;
let calls;
let dir;

const teamCalls = () => calls.filter((c) => c.url.includes('/settings/team'));
const whatsappTo = () => calls.filter((c) => c.url.includes('/12345/messages')).map(bodyOf).map((m) => m.to);
const logged = (t) => {
  const lines = [];
  for (const level of ['error', 'warn', 'log']) t.mock.method(console, level, (...args) => lines.push(args.join(' ')));
  return lines;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mudawwarah-team-'));
  config.dataDir = dir;
  config.support.key = KEY;
  config.kitchen.whatsappNumber = '';
  config.support.teamHours = '';
  notices.clearAll();
  teamSettings.reload();
  website = () => ({ json: { teamWhatsappNumber: SITE_NUMBER, teamHours: 'Sat-Thu 10:00-23:00, Fri 14:00-23:00' } });
  calls = mockFetch({
    'GET /settings/team': () => website(),
    'POST /12345/messages': () => ({ json: { messages: [{ id: `wamid.team${calls.length}` }] } }),
  });
});

afterEach(() => {
  teamSettings.stop();
  teamSettings.reload();
  config.dataDir = null;
  config.support.key = '';
  config.kitchen.whatsappNumber = RENDER_NUMBER;
  config.support.teamHours = '';
  fs.rmSync(dir, { recursive: true, force: true });
});

test("with nothing on Render, team alerts go to the number the owner saved on the website", async (t) => {
  logged(t);
  assert.equal(orders.teamIsAlerted(), false);
  await teamSettings.refresh();
  assert.equal(teamSettings.teamNumber(), SITE_NUMBER);
  assert.equal(orders.teamIsAlerted(), true);
  assert.deepEqual(teamSettings.sources(), { number: 'website', hours: 'website' });
  const { outcome } = await orders.notifyKitchen('Customer 96550007777 asked for a person');
  assert.equal(outcome, 'sent');
  assert.deepEqual(whatsappTo(), [SITE_NUMBER]);
});

test('the website is asked with the key the bot shares with it, for this restaurant', async (t) => {
  logged(t);
  await teamSettings.refresh();
  const [call] = teamCalls();
  assert.equal(call.method, 'GET');
  assert.equal(call.init.headers['X-Support-Key'], KEY);
  assert.equal(call.init.headers['X-Tenant'], config.mdawra.tenant);
});

test("Render's KITCHEN_WHATSAPP_NUMBER and TEAM_HOURS win over the website's", async (t) => {
  logged(t);
  config.kitchen.whatsappNumber = RENDER_NUMBER;
  config.support.teamHours = '24h';
  await teamSettings.refresh();
  assert.equal(teamSettings.teamNumber(), RENDER_NUMBER);
  assert.equal(teamSettings.teamHoursText(), '24h');
  assert.deepEqual(teamSettings.sources(), { number: 'render', hours: 'render' });
  await orders.notifyKitchen('New order');
  assert.deepEqual(whatsappTo(), [RENDER_NUMBER]);
});

test("the website's team hours are used when TEAM_HOURS is empty", async (t) => {
  logged(t);
  assert.equal(teamAvailability(MONDAY_8AM).open, true, 'no hours known yet: the team counts as there');
  await teamSettings.refresh();
  assert.equal(teamAvailability(MONDAY_8AM).open, false);
  assert.equal(teamBackText('en', MONDAY_8AM), 'today at 10:00');
});

test('hours from the website that cannot be read are ignored and logged, never a broken reply', async (t) => {
  const lines = logged(t);
  website = () => ({ json: { teamWhatsappNumber: SITE_NUMBER, teamHours: 'whenever we like' } });
  await teamSettings.refresh();
  assert.equal(teamAvailability(MONDAY_8AM).open, true);
  assert.ok(lines.some((line) => /team hours are ignored/.test(line)));
});

test('without SUPPORT_INBOX_KEY the website is not asked and no website number is used', async (t) => {
  logged(t);
  config.support.key = '';
  await teamSettings.refresh();
  assert.equal(teamCalls().length, 0);
  assert.equal(teamSettings.teamNumber(), '');
  assert.equal(orders.teamIsAlerted(), false);
});

test('when the website is down or refuses the key, the last values are kept and the problem is said once', async (t) => {
  const lines = logged(t);
  await teamSettings.refresh();
  website = () => ({ status: 503, json: { error: 'waking up' } });
  await teamSettings.refresh();
  await teamSettings.refresh();
  assert.equal(teamSettings.teamNumber(), SITE_NUMBER);
  assert.equal(lines.filter((line) => /could not read the team settings/.test(line)).length, 1);
  website = () => ({ status: 401, json: { error: 'Not signed in' } });
  await teamSettings.refresh();
  assert.equal(teamSettings.teamNumber(), SITE_NUMBER);
  assert.ok(lines.some((line) => /refused SUPPORT_INBOX_KEY/.test(line)));
});

test('a website without team settings yet (404) means none are set there', async (t) => {
  logged(t);
  await teamSettings.refresh();
  website = () => ({ status: 404, json: { error: 'Not found' } });
  await teamSettings.refresh();
  assert.equal(teamSettings.teamNumber(), '');
  assert.deepEqual(teamSettings.sources(), { number: null, hours: null });
});

test('the owner clearing the number on the website stops the alerts', async (t) => {
  logged(t);
  await teamSettings.refresh();
  website = () => ({ json: { teamWhatsappNumber: '', teamHours: '' } });
  await teamSettings.refresh();
  assert.equal(orders.teamIsAlerted(), false);
  assert.equal((await orders.notifyKitchen('New order')).outcome, 'none');
  assert.deepEqual(whatsappTo(), []);
});

test("the last answer is kept in DATA_DIR: after a restart alerts work before the website answers", async (t) => {
  logged(t);
  await teamSettings.refresh();
  assert.ok(fs.existsSync(path.join(dir, 'team-settings.json')));
  // A restart while the website is still asleep.
  teamSettings.reload();
  website = () => ({ status: 503, json: { error: 'waking up' } });
  assert.equal(teamSettings.teamNumber(), SITE_NUMBER);
  await teamSettings.refresh();
  assert.equal(teamSettings.teamNumber(), SITE_NUMBER);
  assert.equal(teamSettings.teamHoursText(), 'Sat-Thu 10:00-23:00, Fri 14:00-23:00');
});

test('a number from the website is used as digits only', async (t) => {
  logged(t);
  website = () => ({ json: { teamWhatsappNumber: '+965 5000 8001', teamHours: '' } });
  await teamSettings.refresh();
  assert.equal(teamSettings.teamNumber(), SITE_NUMBER);
});
