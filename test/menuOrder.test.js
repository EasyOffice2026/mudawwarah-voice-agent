// The menu's order on WhatsApp: the website's order, with Drinks and Ice Cream at the bottom (client's request).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { settings, mockFetch, sentMessages } from './helpers.js';
import { config } from '../src/config.js';
import * as sessions from '../src/sessions.js';
import * as mdawra from '../src/mdawra.js';
import { arrangeMenu } from '../src/menuOrder.js';
import { productListGroups, catalogFeedCsv } from '../src/catalog.js';
import { renderMenuPage } from '../src/menuPage.js';
import { buildOrderFlow } from '../src/orderFlow.js';
import { handleInbound } from '../src/flow.js';

const PHONE = '96550001111';
const item = (id, nameEn, nameAr) => ({ id, nameEn, nameAr, price: '1.000', image: { url: `https://cdn.test/${id}.png` }, options: [] });

// The live website's categories as its API sends them (displayOrder 1, 11, 12, 13, 14, 15), with their real ids and slugs.
const websiteMenu = () => [
  { id: '9b18f92b-7478-48d5-a6dd-9b67113fdc64', slug: 'picks-for-you', nameEn: 'Picks for you 🔥', nameAr: 'اختيارات لك 🔥', displayOrder: 1, items: [item('p1', 'Super MIX', 'سوبر مكس')] },
  {
    id: '0f93e068-a16c-443f-b978-164fa115b4b5',
    slug: 'sandwiches',
    nameEn: 'Sandwiches',
    nameAr: 'سندويتشات',
    displayOrder: 11,
    items: [item('s1', 'Labna zatar', 'لبنة زعتر'), item('s2', 'Shawarma Meat', 'شاورما لحم'), item('s3', 'TURKI', 'تركي')],
  },
  { id: '89a61639-1f87-41d6-9f97-d4bb41789d2f', slug: 'boxes', nameEn: 'Boxes', nameAr: 'بوكسات', displayOrder: 12, items: [item('b1', 'Breakfast box', 'بوكس فطور')] },
  {
    id: '080f7eb5-7fc1-4345-a7bd-175655dc861b',
    slug: 'drinks',
    nameEn: 'Drinks',
    nameAr: 'مشروبات',
    displayOrder: 13,
    items: [item('d1', 'Matara Karak 1L', 'مطارة كرك'), item('d2', 'Karak', 'كرك'), item('d3', 'Tea', 'شاي')],
  },
  { id: '52151150-7aaf-43ea-849a-de249596de77', slug: 'khalia-mdawara', nameEn: 'Khalia Modawrah', nameAr: 'خلية مدورة', displayOrder: 14, items: [item('k1', 'Khalia Classic', 'خلية كلاسيك'), item('k2', 'Khalia pecan', 'خلية بيكان')] },
  { id: 'c007cec4-3041-4d19-b47b-77923b715208', slug: 'ice-cream-modawrah', nameEn: 'Ice Cream Modawrah', nameAr: 'ايس كريم مدورة', displayOrder: 15, items: [item('i1', 'Chocolate Ice Cream', 'ايس كريم شوكولاتة'), item('i2', 'Mango Ice Cream', 'ايس كريم مانجو')] },
];
const WHATSAPP_ORDER = ['Picks for you 🔥', 'Sandwiches', 'Boxes', 'Khalia Modawrah', 'Drinks', 'Ice Cream Modawrah'];
const WHATSAPP_ORDER_AR = ['اختيارات لك 🔥', 'سندويتشات', 'بوكسات', 'خلية مدورة', 'مشروبات', 'ايس كريم مدورة'];
const ITEMS_IN_ORDER = ['p1', 's1', 's2', 's3', 'b1', 'k1', 'k2', 'd1', 'd2', 'd3', 'i1', 'i2'];

let calls;
beforeEach(() => {
  sessions.clearAll();
  mdawra.clearCache();
  calls = mockFetch({
    'GET /categories': () => ({ json: websiteMenu() }),
    'GET /settings': () => ({ json: settings }),
    'GET /pickup-locations': () => ({ json: [] }),
    'GET /zones': () => ({ json: [] }),
    'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
  });
});

test('dishes first, then Drinks and Ice Cream last; everything else and every item keeps the website\'s order', () => {
  const arranged = arrangeMenu(websiteMenu(), config.menuLast);
  assert.deepEqual(arranged.map((c) => c.nameEn), WHATSAPP_ORDER);
  assert.deepEqual(arranged.map((c) => c.nameAr), WHATSAPP_ORDER_AR);
  assert.deepEqual(arranged.flatMap((c) => c.items.map((i) => i.id)), ITEMS_IN_ORDER);
  // Nothing else is touched: the same objects, only in another order.
  const original = websiteMenu();
  assert.deepEqual([...arrangeMenu(original, config.menuLast)].sort((a, b) => a.displayOrder - b.displayOrder), original);
});

