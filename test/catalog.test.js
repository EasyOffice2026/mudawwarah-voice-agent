import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { menu, settings, mockFetch, bodyOf, sentTexts, sentMessages, confirmId, changeId, checkouts } from './helpers.js';
import { config } from '../src/config.js';
import * as sessions from '../src/sessions.js';
import * as orders from '../src/orders.js';
import * as mdawra from '../src/mdawra.js';
import * as wa from '../src/whatsapp.js';
import { productListGroups, cartFromOrder, catalogProducts, syncCatalog } from '../src/catalog.js';
import { handleInbound } from '../src/flow.js';
import { withoutCopies, parseMenuAliases, MENU_ALIASES } from '../src/menuCopies.js';
import { cartFromPage } from '../src/menuPage.js';
import { cartFromFlowReply } from '../src/orderFlow.js';

const PHONE = '96550001111';
const item = (id, extra = {}) => ({ id, nameEn: `Item ${id}`, price: '1', image: { url: `https://cdn.test/${id}.png` }, options: [], ...extra });
const category = (id, count, extra = {}) => ({ id, nameEn: id, nameAr: `ق ${id}`, items: Array.from({ length: count }, (_, i) => item(`${id}-${i + 1}`)), ...extra });

// Shaped like the live menu: 6 categories, 40 items.
const liveLike = [category('Picks', 6), category('Sandwiches', 11), category('Boxes', 3), category('Drinks', 11), category('Khalia', 6), category('IceCream', 3)];

test('the menu is packed into product messages of at most 30 items, whole categories in menu order', () => {
  const groups = productListGroups(liveLike);
  assert.deepEqual(groups.map((g) => g.map((s) => [s.title, s.productIds.length])), [
    [['Picks', 6], ['Sandwiches', 11], ['Boxes', 3]],
    [['Drinks', 11], ['Khalia', 6], ['IceCream', 3]],
  ]);
  assert.ok(groups.every((g) => g.reduce((n, s) => n + s.productIds.length, 0) <= 30));
  assert.equal(productListGroups(liveLike, 'ar')[0][0].title, 'ق Picks');
});

test('an item listed in two categories is shown once, and unavailable items are left out', () => {
  const shared = item('shared');
  const groups = productListGroups([
    { id: 'a', nameEn: 'A', items: [shared, item('gone', { isOutOfStock: true })] },
    { id: 'b', nameEn: 'B', items: [shared, item('b1')] },
  ]);
  assert.deepEqual(groups, [[{ title: 'A', productIds: ['shared'] }, { title: 'B', productIds: ['b1'] }]]);
});

test('a WhatsApp cart order maps onto menu items; unknown products are reported, repeats merged', () => {
  const { lines, unavailable } = cartFromOrder(
    [{ retailerId: 'item-shawarma', quantity: 2 }, { retailerId: 'item-cola', quantity: 3 }, { retailerId: 'item-shawarma', quantity: 1 }, { retailerId: 'old-item', quantity: 1 }],
    menu,
  );
  assert.deepEqual(lines, [
    { menuItemId: 'item-shawarma', quantity: 3, optionIds: [] },
    { menuItemId: 'item-cola', quantity: 3, optionIds: [] },
  ]);
  assert.deepEqual(unavailable, ['old-item']);
});

// Shaped like the website: "Picks" repeats dishes of the real categories as separate items with their own IDs.
const withPicks = () => [
  { id: 'picks', nameEn: 'Picks for you', items: [item('p-pepsi', { nameEn: 'Pepsi', price: '0.2' }), item('p-box', { nameEn: 'Potato box', price: '0.75' }), item('p-turki', { nameEn: 'TURKI', price: '0.7' })] },
  { id: 'sandwiches', nameEn: 'Sandwiches', items: [item('s-turki', { nameEn: 'Turki ', price: '0.700' }), item('s-big-turki', { nameEn: 'TURKI', price: '1.2' })] },
  { id: 'drinks', nameEn: 'Drinks', items: [item('d-pepsi', { nameEn: 'Pepsi', price: '0.200' }), item('d-diet', { nameEn: 'Pepsi Diet', price: '0.2' })] },
];
// What says which of them are the same dish (MENU_ALIASES): the copy's id → the dish's id.
const ALIASES = new Map([['p-pepsi', 'd-pepsi'], ['p-turki', 's-turki']]);
const ids = (categories) => categories.map((c) => c.items.map((i) => i.id));

