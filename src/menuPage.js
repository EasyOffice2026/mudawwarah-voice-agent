/**
 * The menu as a small web page served by this bot: photos, categories, +/−
 * quantities, each item's options (sauces, extras) and a cart, opened from a button in the WhatsApp chat (in the
 * phone's browser: WhatsApp has no in-app browser on iPhone). "Send order" posts the cart back here, returns the customer to the chat, and the chat
 * carries on. It needs no Meta approval, unlike the catalogue or WhatsApp Flows.
 *
 * Each link is made for one customer and expires, so a cart can only ever reach the chat it was opened from. The
 * link is opaque: the number, the expiry and the link's own id are sealed inside it (AES-256-GCM) with a key that
 * comes from MENU_LINK_SECRET or the WhatsApp app secret, so nothing in the address says whose it is and nothing in
 * it can be changed. Without one of those secrets there is no menu page at all. Prices are never taken from the
 * page: the cart holds item IDs, option IDs and quantities, and Mdawra prices the order.
 */
import crypto from 'crypto';
import { config } from './config.js';
import { optionGroups } from './agent.js';
import { itemIndex } from './menuCopies.js';

const LINK_HOURS = 24;

/** The key the links are sealed with, or null when no secret is set: a built-in default would let anyone make links. */
const linkKey = () => {
  const secret = config.menuPage.secret || config.whatsapp.appSecret;
  return secret ? crypto.createHash('sha256').update(`menu-link:v2:${secret}`).digest() : null;
};

/** The feature is on, the service has a public https address, and there is a secret to seal the links with. */
export const isMenuPageEnabled = () => config.menuPage.enabled && /^https:\/\//.test(config.publicUrl) && Boolean(linkKey());