test('the categories to put last are found by id or slug, never by name', () => {
  const menu = websiteMenu();
  // Renamed on the website (any language): still the same category, still last.
  menu[3].nameEn = 'Cold drinks';
  menu[3].nameAr = 'مشروبات باردة';
  // Re-created with a new id but the same slug: still found.
  menu[5].id = 'new-ice-cream-id';
  assert.deepEqual(arrangeMenu(menu, config.menuLast).map((c) => c.slug).slice(-2), ['drinks', 'ice-cream-modawrah']);
  // A category merely named "Drinks" with another id and slug is not moved.
  const other = [{ id: 'x', slug: 'cold', nameEn: 'Drinks', nameAr: 'مشروبات', items: [] }, { id: 'y', slug: 'food', nameEn: 'Food', items: [] }];
  assert.deepEqual(arrangeMenu(other, config.menuLast).map((c) => c.id), ['x', 'y']);
});

test('the order named in the setting is used for the last categories, and "none" keeps the website\'s order', () => {
  const iceFirst = arrangeMenu(websiteMenu(), 'ice-cream-modawrah,drinks');
  assert.deepEqual(iceFirst.map((c) => c.slug).slice(-2), ['ice-cream-modawrah', 'drinks']);
  assert.deepEqual(arrangeMenu(websiteMenu(), 'none').map((c) => c.nameEn), websiteMenu().map((c) => c.nameEn));
  assert.deepEqual(arrangeMenu(websiteMenu(), '').map((c) => c.nameEn), websiteMenu().map((c) => c.nameEn));
});

test('the menu read from the website comes in WhatsApp\'s order, for every WhatsApp menu built from it', async () => {
  const menu = await mdawra.getMenu();
  assert.deepEqual(menu.map((c) => c.nameEn), WHATSAPP_ORDER);

  // Catalogue product messages, in Arabic and English: sections and products in that order.
  const sections = productListGroups(menu, 'ar').flat();
  assert.deepEqual(sections.map((s) => s.title), WHATSAPP_ORDER_AR);
  assert.deepEqual(sections.flatMap((s) => s.productIds), ITEMS_IN_ORDER);
  assert.deepEqual(productListGroups(menu, 'en').flat().map((s) => s.title), WHATSAPP_ORDER);

  // The catalogue feed for Commerce Manager: products in the same order.
  const rows = catalogFeedCsv(menu).trim().split('\n').slice(1).map((line) => line.split(',')[0]);
  assert.deepEqual(rows, ITEMS_IN_ORDER);

  // The web menu page: Arabic category headings in that order.
  const page = renderMenuPage({ categories: menu, lang: 'ar', token: 't' });
  const positions = WHATSAPP_ORDER_AR.map((name) => page.indexOf(name));
  assert.ok(positions.every((p) => p >= 0), 'every category is on the page');
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);

  // The WhatsApp order form: category headings in that order.
  const headings = buildOrderFlow(menu).screens.flatMap((s) => s.layout.children.filter((c) => c.type === 'TextSubheading').map((c) => c.text));
  assert.deepEqual(headings.map((h) => WHATSAPP_ORDER.findIndex((name) => h.includes(name))), [0, 1, 2, 3, 4, 5]);
});

test('the menu in the chat (no catalogue): categories in WhatsApp\'s order in Arabic, and the tap list too', async () => {
  Object.assign(sessions.get(PHONE), { greeted: true, lang: 'ar' });
  await handleInbound({ phone: PHONE, replyId: 'menu:browse', text: 'تصفح المنيو' });
  const sent = sentMessages(calls).filter((m) => m.to === PHONE);
  const text = sent.map((m) => m.text).join('\n');
  const positions = WHATSAPP_ORDER_AR.map((name) => text.indexOf(`*${name}*`));
  assert.ok(positions.every((p) => p >= 0), 'every category is in the chat menu');
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  // Items inside a category keep the website's order.
  assert.ok(text.indexOf('مطارة كرك') < text.indexOf('كرك —') && text.indexOf('كرك —') < text.indexOf('شاي'));
  const list = sent.find((m) => m.body.type === 'interactive' && m.body.interactive.type === 'list');
  assert.deepEqual(list.body.interactive.action.sections[0].rows.map((r) => r.title), WHATSAPP_ORDER_AR);
});