test('items that only share a name and a price are different dishes: nothing is hidden without an alias or a shared till id', () => {
  const picks = withPicks();
  assert.equal(withoutCopies(picks, new Map()), picks, 'the menu is left exactly as it is');
  assert.equal(catalogProducts(withoutCopies(picks, new Map())).length, 7);
  // Two dishes with one name and one price, each its own product at the till, stay two dishes, also when other
  // items of the menu do have aliases.
  const twins = [
    { id: 'a', nameEn: 'Samoon', items: [item('mix-samoon', { nameEn: 'Super MIX', price: '0.45', foodicsProductId: 'F-1' })] },
    { id: 'b', nameEn: 'Saj', items: [item('mix-saj', { nameEn: 'Super MIX', price: '0.45', foodicsProductId: 'F-2' })] },
    ...withPicks(),
  ];
  assert.deepEqual(ids(withoutCopies(twins, ALIASES)).slice(0, 2), [['mix-samoon'], ['mix-saj']]);
});

test('a dish the website lists twice is shown once when an alias says it is the same dish, in its own category', () => {
  const shown = withoutCopies(withPicks(), ALIASES);
  assert.deepEqual(shown.map((c) => [c.nameEn, c.items.map((i) => i.id)]), [
    ['Picks for you', ['p-box']],
    ['Sandwiches', ['s-turki', 's-big-turki']],
    ['Drinks', ['d-pepsi', 'd-diet']],
  ]);
  assert.deepEqual(shown[2].items[0].alsoIds, ['p-pepsi']);
  assert.deepEqual(shown[1].items[0].alsoIds, ['p-turki']);
  assert.equal(catalogProducts(shown).length, 5, 'the feed drops the copies, so Meta removes them from the catalogue');
  assert.deepEqual(productListGroups(shown)[0].map((s) => s.productIds.length), [1, 2, 2]);
});

test('items with the same till product id are one dish without any alias; an empty id matches nothing', () => {
  const menuWithTill = [
    { id: 'picks', nameEn: 'Picks', items: [item('p-1', { foodicsProductId: 'F-9' }), item('p-2', { foodicsProductId: '' })] },
    { id: 'real', nameEn: 'Real', items: [item('r-1', { foodicsProductId: 'F-9' }), item('r-2', { foodicsProductId: '' }), item('r-3', { foodicsProductId: null })] },
  ];
  const shown = withoutCopies(menuWithTill, new Map());
  assert.deepEqual(ids(shown), [['p-2'], ['r-1', 'r-2', 'r-3']]);
  assert.deepEqual(shown[1].items[0].alsoIds, ['p-1']);
});