/** A link token for this phone: opaque and URL-safe. Inside: the number, when it expires, and the link's own id. */
export const createMenuToken = (phone, now = Date.now()) => {
  const key = linkKey();
  if (!key) throw new Error('menu links need MENU_LINK_SECRET or WHATSAPP_APP_SECRET');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const inside = JSON.stringify({ p: String(phone).replace(/\D/g, ''), e: Math.floor(now / 1000) + LINK_HOURS * 3600, i: crypto.randomBytes(6).toString('base64url') });
  const sealed = Buffer.concat([cipher.update(inside, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
};

/** What a token holds ({ phone, id, expires }), or null when it is forged, malformed, expired or no secret is set. */
export const readMenuToken = (token, now = Date.now()) => {
  const key = linkKey();
  if (!key || !/^[A-Za-z0-9_-]{60,400}$/.test(String(token || ''))) return null;
  try {
    const raw = Buffer.from(String(token), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const inside = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    if (!/^\d{6,15}$/.test(String(inside.p)) || !(Number(inside.e) * 1000 >= now)) return null;
    return { phone: String(inside.p), id: String(inside.i), expires: Number(inside.e) * 1000 };
  } catch {
    return null;
  }
};

/** The phone number a token was issued for, or null (see readMenuToken). */
export const verifyMenuToken = (token, now = Date.now()) => readMenuToken(token, now)?.phone || null;

/**
 * The id of one press of "Send order". The page makes one and keeps it until the cart changes, so a second tap or
 * a retry after a lost answer carries the same id and the cart reaches the chat once. A page that sends none gets
 * one made from the cart itself.
 */
export const submissionId = (body) => {
  const given = String(body?.submission || '');
  return /^[A-Za-z0-9_-]{8,64}$/.test(given) ? given : crypto.createHash('sha256').update(JSON.stringify(body?.items ?? null)).digest('hex').slice(0, 32);
};

export const menuPageUrl = (phone) => `${config.publicUrl}/m/${createMenuToken(phone)}`;

const orderable = (categories) =>
  (categories || [])
    .map((category) => ({ ...category, items: (category.items || []).filter((item) => item.isAvailable !== false && !item.isOutOfStock) }))
    .filter((category) => category.items.length);

const lineKey = (line) => `${line.menuItemId}|${[...line.optionIds].sort().join(',')}`;

/**
 * Maps the page's cart ([{ id, qty, opts }]) onto cart lines. Unknown or unavailable items are dropped; options
 * must belong to the item and stay within each group's limit. The same item with different options is two lines.
 * `incomplete` lists items sent without a required choice (an old copy of the page): they are not added, and the
 * chat asks for the choice.
 */
export const cartFromPage = (items, categories) => {
  // A page opened before a copy was hidden may still send the copy's id: it is the dish that is shown now.
  const byId = itemIndex(orderable(categories));
  const lines = [];
  const incomplete = [];
  const taken = new Set();
  for (const entry of Array.isArray(items) ? items : []) {
    const item = byId.get(String(entry?.id));
    const quantity = Math.min(20, Math.round(Number(entry?.qty) || 0));
    if (!item || quantity <= 0) continue;
    const wanted = new Set((Array.isArray(entry?.opts) ? entry.opts : []).map(String));
    const groups = optionGroups(item.options);
    const optionIds = groups.flatMap((group) => group.options.filter((o) => wanted.has(o.id)).slice(0, group.limit).map((o) => o.id));
    const line = { menuItemId: item.id, quantity, optionIds };
    if (groups.some((group) => group.required && !group.options.some((o) => optionIds.includes(o.id)))) {
      if (!incomplete.some((l) => l.menuItemId === item.id)) incomplete.push({ menuItemId: item.id, quantity });
      continue;
    }
    // An exact repeat of an entry is not added twice. A hidden copy of a dish and the dish itself (an old copy of
    // the page can hold both) are one line with both quantities.
    const existing = lines.find((l) => lineKey(l) === lineKey(line));
    const sentAs = `${lineKey(line)}|${String(entry.id)}`;
    if (!existing) lines.push(line);
    else if (!taken.has(sentAs)) existing.quantity = Math.min(20, existing.quantity + quantity);
    taken.add(sentAs);
  }
  return { lines, incomplete };
};

/** What the page needs: categories with items (shown once each), names in both languages, price and photo. */
const pageMenu = (categories) => {
  const shown = new Set();
  return orderable(categories)
    .map((category) => ({
      id: category.id,
      en: category.nameEn,
      ar: category.nameAr || category.nameEn,
      items: category.items
        .filter((item) => !shown.has(item.id) && shown.add(item.id))
        .map((item) => ({
          id: item.id,
          en: item.nameEn,
          ar: item.nameAr || item.nameEn,
          den: item.descriptionEn || '',
          dar: item.descriptionAr || '',
          price: Number(item.price),
          img: item.image?.thumbnailUrl || item.image?.url || '',
          // Sauces, sizes and extras, grouped as on the website: required groups must be chosen before adding.
          groups: optionGroups(item.options).map((group) => ({
            en: group.name || 'Extras',
            ar: group.nameAr || group.name || 'إضافات',
            required: group.required,
            limit: group.limit,
            options: group.options.map((o) => ({ id: o.id, en: o.nameEn, ar: o.nameAr || o.nameEn, price: Number(o.extraPrice) || 0 })),
          })),
        })),
    }))
    .filter((category) => category.items.length);
};

// Text placed straight into the page's HTML (the restaurant's name) can never be read as markup.
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

// JSON inside <script>: escape "<" so a menu name can never close the tag.
const safeJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

/** The page: server-rendered shell with the menu and the customer's current cart embedded as JSON. */
export const renderMenuPage = ({ categories, cart = [], lang = 'en', token, minimumOrder = 0, restaurantName = 'Modawrah' }) => {
  const ar = lang === 'ar';
  const data = {
    lang: ar ? 'ar' : 'en',
    token,
    minimum: Number(minimumOrder) || 0,
    menu: pageMenu(categories),
    // Every line, with its options: "Send order" replaces the chat's cart, so a line left out here would be lost.
    cart: (cart || []).map((l) => ({ id: l.menuItemId, qty: l.quantity, opts: l.optionIds || [] })),
  };
  return `<!doctype html>
<html lang="${data.lang}" dir="${ar ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${ar ? 'منيو مدورة' : `${escapeHtml(restaurantName)} menu`}</title>
<style>
  :root { --brand: #6d0f1f; --brand-soft: #f6e9eb; --text: #1d1d1f; --muted: #6b6b70; --line: #ececef; --bg: #faf8f7; --card: #fff; --ok: #1f7a4d; }
  @media (prefers-color-scheme: dark) {
    :root { --brand: #e0707f; --brand-soft: #3a1c21; --text: #f2f2f4; --muted: #a3a3aa; --line: #2c2c30; --bg: #151517; --card: #1e1e21; --ok: #4cc38a; }
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans Arabic", Tahoma, sans-serif; }
  header { background: var(--brand); color: #fff; padding: 16px 16px 12px; }
  header h1 { margin: 0; font-size: 20px; }
  header p { margin: 2px 0 0; opacity: .85; font-size: 13px; }
  nav { position: sticky; top: 0; z-index: 5; background: var(--bg); border-bottom: 1px solid var(--line); display: flex; gap: 8px; overflow-x: auto; padding: 10px 16px; scrollbar-width: none; }
  nav::-webkit-scrollbar { display: none; }
  nav a { flex: none; padding: 7px 14px; border-radius: 999px; background: var(--card); border: 1px solid var(--line); color: var(--text); text-decoration: none; font-size: 14px; white-space: nowrap; }
  nav a.active { background: var(--brand); border-color: var(--brand); color: #fff; }
  main { padding: 4px 16px 120px; max-width: 720px; margin: 0 auto; }
  h2 { font-size: 17px; margin: 18px 0 10px; scroll-margin-top: 64px; }
  .item { display: flex; gap: 12px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 10px; margin-bottom: 10px; }
  .item img, .item .ph { width: 88px; height: 88px; border-radius: 10px; object-fit: cover; flex: none; background: var(--brand-soft); }
  .info { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .name { font-weight: 600; }
  .alt { color: var(--muted); font-size: 12px; }
  .desc { color: var(--muted); font-size: 13px; margin-top: 2px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .row { display: flex; align-items: center; justify-content: space-between; margin-top: auto; padding-top: 6px; gap: 8px; }
  .price { font-weight: 600; color: var(--brand); }
  .add { border: 0; background: var(--brand); color: #fff; border-radius: 999px; padding: 7px 16px; font: inherit; font-weight: 600; }
  .qty { display: inline-flex; align-items: center; border: 1px solid var(--brand); border-radius: 999px; overflow: hidden; }
  .qty button { border: 0; background: transparent; color: var(--brand); width: 34px; height: 32px; font-size: 20px; line-height: 1; }
  .qty span { min-width: 26px; text-align: center; font-weight: 600; }
  .bar { position: fixed; inset-inline: 0; bottom: 0; padding: 10px 16px calc(10px + env(safe-area-inset-bottom)); background: linear-gradient(to top, var(--bg) 70%, transparent); }
  .bar button { width: 100%; max-width: 688px; display: flex; margin: 0 auto; justify-content: space-between; align-items: center; border: 0; border-radius: 14px; padding: 14px 18px; background: var(--brand); color: #fff; font: inherit; font-weight: 600; font-size: 16px; }
  .bar button:disabled { opacity: .45; }
  .sheet { position: fixed; inset: 0; z-index: 10; display: none; background: rgba(0,0,0,.45); }
  .sheet.open { display: block; }
  .panel { position: absolute; inset-inline: 0; bottom: 0; max-height: 85vh; overflow-y: auto; background: var(--card); border-radius: 18px 18px 0 0; padding: 16px 16px calc(16px + env(safe-area-inset-bottom)); max-width: 720px; margin: 0 auto; }
  .panel h3 { margin: 0 0 12px; font-size: 18px; display: flex; justify-content: space-between; align-items: center; }
  .close { border: 0; background: transparent; color: var(--muted); font-size: 26px; line-height: 1; }
  .line { display: flex; align-items: center; gap: 10px; padding: 10px 0; border-bottom: 1px solid var(--line); }
  .line .n { flex: 1; min-width: 0; }
  .line .t { font-weight: 600; min-width: 84px; text-align: end; }
  .total { display: flex; justify-content: space-between; font-weight: 700; font-size: 17px; margin: 14px 0 4px; }
  .note { color: var(--muted); font-size: 13px; margin: 0 0 12px; }
  .send { width: 100%; border: 0; border-radius: 14px; padding: 15px; background: var(--brand); color: #fff; font: inherit; font-weight: 700; font-size: 16px; }
  .send:disabled { opacity: .5; }
  .done { text-align: center; padding: 48px 20px; }
  .done .tick { width: 64px; height: 64px; border-radius: 50%; background: var(--ok); color: #fff; font-size: 36px; line-height: 64px; margin: 0 auto 16px; }
  .done a { display: inline-block; margin-top: 18px; padding: 13px 22px; border-radius: 14px; background: var(--brand); color: #fff; text-decoration: none; font-weight: 700; }
  .error { color: #c62828; font-size: 14px; margin-top: 8px; text-align: center; }
  /* Amounts read left to right in Arabic too: "+0.250 KWD", never "KWD 0.250+". */
  .price, .op, .t, #sum, #total { direction: ltr; unicode-bidi: isolate; }
  .gh { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin: 16px 0 4px; font-weight: 600; }
  .hint { color: var(--muted); font-size: 12px; font-weight: 400; }
  .opt { width: 100%; display: flex; align-items: center; gap: 10px; padding: 12px 0; border: 0; border-bottom: 1px solid var(--line); background: transparent; color: var(--text); font: inherit; text-align: start; }
  .opt .box { flex: none; width: 20px; height: 20px; border-radius: 6px; border: 2px solid var(--muted); }
  .opt.sel .box { background: var(--brand); border-color: var(--brand); box-shadow: inset 0 0 0 3px var(--card); }
  .opt .on { flex: 1; min-width: 0; }
  .opt .op { color: var(--muted); font-size: 13px; white-space: nowrap; }
  .optfoot { display: flex; align-items: center; gap: 12px; margin-top: 18px; }
  .optfoot .send { flex: 1; }
</style>
</head>
<body>
<header><h1>${ar ? 'مدورة' : escapeHtml(restaurantName)}</h1><p id="sub"></p></header>
<nav id="tabs"></nav>
<main id="menu"></main>
<div class="bar"><button id="open" disabled><span id="count"></span><span id="sum"></span></button></div>
<div class="sheet" id="sheet"><div class="panel">
  <h3><span id="cartTitle"></span><button class="close" id="closeSheet" aria-label="close">×</button></h3>
  <div id="lines"></div>
  <div class="total"><span id="totalLabel"></span><span id="total"></span></div>
  <p class="note" id="note"></p>
  <button class="send" id="send"></button>
  <p class="error" id="error" hidden></p>
</div></div>
<div class="sheet" id="opts"><div class="panel" id="optPanel"></div></div>
<script id="data" type="application/json">${safeJson(data)}</script>
<script>
(() => {
  const D = JSON.parse(document.getElementById('data').textContent);
  const ar = D.lang === 'ar';
  const T = ar
    ? { sub: 'اختر الأصناف والكمية، وبعدين أرسل الطلب', add: 'أضف', cart: 'السلة', items: (n) => n + (n === 1 ? ' صنف' : ' أصناف'), view: 'عرض السلة', total: 'المجموع', send: 'أرسل الطلب للواتساب', sending: 'جاري الإرسال…', empty: 'السلة فاضية', min: (m) => 'الحد الأدنى للطلب ' + m + ' — تقدر تكمل بالواتساب.', note: 'رسوم التوصيل (إن وجدت) تنضاف في الواتساب.', doneTitle: 'وصل طلبك للواتساب ✅', doneText: 'ارجع للمحادثة عشان نكمل: التوصيل أو الاستلام والدفع.', back: 'رجوع للواتساب', fail: 'ما قدرنا نرسل الطلب. تأكد من الإنترنت وجرّب مرة ثانية.', expired: 'انتهت صلاحية الرابط. اكتب "منيو" في الواتساب عشان يوصلك رابط جديد.' }
    : { sub: 'Pick your items and quantities, then send your order', add: 'Add', cart: 'Your cart', items: (n) => n + (n === 1 ? ' item' : ' items'), view: 'View cart', total: 'Total', send: 'Send order to WhatsApp', sending: 'Sending…', empty: 'Your cart is empty', min: (m) => 'Minimum order is ' + m + ' — you can still continue in WhatsApp.', note: 'Any delivery fee is added in WhatsApp.', doneTitle: 'Your order is in the chat ✅', doneText: 'Go back to WhatsApp to finish: delivery or pickup, and payment.', back: 'Back to WhatsApp', fail: 'We could not send your order. Check your connection and try again.', expired: 'This link has expired. Type "menu" in WhatsApp to get a new one.' };
  const X = ar
    ? { required: 'مطلوب', optional: 'اختياري', upTo: (n) => 'حتى ' + n, addToCart: 'أضف للسلة' }
    : { required: 'Required', optional: 'Optional', upTo: (n) => 'Up to ' + n, addToCart: 'Add to cart' };
  const money = (v) => v.toFixed(3) + ' KWD';
  const name = (o) => (ar ? o.ar : o.en);
  const alt = (o) => (ar ? o.en : o.ar !== o.en ? o.ar : '');
  const items = new Map(D.menu.flatMap((c) => c.items.map((i) => [i.id, i])));
  // A cart line is an item with its chosen options: the same item with other options is another line.
  const keyOf = (id, opts) => id + '|' + opts.slice().sort().join(',');
  const cart = new Map();
  // One id per version of the cart: a second tap on "Send order", or a retry, is the same order to the server.
  const newId = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
  let submission = newId();
  D.cart.forEach((l) => { if (items.has(l.id) && l.qty > 0) cart.set(keyOf(l.id, l.opts || []), { id: l.id, qty: l.qty, opts: l.opts || [] }); });
  const optionOf = (i, oid) => { for (const g of i.groups) for (const o of g.options) if (o.id === oid) return o; return null; };
  const unitOf = (l) => { const i = items.get(l.id); return l.opts.reduce((sum, oid) => { const o = optionOf(i, oid); return sum + (o ? o.price : 0); }, i.price); };
  const countOf = (id) => { let n = 0; cart.forEach((l) => { if (l.id === id) n += l.qty; }); return n; };
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  $('sub').textContent = T.sub;
  $('cartTitle').textContent = T.cart;
  $('totalLabel').textContent = T.total;
  $('send').textContent = T.send;

  const stepper = (q, onChange) => {
    const w = el('div', 'qty');
    const minus = el('button', '', '−');
    const plus = el('button', '', '+');
    minus.setAttribute('aria-label', '-');
    plus.setAttribute('aria-label', '+');
    minus.onclick = () => onChange(q - 1);
    plus.onclick = () => onChange(Math.min(20, q + 1));
    w.append(minus, el('span', '', String(q)), plus);
    return w;
  };
  // On a menu card: a plain item gets Add, then − n +. An item with options opens its options each time, since
  // each choice of options is its own line; its quantities are changed in the cart.
  const control = (id) => {
    const box = el('div');
    box.dataset.for = id;
    const i = items.get(id);
    if (i.groups.length) {
      const n = countOf(id);
      const b = el('button', 'add', n ? T.add + ' · ' + n : T.add);
      b.onclick = () => openOptions(i);
      box.append(b);
      return box;
    }
    const key = keyOf(id, []);
    const q = cart.has(key) ? cart.get(key).qty : 0;
    if (!q) {
      const b = el('button', 'add', T.add);
      b.onclick = () => set(key, { id: id, qty: 1, opts: [] });
      box.append(b);
    } else box.append(stepper(q, (next) => set(key, { id: id, qty: next, opts: [] })));
    return box;
  };

  // The options of one item: required groups must be chosen, a group never takes more than its limit (a new pick
  // replaces the oldest), and the button shows what this choice costs.
  function openOptions(i) {
    const picked = [];
    let qty = 1;
    const panel = $('optPanel');
    const close = () => $('opts').classList.remove('open');
    panel.replaceChildren();
    const head = el('h3');
    const x = el('button', 'close', '×');
    x.setAttribute('aria-label', 'close');
    x.onclick = close;
    head.append(el('span', '', name(i)), x);
    panel.append(head);
    const rows = [];
    i.groups.forEach((g) => {
      const gh = el('div', 'gh');
      gh.append(el('span', '', name(g)), el('span', 'hint', g.required ? X.required : g.limit > 1 ? X.upTo(g.limit) : X.optional));
      panel.append(gh);
      g.options.forEach((o) => {
        const row = el('button', 'opt');
        row.type = 'button';
        row.append(el('span', 'box'), el('span', 'on', name(o)), el('span', 'op', o.price ? '+' + money(o.price) : ''));
        row.onclick = () => {
          const at = picked.indexOf(o.id);
          if (at >= 0) picked.splice(at, 1);
          else {
            const inGroup = picked.filter((p) => g.options.some((other) => other.id === p));
            if (inGroup.length >= g.limit) picked.splice(picked.indexOf(inGroup[0]), 1);
            picked.push(o.id);
          }
          paint();
        };
        rows.push([o.id, row]);
        panel.append(row);
      });
    });
    const foot = el('div', 'optfoot');
    const add = el('button', 'send');
    const steps = el('div');
    foot.append(steps, add);
    panel.append(foot);
    function paint() {
      rows.forEach((r) => r[1].classList.toggle('sel', picked.indexOf(r[0]) >= 0));
      const unit = unitOf({ id: i.id, opts: picked });
      add.disabled = i.groups.some((g) => g.required && !g.options.some((o) => picked.indexOf(o.id) >= 0));
      add.textContent = X.addToCart + ' · ' + money(unit * qty);
      steps.replaceChildren(stepper(qty, (next) => { qty = Math.max(1, next); paint(); }));
    }
    add.onclick = () => {
      const key = keyOf(i.id, picked);
      const had = cart.has(key) ? cart.get(key).qty : 0;
      close();
      set(key, { id: i.id, qty: Math.min(20, had + qty), opts: picked.slice() });
    };
    paint();
    $('opts').classList.add('open');
  }
  $('opts').onclick = (e) => { if (e.target.id === 'opts') $('opts').classList.remove('open'); };

  // Menu: tabs + sections, built once; only quantity controls re-render.
  D.menu.forEach((c, index) => {
    const a = el('a', index ? '' : 'active', name(c));
    a.href = '#c' + index;
    $('tabs').append(a);
    const h = el('h2', '', name(c));
    h.id = 'c' + index;
    $('menu').append(h);
    for (const i of c.items) {
      const card = el('div', 'item');
      if (i.img) { const img = el('img'); img.loading = 'lazy'; img.alt = ''; img.src = i.img; card.append(img); } else card.append(el('div', 'ph'));
      const info = el('div', 'info');
      info.append(el('div', 'name', name(i)));
      if (alt(i)) info.append(el('div', 'alt', alt(i)));
      const d = ar ? i.dar || i.den : i.den;
      if (d) info.append(el('div', 'desc', d));
      const row = el('div', 'row');
      row.append(el('span', 'price', money(i.price)), control(i.id));
      info.append(row);
      card.append(info);
      $('menu').append(card);
    }
  });

  // Highlight the tab of the section in view.
  const heads = [...document.querySelectorAll('main h2')];
  const tabs = [...document.querySelectorAll('nav a')];
  addEventListener('scroll', () => {
    let current = 0;
    heads.forEach((h, i) => { if (h.getBoundingClientRect().top < 90) current = i; });
    tabs.forEach((t, i) => t.classList.toggle('active', i === current));
  }, { passive: true });

  const totals = () => {
    let count = 0, sum = 0;
    cart.forEach((l) => { count += l.qty; sum += unitOf(l) * l.qty; });
    return { count, sum };
  };
  function set(key, line) {
    if (line.qty > 0) cart.set(key, line); else cart.delete(key);
    submission = newId();
    document.querySelectorAll('[data-for="' + line.id + '"]').forEach((box) => box.replaceWith(control(line.id)));
    refresh();
  }
  function refresh() {
    const { count, sum } = totals();
    $('open').disabled = !count;
    $('count').textContent = count ? T.view + ' · ' + T.items(count) : T.empty;
    $('sum').textContent = count ? money(sum) : '';
    $('total').textContent = money(sum);
    $('note').textContent = (D.minimum && sum < D.minimum ? T.min(money(D.minimum)) + ' ' : '') + T.note;
    $('send').disabled = !count;
    const lines = $('lines');
    lines.replaceChildren();
    if (!count) lines.append(el('p', 'note', T.empty));
    cart.forEach((l, key) => {
      const i = items.get(l.id);
      const line = el('div', 'line');
      const n = el('div', 'n', name(i));
      const extras = l.opts.map((oid) => optionOf(i, oid)).filter(Boolean).map(name).join(ar ? '، ' : ', ');
      if (extras) n.append(el('div', 'alt', extras));
      line.append(n, stepper(l.qty, (next) => set(key, { id: l.id, qty: next, opts: l.opts })), el('div', 't', money(unitOf(l) * l.qty)));
      lines.append(line);
    });
    if (!count) $('sheet').classList.remove('open');
  }
  $('open').onclick = () => $('sheet').classList.add('open');
  $('closeSheet').onclick = () => $('sheet').classList.remove('open');
  $('sheet').onclick = (e) => { if (e.target.id === 'sheet') $('sheet').classList.remove('open'); };

  $('send').onclick = async () => {
    const button = $('send');
    button.disabled = true;
    button.textContent = T.sending;
    $('error').hidden = true;
    try {
      const res = await fetch(location.pathname.replace(/\\/$/, '') + '/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submission, items: Array.from(cart.values()).map((l) => ({ id: l.id, qty: l.qty, opts: l.opts })) }),
      });
      if (res.status === 403) throw new Error(T.expired);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(T.fail);
      const done = el('div', 'done');
      done.append(el('div', 'tick', '✓'), el('h2', '', T.doneTitle), el('p', '', T.doneText));
      if (body.whatsapp) { const a = el('a', '', T.back); a.href = body.whatsapp; done.append(a); }
      document.body.replaceChildren(done);
      scrollTo(0, 0);
      // Links open in the phone's browser, not inside WhatsApp: go straight back to the chat.
      if (body.whatsapp) setTimeout(() => { location.href = body.whatsapp; }, 1200);
    } catch (error) {
      $('error').textContent = error.message || T.fail;
      $('error').hidden = false;
      button.disabled = false;
      button.textContent = T.send;
    }
  };
  refresh();
})();
</script>
</body>
</html>`;
};