test('MENU_ALIASES is read as "copyId=dishId" pairs; an alias for an item that is not on the menu changes nothing', () => {
  const realWarn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    assert.deepEqual([...parseMenuAliases('p-pepsi=d-pepsi | p-turki = s-turki\nbroken, a=a, x=y=z')], [['p-pepsi', 'd-pepsi'], ['p-turki', 's-turki']]);
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warned.length, 3);
  const picks = withPicks();
  assert.equal(withoutCopies(picks, new Map([['p-pepsi', 'not-on-the-menu']])), picks);
  // The setting is what the menu is read with.
  config.menuAliases = 'p-pepsi=d-pepsi';
  try {
    assert.deepEqual(ids(withoutCopies(withPicks())), [['p-box', 'p-turki'], ['s-turki', 's-big-turki'], ['d-pepsi', 'd-diet']]);
  } finally {
    config.menuAliases = '';
  }
  assert.equal(withoutCopies(picks), picks);

  // With the setting empty, the pairs kept in the code are the aliases; the setting replaces them, and "none" clears them.
  const [[copy, dish]] = [...MENU_ALIASES];
  const live = [{ id: 'picks', nameEn: 'Picks', items: [item(copy)] }, { id: 'real', nameEn: 'Real', items: [item(dish), item('p-pepsi'), item('d-pepsi')] }];
  assert.deepEqual(ids(withoutCopies(live)), [[], [dish, 'p-pepsi', 'd-pepsi']]);
  try {
    config.menuAliases = 'p-pepsi=d-pepsi';
    assert.deepEqual(ids(withoutCopies(live)), [[copy], [dish, 'd-pepsi']]);
    config.menuAliases = 'none';
    assert.equal(withoutCopies(live), live);
  } finally {
    config.menuAliases = '';
  }
});

test('a copy stays when the dish in its own category is sold out, and a menu without copies is left as it is', () => {
  const menuWithSoldOut = withPicks();
  menuWithSoldOut[2].items[0].isOutOfStock = true;
  assert.deepEqual(ids(withoutCopies(menuWithSoldOut, ALIASES)), [['p-pepsi', 'p-box'], ['s-turki', 's-big-turki'], ['d-diet']]);
  assert.equal(withoutCopies(liveLike, ALIASES), liveLike);
  // The same item sitting in two categories (one ID) is not a copy: product messages already show it once.
  const shared = item('shared');
  const twoPlaces = [{ id: 'a', nameEn: 'A', items: [shared] }, { id: 'b', nameEn: 'B', items: [shared] }];
  assert.equal(withoutCopies(twoPlaces, ALIASES), twoPlaces);
});

test('a hidden copy is the dish that is shown in every kind of cart: WhatsApp\'s cart, the menu page, the order form', () => {
  const shown = withoutCopies(withPicks(), ALIASES);
  const { lines, unavailable } = cartFromOrder([{ retailerId: 'p-pepsi', quantity: 2 }, { retailerId: 'd-pepsi', quantity: 1 }, { retailerId: 'p-box', quantity: 1 }], shown);
  assert.deepEqual(lines, [
    { menuItemId: 'd-pepsi', quantity: 3, optionIds: [] },
    { menuItemId: 'p-box', quantity: 1, optionIds: [] },
  ]);
  assert.deepEqual(unavailable, []);
  // A menu page opened before the copy was hidden.
  assert.deepEqual(cartFromPage([{ id: 'p-pepsi', qty: 2 }, { id: 'd-pepsi', qty: 1 }, { id: 'p-turki', qty: 1 }], shown), {
    lines: [{ menuItemId: 'd-pepsi', quantity: 3, optionIds: [] }, { menuItemId: 's-turki', quantity: 1, optionIds: [] }],
    incomplete: [],
  });
  // An order form made before the copy was hidden.
  assert.deepEqual(cartFromFlowReply({ q_p_pepsi: '2', q_d_pepsi: '1', q_p_box: '1' }, shown), {
    lines: [{ menuItemId: 'd-pepsi', quantity: 3, optionIds: [] }, { menuItemId: 'p-box', quantity: 1, optionIds: [] }],
    unavailable: [],
  });
  // Without the alias the copy's id is its own item, as the website has it.
  assert.deepEqual(cartFromOrder([{ retailerId: 'p-pepsi', quantity: 2 }, { retailerId: 'd-pepsi', quantity: 1 }], withPicks()).lines.map((l) => [l.menuItemId, l.quantity]), [['p-pepsi', 2], ['d-pepsi', 1]]);
});

test('catalogue products carry photo, KWD price, availability and the menu item ID', () => {
  const products = catalogProducts([{ id: 'c', nameEn: 'C', items: [item('x', { price: '0.65', nameAr: 'إكس', descriptionEn: 'Tasty' }), item('y', { isOutOfStock: true }), { id: 'no-photo', nameEn: 'N', price: '1' }] }]);
  assert.deepEqual(products[0], {
    id: 'x',
    title: 'Item x',
    description: 'Tasty — إكس',
    availability: 'in stock',
    condition: 'new',
    price: '0.650 KWD',
    link: 'https://www.madawarah.com/r/mdawra',
    image_link: 'https://cdn.test/x.png',
    brand: 'Mudawwarah',
    item_group_id: 'x',
  });
  assert.equal(products[1].availability, 'out of stock');
  assert.equal(products.length, 2, 'items without a photo are not uploaded');
});

test('sync uploads the menu and marks products that left the menu as out of stock', async () => {
  config.whatsapp.catalogId = 'cat-99';
  try {
    const calls = mockFetch({
      'GET /cat-99/products': () => ({ json: { data: [{ retailer_id: 'x' }, { retailer_id: 'retired' }] } }),
      'POST /cat-99/items_batch': () => ({ json: { handles: ['h1'] } }),
    });
    const result = await syncCatalog([{ id: 'c', nameEn: 'C', items: [item('x')] }]);
    assert.deepEqual(result, { uploaded: 1, retired: 1, handles: ['h1'] });
    const batch = bodyOf(calls.find((c) => c.url.includes('items_batch')));
    assert.equal(batch.allow_upsert, true);
    assert.deepEqual(batch.requests.map((r) => [r.method, r.data.id, r.data.availability]), [['UPDATE', 'x', 'in stock'], ['UPDATE', 'retired', 'out of stock']]);
  } finally {
    config.whatsapp.catalogId = '';
  }
});

test('the order webhook message is read as a cart', () => {
  assert.deepEqual(
    wa.extractInput({ type: 'order', order: { catalog_id: 'cat-99', text: 'no onions', product_items: [{ product_retailer_id: 'item-cola', quantity: '2', item_price: 0.5, currency: 'KWD' }] } }),
    { text: 'no onions', cartOrder: [{ retailerId: 'item-cola', quantity: 2, price: 0.5 }] },
  );
});

describe_withCatalogue();

function describe_withCatalogue() {
  let calls;
  let prompts;
  let modelTurns;
  let createdOrders;
  const turn = (reply, extra = {}) => ({ lang: 'en', reply, add: [], remove: [], photos: [], customer: { name: null, area: null, block: null, street: null, building: null, notes: null }, orderType: null, paymentMethod: null, action: 'none', complaint: null, ...extra });

  beforeEach(() => {
    config.whatsapp.catalogId = 'cat-99';
    sessions.clearAll();
    checkouts.clearAll();
    orders.clearAll();
    mdawra.clearCache();
    prompts = [];
    modelTurns = [];
    createdOrders = [];
    calls = mockFetch({
      'GET /categories': () => ({ json: menu }),
      'GET /settings': () => ({ json: settings }),
      'GET /pickup-locations': () => ({ json: [] }),
      'GET /zones': () => ({ json: [] }),
      'POST /orders': (_url, init) => {
        createdOrders.push(JSON.parse(init.body));
        return { json: { id: 'order-1', orderNumber: 'MD-1001', status: 'PENDING', total: '6.000', orderType: 'DELIVERY', customerName: 'Sara', customerPhone: PHONE, items: [{ nameEn: 'Chicken Shawarma', quantity: 2 }, { nameEn: 'Cola', quantity: 4 }] } };
      },
      'POST /chat/completions': (_url, init) => {
        prompts.push(JSON.parse(init.body));
        return { json: { choices: [{ message: { content: JSON.stringify(modelTurns.shift()) } }] } };
      },
      'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
    });
  });
  afterEach(() => {
    config.whatsapp.catalogId = '';
  });

  test('with a catalogue, "menu" and "Browse the menu" send product messages instead of the category list', async () => {
    sessions.get(PHONE).greeted = true;
    await handleInbound({ phone: PHONE, text: 'menu' });
    const [productList] = sentMessages(calls);
    assert.equal(productList.body.interactive.type, 'product_list');
    assert.equal(productList.body.interactive.action.catalog_id, 'cat-99');
    assert.equal(productList.body.interactive.header.text, 'Modawrah menu');
    assert.deepEqual(productList.body.interactive.action.sections, [
      { title: 'Mains', product_items: [{ product_retailer_id: 'item-shawarma' }] },
      { title: 'Drinks', product_items: [{ product_retailer_id: 'item-cola' }] },
    ]);

    await handleInbound({ phone: PHONE, replyId: 'menu:browse', text: 'Browse the menu' });
    assert.equal(sentMessages(calls).at(-1).body.interactive.type, 'product_list');
    assert.equal(prompts.length, 0);
  });

  /** Runs a test with Drinks and Ice Cream set to come last, as on the live menu. */
  const withDrinksLast = async (run) => {
    const before = config.menuLast;
    config.menuLast = 'drinks,icecream';
    try {
      await run();
    } finally {
      config.menuLast = before;
    }
  };

  test('a menu over 30 items is the menu and then "Drinks & Ice Cream", in the website order, never "1/2" and "2/2"', () =>
    withDrinksLast(async () => {
      calls = mockFetch({
        'GET /categories': () => ({ json: liveLike }),
        'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
      });
      sessions.get(PHONE).greeted = true;
      await handleInbound({ phone: PHONE, text: 'menu' });
      const sent = sentMessages(calls).map((m) => m.body.interactive);
      assert.deepEqual(sent.map((m) => m.type), ['product_list', 'product_list'], 'no "View catalog" button: WhatsApp picks its own order there');
      assert.deepEqual(sent.map((m) => m.header.text), ['Modawrah menu', 'Drinks & IceCream']);
      assert.deepEqual(sent.map((m) => m.action.sections.map((s) => s.title)), [['Picks', 'Sandwiches', 'Boxes', 'Khalia'], ['Drinks', 'IceCream']]);
      assert.deepEqual(sent[0].action.sections[0].product_items.slice(0, 2), [{ product_retailer_id: 'Picks-1' }, { product_retailer_id: 'Picks-2' }]);
      assert.deepEqual(sent.map((m) => m.body.text), [
        'Tap an item to add it to your cart. There is more in the next message, and it all goes in the same cart.',
        'Add these to the same cart, then send the cart here.',
      ]);
      assert.ok(sent.every((m) => !m.header.text.includes('/')));

      sessions.get(PHONE).lang = 'ar';
      await handleInbound({ phone: PHONE, text: 'منيو' });
      const ar = sentMessages(calls).slice(-2).map((m) => m.body.interactive);
      assert.deepEqual(ar.map((m) => m.header.text), ['منيو مدورة', 'ق Drinks و ق IceCream']);
      assert.match(ar[1].body.text, /نفس السلة/);
    }));

  test('WHATSAPP_CATALOG_BUTTON=1 brings back the one "View catalog" button; if WhatsApp refuses it, the product messages follow', () =>
    withDrinksLast(async () => {
      config.whatsapp.catalogButton = true;
      try {
        calls = mockFetch({
          'GET /categories': () => ({ json: liveLike }),
          'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
        });
        sessions.get(PHONE).greeted = true;
        await handleInbound({ phone: PHONE, text: 'menu' });
        const sent = sentMessages(calls);
        assert.equal(sent.length, 1);
        assert.deepEqual(sent[0].body.interactive, {
          type: 'catalog_message',
          body: { text: 'Our full menu with photos 👇\nOpen it, add what you like to your cart, then send the cart here.' },
          action: { name: 'catalog_message', parameters: { thumbnail_product_retailer_id: 'Picks-1' } },
        });

        calls = mockFetch({
          'GET /categories': () => ({ json: liveLike }),
          'POST /12345/messages': (_url, init) =>
            JSON.parse(init.body).interactive?.type === 'catalog_message'
              ? { status: 400, json: { error: { message: 'Catalog message not allowed' } } }
              : { json: { messages: [{ id: 'wamid.1' }] } },
        });
        await handleInbound({ phone: PHONE, text: 'menu' });
        const types = sentMessages(calls).map((m) => m.body.interactive?.type);
        assert.deepEqual(types, ['catalog_message', 'product_list', 'product_list']);
        assert.equal(sentMessages(calls).at(-1).body.interactive.header.text, 'Drinks & IceCream');
      } finally {
        config.whatsapp.catalogButton = false;
      }
    }));

  test('a menu that fits in one product message stays one message with the usual wording', async () => {
    sessions.get(PHONE).greeted = true;
    await handleInbound({ phone: PHONE, text: 'menu' });
    const sent = sentMessages(calls);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.interactive.body.text, 'Browse, tap an item to add it to your cart, then send the cart here.');
  });

  test('"Place order" from the WhatsApp cart becomes the order: details are collected, reviewed and placed', async () => {
    modelTurns.push(
      turn('Thanks! Which sauce for the shawarma, garlic or tahini? And your name, address and how you would like to pay?'),
      turn('Got it.', { add: [{ item: 1, quantity: 2, options: ['1a'] }], customer: { name: 'Sara', area: 'Salmiya', block: '4', street: '5', building: '12', notes: null }, orderType: 'DELIVERY', paymentMethod: 'CASH', action: 'place_order' }),
    );
    await handleInbound({ phone: PHONE, cartOrder: [{ retailerId: 'item-shawarma', quantity: 2 }, { retailerId: 'item-cola', quantity: 4 }, { retailerId: 'discontinued', quantity: 1 }], text: '' });
    const session = sessions.get(PHONE);
    // WhatsApp's cart cannot ask for the shawarma's sauce, which the restaurant requires: it waits for the choice.
    assert.deepEqual(session.cart, [{ menuItemId: 'item-cola', quantity: 4, optionIds: [] }]);
    assert.equal(
      prompts[0].messages.at(-1).content,
      '[Sent a cart from the WhatsApp catalogue: 4 × Cola] [Also wanted, NOT in the cart yet because an option must be chosen first: 2 × Chicken Shawarma. Ask which option they want.]',
    );
    assert.match(prompts[0].messages[0].content, /1\. 4 × Cola/);
    assert.match(sentTexts(calls).at(-1).text, /^Some items in your cart are no longer available and were left out\.\n\nThanks!/);

    await handleInbound({ phone: PHONE, text: 'Garlic. Sara, Salmiya block 4 street 5 building 12, cash' });
    assert.match(sentMessages(calls).at(-1).text, /Please check your order:\n1\. 4 × Cola — 2\.000 KWD\n2\. 2 × Chicken Shawarma \(Garlic\) — 3\.000 KWD/);
    await handleInbound({ phone: PHONE, replyId: confirmId(), text: 'Confirm order' });
    assert.deepEqual(createdOrders[0].items, [
      { menuItemId: 'item-cola', quantity: 4, optionIds: [] },
      { menuItemId: 'item-shawarma', quantity: 2, optionIds: ['opt-garlic'] },
    ]);
    assert.match(sentTexts(calls).at(-1).text, /Order MD-1001 is confirmed\.\n2 × Chicken Shawarma\n4 × Cola/);
  });

  test('a second WhatsApp cart (drinks after the food) adds to the first one instead of replacing it', async () => {
    calls = mockFetch({
      'GET /categories': () => ({ json: liveLike }),
      'GET /settings': () => ({ json: settings }),
      'GET /pickup-locations': () => ({ json: [] }),
      'GET /zones': () => ({ json: [] }),
      'POST /chat/completions': (_url, init) => {
        prompts.push(JSON.parse(init.body));
        return { json: { choices: [{ message: { content: JSON.stringify(modelTurns.shift()) } }] } };
      },
      'POST /12345/messages': () => ({ json: { messages: [{ id: 'wamid.1' }] } }),
    });
    modelTurns.push(turn('Thanks! Your name, and delivery or pickup?'), turn('Got it, drinks added.'));
    // WhatsApp empties its cart once it is sent: the second cart holds only the drinks.
    await handleInbound({ phone: PHONE, cartOrder: [{ retailerId: 'Picks-1', quantity: 2 }, { retailerId: 'Sandwiches-1', quantity: 1 }], text: '' });
    await handleInbound({ phone: PHONE, cartOrder: [{ retailerId: 'Drinks-1', quantity: 2 }, { retailerId: 'Picks-1', quantity: 1 }], text: '' });
    assert.deepEqual(sessions.get(PHONE).cart, [
      { menuItemId: 'Picks-1', quantity: 3, optionIds: [] },
      { menuItemId: 'Sandwiches-1', quantity: 1, optionIds: [] },
      { menuItemId: 'Drinks-1', quantity: 2, optionIds: [] },
    ]);
    assert.equal(prompts[0].messages.at(-1).content, '[Sent a cart from the WhatsApp catalogue: 2 × Item Picks-1, 1 × Item Sandwiches-1]');
    assert.equal(
      prompts[1].messages.at(-1).content,
      '[Sent a cart from the WhatsApp catalogue: 2 × Item Drinks-1, 1 × Item Picks-1 (added to what was already in the cart, which now holds: 3 × Item Picks-1, 1 × Item Sandwiches-1, 2 × Item Drinks-1)]',
    );
    // The agent sees the whole order, so the minimum is checked against all of it.
    assert.match(prompts[1].messages[0].content, /1\. 3 × Item Picks-1[\s\S]*2\. 1 × Item Sandwiches-1[\s\S]*3\. 2 × Item Drinks-1/);

    // After "empty my cart" (or a placed order) the next WhatsApp cart starts a new order.
    sessions.get(PHONE).cart = [];
    modelTurns.push(turn('Thanks!'));
    await handleInbound({ phone: PHONE, cartOrder: [{ retailerId: 'Drinks-1', quantity: 1 }], text: '' });
    assert.deepEqual(sessions.get(PHONE).cart, [{ menuItemId: 'Drinks-1', quantity: 1, optionIds: [] }]);
    assert.equal(prompts[2].messages.at(-1).content, '[Sent a cart from the WhatsApp catalogue: 1 × Item Drinks-1]');
  });

  test('if WhatsApp rejects the catalogue message, the customer gets the menu in the chat instead', async () => {
    let productListCalls = 0;
    calls = mockFetch({
      'GET /categories': () => ({ json: menu }),
      'POST /12345/messages': (_url, init) => {
        if (JSON.parse(init.body).interactive?.type === 'product_list') {
          productListCalls += 1;
          return { status: 400, json: { error: { message: 'Catalog not linked' } } };
        }
        return { json: { messages: [{ id: 'wamid.1' }] } };
      },
    });
    sessions.get(PHONE).greeted = true;
    await handleInbound({ phone: PHONE, text: 'menu' });
    assert.equal(productListCalls, 1);
    const [whole, last] = sentMessages(calls).slice(-2);
    assert.match(whole.text, /\*Mains\*\n• Chicken Shawarma — 1\.500 KWD\n\n\*Drinks\*\n• Cola — 0\.500 KWD/);
    assert.equal(last.body.interactive.type, 'list');
    assert.deepEqual(last.body.interactive.action.sections[0].rows.map((r) => r.id), ['cat:cat-1:0', 'cat:cat-2:0']);
  });

  test('a cart with nothing still on the menu gets a clear answer and no model call', async () => {
    await handleInbound({ phone: PHONE, cartOrder: [{ retailerId: 'discontinued', quantity: 1 }], text: '' });
    assert.match(sentTexts(calls).at(-1).text, /no longer available/);
    assert.equal(prompts.length, 0);
  });
}
