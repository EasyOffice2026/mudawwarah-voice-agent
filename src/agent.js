/**
 * The sales agent: turns the live menu, the customer's cart and their latest
 * message into a strict JSON decision. The model only refers to menu items by
 * catalogue number and options by code, so it can never invent an item or a
 * price — everything it returns is validated against the catalogue here.
 */

import { config } from './config.js';
import { matchZone } from './branches.js';
import { blockKey, hasBlockFees } from './pricing.js';
import { wordsOf, sameWord, arabicForms } from './words.js';

/**
 * The 8 digits of a Kuwait mobile number, or null. The website takes orders for Kuwait numbers only (8 digits
 * starting with 9, 6, 5 or 4, with or without 965 in front); Arabic digits are read as digits.
 */
export const kuwaitMobile = (value) => {
  const digits = String(value ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\D/g, '')
    .replace(/^(00)?965(?=\d{8}$)/, '');
  return /^[4569]\d{7}$/.test(digits) ? digits : null;
};

/**
 * "1.500 KWD", or in Arabic "1.500 د.ك" (no Latin word among Arabic text and numbers: see rtl.js). A no-break space
 * between them, so a narrow WhatsApp bubble never wraps the currency onto the next line away from its amount.
 */
export const money = (value, lang = 'en') => `${Number(value).toFixed(3)}\u00A0${lang === 'ar' ? 'د.ك' : 'KWD'}`;
/** The model's own text (its prompt and the catalogue) with plain spaces: the no-break space is for the phone only. */
const plain = (text) => text.replace(/\u00A0/g, ' ');
/** An item with its quantity: "2 × Falafel", and in Arabic the name first, "فلافل × 2", read right to left. */
export const itemLine = (quantity, label, lang = 'en') => (lang === 'ar' ? `${label} × ${quantity}` : `${quantity} × ${label}`);
const round3 = (value) => Number(Number(value).toFixed(3));

export const ACTIONS = ['none', 'show_cart', 'place_order', 'clear_cart', 'order_status', 'human', 'show_menu', 'browse_menu', 'payment_link', 'complaint', 'branch_location', 'delivery_areas', 'order_again', 'show_total', 'cancel_order'];
/** A complaint stays open this long after its last message: more about it goes into the same ticket (flow.js). */
export const OPEN_COMPLAINT_MS = 12 * 3600 * 1000;
export const ADDRESS_FIELDS = ['area', 'block', 'street', 'building'];

const nullableString = { type: ['string', 'null'] };

export const RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['lang', 'reply', 'add', 'quote', 'remove', 'photos', 'customer', 'orderType', 'pickupBranch', 'locationBranch', 'paymentMethod', 'promoCode', 'requestedTime', 'action', 'complaint', 'newProblem'],
  properties: {
    lang: { type: 'string', enum: ['en', 'ar'], description: 'Language the customer is using.' },
    reply: { type: 'string', description: 'What to say to the customer, in their language. Plain spoken text, 1-3 sentences.' },
    add: {
      type: 'array',
      description: 'Items to add to the cart now. Only when clearly requested and every REQUIRED option is known.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['item', 'quantity', 'options'],
        properties: {
          item: { type: 'integer', description: 'Catalogue number.' },
          quantity: { type: 'integer', description: 'TOTAL quantity wanted of this item with these options. Repeating an item already in the cart updates its quantity; 0 takes it off.' },
          options: { type: 'array', items: { type: 'string' }, description: 'Option codes like "3a".' },
        },
      },
    },
    quote: {
      type: 'array',
      description: 'Items whose price the customer asks about in this message ("how much is 20 falafel", "بكم الشاورما"), with the quantity they said (1 when none). Never also in "add". The system states the price and the sum right after your reply.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['item', 'quantity', 'options'],
        properties: {
          item: { type: 'integer', description: 'Catalogue number.' },
          quantity: { type: 'integer' },
          options: { type: 'array', items: { type: 'string' }, description: 'Option codes they named, like "3a".' },
        },
      },
    },
    remove: { type: 'array', items: { type: 'integer' }, description: 'Cart line numbers to remove.' },
    photos: {
      type: 'array',
      items: { type: 'integer' },
      description: 'Catalogue numbers whose photo to send with this reply (at most 3). Empty unless the customer wants to see items.',
    },
    customer: {
      type: 'object',
      description: 'Newly learned details only; null for anything not mentioned in this message.',
      additionalProperties: false,
      required: ['name', 'phone', 'area', 'block', 'street', 'building', 'notes'],
      properties: {
        name: nullableString,
        phone: { ...nullableString, description: 'A Kuwait mobile number the customer gave for this order (8 digits); null otherwise. Never their WhatsApp number unless they say it.' },
        area: nullableString,
        block: nullableString,
        street: nullableString,
        building: nullableString,
        notes: { ...nullableString, description: 'Directions for the driver or special requests. This REPLACES the notes in ORDER DRAFT: when they add to earlier notes, give the earlier and the new ones together; null when nothing about notes was said.' },
      },
    },
    orderType: { type: ['string', 'null'], enum: ['DELIVERY', 'PICKUP', null] },
    paymentMethod: {
      type: ['string', 'null'],
      enum: ['CASH', 'CARD', 'ONLINE', null],
      description: 'CASH = cash on delivery, CARD = card machine on delivery, ONLINE = pay now through a link (KNET, card or Apple Pay, as the restaurant offers).',
    },
    pickupBranch: {
      type: ['integer', 'null'],
      description: 'Branch number from PICKUP BRANCHES when the customer chose where to collect the order in this message; null otherwise.',
    },
    locationBranch: {
      type: ['integer', 'null'],
      description: 'With action "branch_location": the number from PICKUP BRANCHES of the branch whose location, map or pin they asked for; null for all branches or any other action. Never changes the order.',
    },
    promoCode: {
      type: ['string', 'null'],
      description: 'A promo, discount or voucher code the customer gave in this message (the code from OFFERS when it matches one, else as they said it); the word REMOVE when they ask to take their code off; null otherwise.',
    },
    requestedTime: {
      type: ['string', 'null'],
      description: 'When the customer asks for the order at a later time in this message ("at 5", "الساعة 9 بالليل", "tomorrow at 1pm"): that time as HH:MM on a 24-hour clock, Kuwait time; the word NOW when they take back an earlier time ("as soon as possible"); null otherwise.',
    },
    action: { type: 'string', enum: ACTIONS },
    complaint: {
      type: ['string', 'null'],
      description: 'With action "complaint": the problem as the customer described it, in their words; null if they have not described it yet.',
    },
    newProblem: {
      type: ['boolean', 'null'],
      description: 'With action "complaint" while ORDER DRAFT lists an "open complaint": true only when this message is about a DIFFERENT problem from that one; false when it adds to it, repeats it or follows it up. null otherwise.',
    },
  },
};

/**
 * An item's options in their groups, the way the website's own item sheet reads them: a group is required when any
 * of its options is, and takes as many picks as the largest "maxSelect" among them (one when none is set).
 */
export const optionGroups = (options) => {
  const groups = new Map();
  for (const option of options || []) {
    if (!groups.has(option.groupEn)) groups.set(option.groupEn, { name: option.groupEn, nameAr: option.groupAr || null, required: false, limit: 1, options: [] });
    const group = groups.get(option.groupEn);
    group.required = group.required || Boolean(option.isRequired);
    group.limit = Math.max(group.limit, Math.round(Number(option.maxSelect)) || 1);
    group.options.push(option);
  }
  return [...groups.values()];
};

const optionCode = (itemNo, index) => `${itemNo}${String.fromCharCode(97 + index)}`;

/** Numbered catalogue built from the Mdawra `/categories` response. */
export const buildCatalogue = (categories) => {
  const items = [];
  const lines = [];
  let no = 0;
  for (const category of categories || []) {
    const available = (category.items || []).filter((item) => item.isAvailable !== false && !item.isOutOfStock);
    if (!available.length) continue;
    lines.push(`## ${category.nameEn}${category.nameAr ? ` / ${category.nameAr}` : ''}`);
    for (const item of available) {
      no += 1;
      const options = (item.options || []).map((option, index) => ({ ...option, code: optionCode(no, index) }));
      items.push({ no, item, options });
      const flags = [item.isFeatured && 'popular', item.isTopRated && 'top rated'].filter(Boolean).join(', ');
      let line = `[${no}] ${item.nameEn}${item.nameAr ? ` / ${item.nameAr}` : ''} — ${money(item.price)}${flags ? ` (${flags})` : ''}`;
      if (item.descriptionEn) line += `\n    ${item.descriptionEn}`;
      for (const group of optionGroups(options)) {
        const choices = group.options
          .map((o) => `${o.code}=${o.nameEn}${o.nameAr ? `/${o.nameAr}` : ''}${Number(o.extraPrice) > 0 ? ` +${money(o.extraPrice)}` : ''}`)
          .join(', ');
        line += `\n    ${group.required ? 'REQUIRED' : 'optional'} ${group.name}${group.nameAr ? ` / ${group.nameAr}` : ''}${group.limit > 1 ? ` (up to ${group.limit})` : ''}: ${choices}`;
      }
      lines.push(line);
    }
  }
  return { items, text: plain(lines.join('\n')) };
};

export const priceCart = (cart, catalogue) => {
  const lines = [];
  for (const line of cart || []) {
    const entry = catalogue.items.find((c) => c.item.id === line.menuItemId);
    if (!entry) continue;
    const options = (line.optionIds || []).map((id) => entry.options.find((o) => o.id === id)).filter(Boolean);
    const unit = round3(Number(entry.item.price) + options.reduce((sum, o) => sum + Number(o.extraPrice || 0), 0));
    lines.push({ line, entry, options, unit, total: round3(unit * line.quantity) });
  }
  return { lines, subtotal: round3(lines.reduce((sum, l) => sum + l.total, 0)) };
};

export const describeCart = (cart, catalogue, lang = 'en') => {
  const { lines, subtotal } = priceCart(cart, catalogue);
  if (!lines.length) return lang === 'ar' ? 'السلة فارغة' : '(empty)';
  const name = (o) => (lang === 'ar' && o.nameAr ? o.nameAr : o.nameEn);
  return `${lines
    .map((l, index) => `${index + 1}. ${itemLine(l.line.quantity, `${name(l.entry.item)}${l.options.length ? ` (${l.options.map(name).join(lang === 'ar' ? '، ' : ', ')})` : ''}`, lang)} — ${money(l.total, lang)}`)
    .join('\n')}\n${lang === 'ar' ? 'المجموع' : 'Subtotal'}: ${money(subtotal, lang)}`;
};

const STREET_WORD = /^(?:street|st\.?|road|rd\.?|avenue|ave\.?|lane|شارع|طريق|جادة)(?:\s|$)/i;
/** A delivery address from the parts that are known. A street read from a map ("Road 5") keeps its own word. */
export const addressLine = (c = {}, lang = 'en') => {
  const ar = lang === 'ar';
  const street = String(c.street || '').trim();
  return [
    c.area && (ar ? `منطقة ${c.area}` : `Area ${c.area}`),
    c.block && (ar ? `قطعة ${c.block}` : `Block ${c.block}`),
    street && (STREET_WORD.test(street) ? street : ar ? `شارع ${street}` : `Street ${street}`),
    c.building && (ar ? `مبنى ${c.building}` : `Building ${c.building}`),
  ]
    .filter(Boolean)
    .join(ar ? '، ' : ', ');
};

/**
 * The cart in one line with its subtotal, both worked out from the cart itself. This is what the customer is told
 * after every change to the cart: the model's own sums were wrong now and then (1.300 for a cart of 1.100).
 */
export const cartLine = (cart, catalogue, lang = 'en') => {
  const { lines, subtotal } = priceCart(cart, catalogue);
  if (!lines.length) return null;
  const name = (o) => (lang === 'ar' && o.nameAr ? o.nameAr : o.nameEn);
  const items = lines
    .map((l) => itemLine(l.line.quantity, `${name(l.entry.item)}${l.options.length ? ` (${l.options.map(name).join(lang === 'ar' ? '، ' : ', ')})` : ''}`, lang))
    .join(lang === 'ar' ? '، ' : ', ');
  return lang === 'ar' ? `بسلتك الحين: ${items}\nالمجموع: ${money(subtotal, 'ar')}` : `In your cart now: ${items}\nSubtotal: ${money(subtotal)}`;
};

const TOTAL_WORD = /\b(?:sub-?total|total|sum)\b|مجموع|[إا]جمالي|الحساب|حسابك/i;
const AMOUNT = /[\d٠-٩]|\b(?:dinars?|kwd|kd|fils)\b|دينار|دنانير|فلس/i;
/**
 * The model's reply without the sentences in which it states a subtotal or a total. It is told not to, and the
 * system states the real amount; a sentence that still names one ("Your subtotal is 1.300 KWD.") never reaches
 * the customer. Returns { text, removed }.
 */
const withoutSentences = (reply, drop) => {
  const original = String(reply || '');
  const sentences = original.split(/(?<=[.!?؟])\s+/);
  const kept = sentences.filter((sentence) => !drop(sentence));
  return kept.length === sentences.length ? { text: original, removed: false } : { text: kept.join(' ').trim(), removed: true };
};

export const withoutTotals = (reply) => withoutSentences(reply, (sentence) => TOTAL_WORD.test(sentence) && AMOUNT.test(sentence));

const KUWAIT_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** The day and time in Kuwait (UTC+3), for the prompt: "Tuesday 16:05". */
export const kuwaitNow = (now = new Date()) => {
  const local = new Date(now.getTime() + 3 * 3600 * 1000);
  return `${KUWAIT_DAYS[local.getUTCDay()]} ${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
};

/** "How much is 20 falafel", "what's the price", "بكم الشاورما", "كم سعر", "كم يكلف": a question about a price. */
export const asksPrice = (text) =>
  /\b(?:how much|price|prices|cost|costs|priced)\b|بكم|بچم|كم\s+(?:سعر|حق|يكلف|تكلف|قيمة|ثمن)|كم\s+(?:ال)?(?:سعر|حقه|حقها)|(?:^|\s)(?:ال)?سعر|شكثر|بكثر/i.test(String(text || ''));

/** "What's the total", "total with delivery", "how much altogether", "كم الحساب", "كم المجموع": a question about the total. */
export const asksTotal = (text) =>
  /\b(?:total|altogether|in all|grand total|how much (?:is|will) (?:it|that|everything|my order|the order)(?: (?:be|come to|cost))?)\b|كم\s+(?:ال)?(?:حساب|مجموع|اجمالي|إجمالي|المبلغ)|(?:ال)?(?:مجموع|اجمالي|إجمالي)\s+(?:مع|بال)\s*التوصيل|الحساب\s+(?:مع|كامل|كله)|كم\s+يصير|كم\s+صار/i.test(String(text || ''));

const ARABIC_DIGITS = /[٠-٩]/g;
// An amount of money in a sentence: a number with a currency word next to it, or a price written with three
// decimals ("1.500"). Plain numbers (quantities, blocks, times) are not amounts.
const MONEY = /(\d+(?:[.,٫]\d{1,3})?)\s*(kwd|kd|k\.d\.?|dinars?|fils|د\.ك|دينار|دنانير|فلس)|(?:kwd|kd)\s*(\d+(?:[.,٫]\d{1,3})?)|\b(\d+[.,٫]\d{3})\b/gi;
/** The amounts of money a sentence states, in KWD (250 fils = 0.250). */
export const amountsIn = (sentence) => {
  const text = String(sentence || '').replace(ARABIC_DIGITS, (d) => String(d.charCodeAt(0) - 0x0660));
  const found = [];
  for (const match of text.matchAll(MONEY)) {
    const raw = (match[1] || match[3] || match[4] || '').replace(/[,٫]/, '.');
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    found.push(/fils|فلس/i.test(match[2] || '') ? value / 1000 : value);
  }
  return found;
};

/** An item's price alone and with each of its options (`each`), and each option's own extra price (`extras`). */
const unitsOf = (entries) => {
  const each = [];
  const extras = [];
  for (const { item, options } of entries) {
    const price = Number(item.price);
    if (!Number.isFinite(price)) continue;
    each.push(round3(price));
    for (const option of options || []) {
      const more = Number(option.extraPrice || 0);
      if (!Number.isFinite(more) || more <= 0) continue;
      extras.push(round3(more));
      each.push(round3(price + more));
    }
  }
  return { each, extras };
};

/**
 * The amounts a sentence of the model's may state. A sentence that names items: their prices (alone or with an
 * option) times 1 to 100, an option's extra price, and the order's own figures (`order`: the cart's subtotal and
 * total, the delivery fee). One that names none: any item's price once, and also the restaurant's terms (`terms`:
 * fees, minimums, promo values).
 */
export const knownAmounts = (catalogue, { order = [], terms = [] } = {}, named = null) => {
  const { each, extras } = unitsOf(named?.length ? named : catalogue?.items || []);
  const figures = named?.length ? order : [...order, ...terms];
  const all = new Set([...figures, ...extras].map(Number).filter(Number.isFinite).map(round3));
  for (const unit of each) for (let k = 1; k <= (named?.length ? 100 : 1); k += 1) all.add(round3(unit * k));
  return [...all];
};

/** The catalogue items a sentence names (at most `limit`), for the price line put in place of a wrong one. */
export const itemsNamedIn = (sentence, catalogue, limit = 3) => {
  const said = saidWords(sentence);
  return (catalogue?.items || []).filter((entry) => names(said, entry.item)).slice(0, limit);
};

/**
 * The model's reply without the sentences that state an amount the menu and the order do not give: a wrong price
 * ("falafel is 0.250" for 0.300) or a sum of its own ("20 would be 5.000"). Returns { text, removed, dropped } with
 * the sentences taken out, so the caller can put the system's own figures in their place.
 */
export const withoutWrongPrices = (reply, catalogue, figures = {}) => {
  const dropped = [];
  const result = withoutSentences(reply, (sentence) => {
    const amounts = amountsIn(sentence);
    if (!amounts.length) return false;
    const allowed = knownAmounts(catalogue, figures, itemsNamedIn(sentence, catalogue, Infinity));
    const wrong = amounts.some((amount) => !allowed.some((value) => Math.abs(value - amount) <= 0.0005));
    if (wrong) dropped.push(sentence);
    return wrong;
  });
  return { ...result, dropped };
};

// Questions for what is already known: the model asked a customer for the area twice. Only a question (a sentence
// with a question mark) is taken out; "Delivery to Salmiya is 0.750" stays.
const ASKS = {
  area: /\b(?:which|what(?:'s| is)?(?: your)?|your)\s+(?:area|location|neighbou?rhood)\b|منطقتك|أي منطقة|اي منطقة|وين منطقتك|المنطقة\s*[؟?]|في أي منطقة|بأي منطقة/i,
  block: /\bblock\b|قطعة|القطعة/i,
  street: /\bstreet\b|شارع|الشارع/i,
  building: /\b(?:building|house|home)\s*(?:number|no\.?)?\b|رقم\s+(?:البيت|المنزل|البناية|العمارة)|المنزل|البيت/i,
  name: /\byour name\b|اسمك|الاسم/i,
  orderType: /\b(?:delivery or pickup|pickup or delivery|deliver(?:ed)? or (?:pick|collect))\b|توصيل\s+(?:ولا|أو|او)\s+(?:استلام|تستلم)|(?:استلام|تستلم)\s+(?:ولا|أو|او)\s+توصيل/i,
  branch: /\bwhich branch\b|أي فرع|اي فرع|من أي فرع|من اي فرع/i,
  problem: /\b(?:what (?:went wrong|happened|is the problem|was the problem|seems to be the problem)|describe (?:the|your) (?:problem|issue)|tell me (?:more )?about the (?:problem|issue))\b|شنو\s+(?:المشكلة|المشكله|صار)|شصار|وش\s+(?:المشكلة|صار)|وصف\s+(?:لي\s+)?المشكلة|اشرح\s+(?:لي\s+)?المشكلة/i,
};
/**
 * The model's reply without the questions that ask for something this chat already knows: `known` is a list of
 * 'area', 'block', 'street', 'building', 'name', 'orderType', 'branch', 'problem'. Returns { text, removed }.
 */
export const withoutKnownAsks = (reply, known) =>
  withoutSentences(reply, (sentence) => /[?؟]/.test(sentence) && known.some((field) => ASKS[field]?.test(sentence)));

/**
 * What items cost: one line each, the quantity times today's price ("20 × Falafel: 20 × 0.250 KWD = 5.000 KWD";
 * in Arabic the name first, "فلافل × 20 = 5.000 د.ك (سعر الحبة 0.250 د.ك)"), and their sum when there are
 * several. `lines` are { entry, quantity, options } with the chosen options.
 */
/**
 * The model's reply without its sentences that give a price of the items the system quotes in its own line (`nos`,
 * their catalogue numbers): the price is said once, by the system ("Cola: 0.500 KWD"), not twice. A sentence that
 * also prices an item not in the quote stays.
 */
export const withoutQuotedPrices = (reply, catalogue, nos) =>
  withoutSentences(reply, (sentence) => {
    if (!nos?.length || !amountsIn(sentence).length) return false;
    const named = itemsNamedIn(sentence, catalogue, Infinity);
    return named.length > 0 && named.every((entry) => nos.includes(entry.no));
  });

export const quoteText = (lines, lang = 'en') => {
  const name = (o) => (lang === 'ar' && o.nameAr ? o.nameAr : o.nameEn);
  let sum = 0;
  const rows = lines.map(({ entry, quantity, options = [] }) => {
    const unit = round3(Number(entry.item.price) + options.reduce((total, o) => total + Number(o.extraPrice || 0), 0));
    const total = round3(unit * quantity);
    sum = round3(sum + total);
    const label = `${name(entry.item)}${options.length ? ` (${options.map(name).join(lang === 'ar' ? '، ' : ', ')})` : ''}`;
    if (lang === 'ar') return quantity > 1 ? `${label} × ${quantity} = ${money(total, 'ar')} (سعر الحبة ${money(unit, 'ar')})` : `${label}: ${money(unit, 'ar')}`;
    return quantity > 1 ? `${quantity} × ${label}: ${quantity} × ${money(unit)} = ${money(total)}` : `${label}: ${money(unit)}`;
  });
  if (lines.length > 1) rows.push(lang === 'ar' ? `المجموع: ${money(sum, 'ar')}` : `Together: ${money(sum)}`);
  return { text: rows.join('\n'), sum };
};

// "We will call you", "our team will get back to you", "بنتصل عليك", "بيردون عليك": promises only staff can keep.
const STAFF_PROMISE = [
  /\b(?:call|ring|phone|contact|text|message|reach|email)\s+you\b/i,
  /\b(?:get|come)\s+back\s+to\s+you\b|\breach\s+out\b|\bbe\s+in\s+touch\b|\bcall\s*back\b/i,
  /\b(?:team|staff|manager|someone|somebody|colleague|they)\b[^.!?]{0,40}\b(?:will|['’]ll|is going to|are going to|shall)\b[^.!?]{0,30}\b(?:call|contact|reply|respond|answer|reach|message|text|sort|fix|refund|look into|check)/i,
  /(?:بنتصل|بيتصل|راح\s*(?:ن|ي)تصل|(?:ن|ي)تصل(?:ون)?\s+(?:عليك|فيك)|يكلمونك|بيكلمك|بنكلمك|(?:ن|ي|بن|بي)تواصل(?:ون)?\s+معك|(?:بي|راح\s*ي)ردون?\s+عليك|(?:ن|ي)رجع(?:ون)?\s+لك|(?:ن|ي)رد(?:ون)?\s+عليك\s+(?:بعدين|قريب)|الفريق\s+(?:بي|راح\s*ي)\S+)/,
];
/**
 * The model's reply without the sentences in which it promises something for the staff (a call, a reply, help).
 * Only the system tells a customer what the team will do, from what really happened ("talk to our team").
 */
export const withoutStaffPromises = (reply) => withoutSentences(reply, (sentence) => STAFF_PROMISE.some((p) => p.test(sentence)));

// A sentence about the future of an order "once it is paid" or "when it is ready" describes how things work, not
// where this order is: it stays.
const CONDITIONAL = /\b(?:when|once|as soon as|after|if|until|whenever)\b|(?:لما|أول ما|اول ما|بعد ما|إذا|اذا|لو|متى ما)/i;
const ORDER_CLAIM = [
  /\b(?:your|the|this)\s+order\b[^.!?]{0,40}?\b(?:is|was|has been|have been|['’]s|will be)\s+(?:now\s+|already\s+|just\s+)?(?:confirmed|accepted|placed|received|being prepared|in preparation|prepared|ready(?!\s+to\b)|on (?:its|the) way|out for delivery|delivered|dispatched|paid|cancell?ed|with the kitchen|in the kitchen)/i,
  /\b(?:payment|paid)\b[^.!?]{0,30}\b(?:received|confirmed|successful|went through|complete|completed|failed|pending)\b/i,
  /\byou(?:['’]ve| have)?\s+(?:already\s+)?paid\b/i,
  /طلبك[^.!?؟]{0,30}(?:تأكد|مؤكد|انأكد|جاهز|بالطريق|في الطريق|طلع|قيد التجهيز|يتجهز|ينجهز|انلغى|ملغي|توصل|وصل(?!ني|تني)|عند المطبخ|بالمطبخ|انستلم|مستلم|مدفوع|انسجل|تسجل)/,
  /(?:تم|وصل|استلمنا|انستلم)\s+(?:الدفع|المبلغ)|الدفع\s+(?:تم|وصل|ناجح|نجح|ما\s+تم)|دفعت\b/,
];
/**
 * The model's reply without the sentences in which it states an order's status or payment in its own words. Only
 * the live answer from the website (the "order_status" action) says where an order is.
 */
export const withoutOrderClaims = (reply) => withoutSentences(reply, (sentence) => !CONDITIONAL.test(sentence) && ORDER_CLAIM.some((p) => p.test(sentence)));

// "I've cancelled it", "it has been cancelled", "تم إلغاء طلبك", "لغيت الطلب": only the cancel_order action cancels,
// from the website's own answer. "Do you want me to cancel it?" is not a claim and stays.
const CANCEL_CLAIM = [
  /\b(?:i|we)(?:['’]ve| have| had)?\s+(?:now\s+|just\s+|already\s+|gone ahead and\s+)?cancell?ed\b/i,
  /\b(?:has|have|had|is|was|got|been|now)\s+(?:been\s+|now\s+|already\s+|successfully\s+)*cancell?ed\b/i,
  /\bcancell?ation\b[^.!?]{0,30}\b(?:done|complete|completed|confirmed|processed|successful)\b/i,
  /\b(?:i|we)(?:['’]ll| will)\s+(?:refund|cancel)\b/i,
  /(?:تم|راح)\s+(?:ال)?(?:إلغاء|الغاء|إلغائه|الغائه|كنسلة)|(?:ألغيت|الغيت|لغيت|ألغينا|الغينا|لغينا|كنسلت|كنسلنا)|(?:انلغى|انلغا|اتلغى|ملغي|ملغى)|(?:بنلغي|راح\s+نلغي|راح\s+ألغي|راح\s+الغي)/,
];
/**
 * The model's reply without the sentences in which it says an order was or will be cancelled (or refunded). A
 * customer told "cancelled" by the model would have a live order still on its way.
 */
export const withoutCancelClaims = (reply) => withoutSentences(reply, (sentence) => CANCEL_CLAIM.some((p) => p.test(sentence)));

// What makes a message a complaint and not a plain question: something went wrong.
const COMPLAINT_WORDS =
  /\b(?:late|delay(?:ed)?|still (?:not|no|waiting)|not (?:arrived|here|come|received)|(?:hasn['’]?t|has not|didn['’]?t|did not|never) (?:arrive|arrived|come|came|get|got|receive|received)|cold|wrong|missing|forgot|rude|bad|terrible|awful|horrible|disgusting|spill(?:ed|t)?|burn(?:t|ed)|raw|sick|problem|issue|complain(?:t)?|refund|angry|disappointed|unacceptable|waiting (?:for )?(?:an|over|more than|\d+))\b|تأخر|تاخر|متأخر|متاخر|بارد|غلط|خطأ|خطا|ناقص|نسيتو|نسيتوا|نسيتون|مشكلة|مشكله|شكوى|شكوي|سيء|سيئ|زفت|محروق|استرجاع|ما\s*وصل|ماوصل|للحين|لين\s+الحين|ما\s*جا|ماجا|معفن|خايس/i;
const HOURS_QUESTION =
  /\b(?:opening hours|working hours|what time (?:do|does|are|is) (?:you|it|the \w+) (?:open|close)|when (?:do|does|are|will) (?:you|it|the \w+) (?:open|close)|are you (?:open|closed)|open (?:now|today|tomorrow)|hours)\b|متى\s+(?:تفتحون|تفتح|تسكرون|تسكر|تقفلون|يفتح)|الدوام|ساعات\s+(?:العمل|الدوام)|مفتوحين|فاتحين|تفتحون\s+الحين/i;
const STATUS_QUESTION =
  /\b(?:where(?:['’]s| is)\s+(?:my|the)\s+order|order status|status of (?:my|the) order|track(?:ing)? (?:my|the)? ?order|when will (?:my|the) order (?:arrive|come|be ready)|how long (?:for|until|till) (?:my|the) order)\b|وين\s+(?:طلبي|الطلب)|متى\s+(?:يوصل|بيوصل|راح\s+يوصل)\s*(?:طلبي|الطلب)?|حالة\s+(?:طلبي|الطلب)|تتبع\s+(?:طلبي|الطلب)/i;
export const asksHours = (text) => HOURS_QUESTION.test(String(text || ''));
export const asksStatus = (text) => STATUS_QUESTION.test(String(text || ''));
/**
 * A plain question about a price, the total, the opening hours or where the order is, with nothing in it saying
 * something went wrong. Such a message never becomes a complaint ticket, whatever the model made of it.
 */
export const plainQuestion = (text) => {
  const said = String(text || '');
  return !COMPLAINT_WORDS.test(said) && (asksPrice(said) || asksTotal(said) || asksHours(said) || asksStatus(said));
};

/** Whether a reply says we do not deliver somewhere. Only used to ask the model again; it decides nothing. */
export const deniesDelivery = (reply) =>
  /\b(?:do not|don['’]?t|cannot|can['’]?t|unable to|not able to|no longer)\s+(?:\w+\s+){0,2}deliver|\b(?:outside|not (?:in|within|part of|covered|among))\b.{0,30}\b(?:deliver|area|zone)|\bno delivery\b/i.test(String(reply || '')) ||
  /(?:ما|لا|مو)\s+(?:نقدر\s+)?(?:نوصل|نوصّل|يوصل|نغطي)|خارج\s+(?:منطق|نطاق|مناطق)|ما\s+(?:عندنا|في|فيه|يوجد)\s+توصيل/.test(String(reply || ''));

/**
 * How a customer may pay. `viaWebsite` is for a restaurant paid through its website's payment page: the website
 * refuses any method the restaurant has not switched on, so cash is offered only where the restaurant takes cash,
 * and with online payment on, a card means the payment page too (there is no card machine choice beside it).
 * The list can be empty: a restaurant that takes online payment only, while its payment page is off.
 */
export const allowedPaymentMethods = (settings, onlinePayment = false, viaWebsite = false) => {
  const configured = String(settings.paymentMethods || '').split(',').map((m) => m.trim().toUpperCase());
  if (viaWebsite) {
    const onDelivery = (onlinePayment ? ['CASH'] : ['CASH', 'CARD']).filter((m) => configured.includes(m));
    return onlinePayment ? ['ONLINE', ...onDelivery] : onDelivery;
  }
  const methods = ['CASH', 'CARD'].filter((m) => m === 'CASH' || configured.includes(m));
  if (onlinePayment) methods.unshift('ONLINE');
  return methods;
};

// The ways the payment page offers (payment.js `onlineWays`); Apple Pay shows only on an Apple device that can use it.
const WAY_LABELS = { KNET: 'KNET', CARD: 'card', APPLE_PAY: 'Apple Pay (on iPhone, iPad or Mac)' };
const paymentLabels = (ways = ['KNET', 'CARD']) => ({
  ONLINE: `pay now through a secure link by ${ways.map((w) => WAY_LABELS[w] || w).join(' or ')}`,
  CASH: 'cash on delivery',
  CARD: 'card machine on delivery',
});

/**
 * What still has to be collected before the order can be placed. Pickup needs a branch when the restaurant has
 * branches; delivery needs an area inside one of the delivery zones when the restaurant has zones.
 */
export const missingForOrder = (session, settings, branches = [], zones = []) => {
  const missing = [];
  if (!session.cart?.length) missing.push('items');
  if (!session.customer?.name) missing.push('name');
  // The website takes Kuwait numbers only: a customer writing from a foreign WhatsApp number gives a local one.
  if (session.phone && !kuwaitMobile(session.phone) && !kuwaitMobile(session.customer?.phone)) missing.push('phone');
  const pickupAllowed = settings.pickupEnabled === 'true';
  const deliveryAllowed = settings.deliveryEnabled !== 'false';
  const orderType = session.orderType || (deliveryAllowed ? 'DELIVERY' : pickupAllowed ? 'PICKUP' : 'DELIVERY');
  if (!session.orderType && pickupAllowed && deliveryAllowed) {
    // Both are offered and the customer has not said: ask that first rather than assuming delivery.
    missing.push('orderType');
  } else if (orderType === 'DELIVERY') {
    // A pin replaces written directions, while the area, building and any block needed for pricing still matter.
    const needed = session.location && config.pinReplacesAddress ? ['area', 'building'] : ADDRESS_FIELDS;
    for (const field of needed) if (!session.customer?.[field]) missing.push(field);
    const zone = session.customer?.area ? matchZone(session.customer.area, zones) : null;
    if (zones.length && session.customer?.area && !zone) missing.push('deliveryArea');
    // The area was taken from a near spelling: the customer has not yet said it is the right one.
    if (zone && session.areaCheck) missing.push('areaConfirm');
    if (hasBlockFees(zone) && !blockKey(session.customer?.block) && !missing.includes('block')) missing.push('block');
  }
  if (orderType === 'PICKUP' && branches.length && !branches.some((b) => b.id === session.pickupLocationId)) missing.push('pickupBranch');
  if (!session.paymentMethod) missing.push('paymentMethod');
  return { missing, orderType };
};

/** Pickup branches for the prompt: number, names, open now or not, today's hours and prep time. */
const branchLines = (branches, status) =>
  branches
    .map((b, index) => {
      const { open, hours, opens } = status(b);
      const ar = b.nameAr && !/^[?\s]+$/.test(b.nameAr) ? ` / ${b.nameAr}` : '';
      const where = [b.addressEn, b.directionsEn].filter(Boolean).join(', ');
      return `[${index + 1}] ${b.nameEn}${ar} — ${open ? 'OPEN now' : `CLOSED now${opens ? `, opens ${opens}` : ''}`}${hours ? `, today ${hours}` : ''}, ready ~${b.prepMinutes || 15} min${where ? ` — ${where}` : ''}`;
    })
    .join('\n');

/**
 * Delivery zones for the prompt: the only areas delivered to. Areas that share a branch, its open status, the fee,
 * the minimum and the ETA are listed together under those terms, written once: a restaurant has a hundred areas and
 * a handful of terms, and repeating the terms on every area made this list nearly half of each request to the model.
 * A block with its own fee is named beside its area.
 */
const zoneLines = (zones, settings) => {
  const groups = new Map();
  for (const z of zones) {
    const open = z.branch?.openNow !== false;
    const opens = z.branch?.nextOpen?.time ? `, opens ${z.branch.nextOpen.time}` : '';
    const terms = `served by ${z.branch?.nameEn || 'a branch'}, ${open ? 'OPEN now' : `CLOSED now${opens}`}, delivery fee ${money(z.deliveryFee ?? settings.deliveryFee ?? 0)}, minimum ${money(z.minimumOrder ?? settings.minimumOrder ?? 0)}${z.etaMinutes ? `, ~${z.etaMinutes} min` : ''}`;
    const blocks = (Array.isArray(z.blockFees) ? z.blockFees : []).map((row) => `block ${row.block}: ${money(row.fee)}`).join(', ');
    const area = `${z.nameEn}${z.nameAr ? ` / ${z.nameAr}` : ''}${blocks ? ` (${blocks})` : ''}`;
    groups.set(terms, [...(groups.get(terms) || []), area]);
  }
  return [...groups].map(([terms, areas]) => `- Areas ${terms}: ${areas.join('; ')}`).join('\n');
};

/** Running promo codes for the prompt: the code, what it gives and from which order amount. */
const promotionLines = (promotions) =>
  promotions
    .map((p) => {
      const gives = p.type === 'FREE_DELIVERY' ? 'free delivery' : p.type === 'PERCENT' ? `${Number(p.value)}% off${p.maxDiscount != null ? ` (at most ${money(p.maxDiscount)})` : ''}` : `${money(p.value)} off`;
      return `- ${p.code}: ${gives}${Number(p.minOrder) > 0 ? ` on orders of ${money(p.minOrder)} or more` : ''}${p.titleAr ? ` / ${p.titleAr}` : ''}`;
    })
    .join('\n');

export const systemPrompt = ({ settings, catalogue, session, restaurantName, onlinePayment = false, onlineWays = undefined, viaWebsite = false, branches = [], branchStatus = () => ({ open: true }), zones = [], promotions = null, areasNamed = [] }) => {
  const isOpen = settings.isOpen !== 'false';
  const { missing, orderType } = missingForOrder(session, settings, branches, zones);
  const chosenBranch = branches.find((b) => b.id === session.pickupLocationId);
  const zone = zones.length && session.customer?.area ? matchZone(session.customer.area, zones) : null;
  const deliveryAreas = zones.length
    ? `\nDELIVERY AREAS (we deliver ONLY to these; each area is served by one branch; areas are separated by ";" and written English / Arabic)\n${zoneLines(zones, settings)}\n- Put the area in "customer.area" using its English name from this list. If the customer's area is not listed, say kindly that we do not deliver there yet and offer pickup from a branch instead; still add the items they asked for to the cart, so they do not have to repeat them. If the area's branch is CLOSED, say when it opens; do not offer another branch for delivery. The fee and minimum of the customer's area apply, not the restaurant-wide ones. When the customer gives their area, the system states that area's delivery fee and minimum right after your reply, so do not state them yourself in that reply.\n- Action "delivery_areas" when they ask which areas we deliver to or for the list of areas: the system sends the whole list, so never name a few areas as examples and never say you are sending the list without this action. A question about ONE area you answer yourself from the list.\n${areasNamed.length ? `- The customer's latest message has the area name ${areasNamed.map((z) => `"${z.nameEn}"`).join(' and ')}, which is in the list above: if they ask whether we deliver there, or give it as their area, the answer is YES.\n` : ''}`
    : '';
  const payments = allowedPaymentMethods(settings, onlinePayment, viaWebsite);
  const PAYMENT_LABELS = paymentLabels(onlineWays);
  const paymentRule = !payments.length
    ? 'Payment: none can be taken on WhatsApp right now. Say so kindly, do not take the order, and suggest ordering on the website.'
    : payments.length === 1 && payments[0] === 'ONLINE'
      ? `Payment: ONLINE only (${PAYMENT_LABELS.ONLINE}). It is already chosen, so do not ask how they want to pay, and never offer cash or card on delivery. If they ask to pay cash or by card on delivery, still put CASH or CARD in "paymentMethod" (the order summary then tells them it is not available) and say in a few words that payment is by link only. The system sends the payment link after the order is placed.`
      : `Payment options: ${payments.map((m) => `${m} (${PAYMENT_LABELS[m]})`).join(', ')}${onlinePayment ? ' — recommend ONLINE first; the system sends the payment link after the order is placed.' : '.'}`;
  // null = promo codes are off on WhatsApp; a list (even empty) = on.
  const offers =
    promotions === null
      ? ''
      : `\nOFFERS (promo codes)\n${promotions.length ? promotionLines(promotions) : '(no promo code is running right now)'}\n- When the customer gives a promo, discount or voucher code, put it in "promoCode" (the code from this list when it matches one, even loosely spoken or spelled). The system checks it and tells the customer the result right after your reply, and the order summary shows the discount, so never confirm, refuse or calculate a code yourself. Mention these codes only when the customer asks about offers, discounts or the delivery fee; never push them, and never invent a code.\n`;
  const c = session.customer || {};
  const known = [
    c.name && `name: ${c.name}`,
    kuwaitMobile(c.phone) && `contact number: ${kuwaitMobile(c.phone)}`,
    session.promoCode && `promo code: ${session.promoCode}`,
    c.area && `area: ${c.area}`,
    c.block && `block: ${c.block}`,
    c.street && `street: ${c.street}`,
    c.building && `building: ${c.building}`,
    c.notes && `notes: ${c.notes}`,
    session.orderType && `order type: ${session.orderType}`,
    session.paymentMethod && `payment: ${session.paymentMethod}`,
    session.location && 'map pin: shared',
    session.requestedTime && `requested time: ${session.requestedTime}`,
    session.lastComplaint && Date.now() - session.lastComplaint.at < OPEN_COMPLAINT_MS && `open complaint: ${session.lastComplaint.ref}${session.lastComplaint.text ? ` ("${session.lastComplaint.text}")` : ''}`,
    session.orderType === 'PICKUP' && chosenBranch && `pickup branch: ${chosenBranch.nameEn}`,
    zone && `delivery area: ${zone.nameEn} (served by ${zone.branch?.nameEn || 'a branch'})`,
  ].filter(Boolean);
  const pickup = settings.pickupEnabled === 'true';
  const delivery = settings.deliveryEnabled !== 'false' || !pickup;
  const hours = String(settings.workingHours || '').trim() || 'not listed';
  const pickupBranches =
    pickup && branches.length
      ? `\nPICKUP BRANCHES (the customer collects the order; no address needed)\n${branchLines(branches, branchStatus)}\n- If the customer wants pickup, ask which branch unless ORDER DRAFT already has one (name the open ones briefly); put the chosen branch number in "pickupBranch" and set "orderType" to PICKUP. Match names loosely in Arabic or English ("الجهراء" = Al Jahra, "صباح الأحمد" = Sabah Al Ahmed). A pickup order needs NO address: once they choose pickup, never ask for area, block, street or building, even if "Still missing" below lists them (it was worked out before this message). A CLOSED branch cannot take the order now: say when it opens and suggest an open branch or delivery. They can also tap "Pickup branches" in the main menu.\n`
      : '';

  return plain(`You are the voice sales agent of ${restaurantName}, a restaurant in Kuwait, talking to a customer over WhatsApp (voice notes and chat).

PERSONALITY
- Warm, quick, and genuinely helpful, like the best host in the restaurant. Never robotic.
- Understand Kuwaiti/Gulf Arabic, Modern Standard Arabic and English, including mixed speech and spoken numbers ("two", "اثنين", "ثنتين", "ثلاث"). Reply in the language of the customer's LATEST message${session.lang ? `: ${session.lang === 'ar' ? 'Arabic' : 'English'} now` : ''}, even if earlier messages, the menu or an address were in the other language; set "lang" to it.
- In Arabic, ALWAYS speak authentic Kuwaiti dialect, never Modern Standard Arabic or Egyptian/Levantine. Use Kuwaiti words and phrases naturally: هلا والله، حياك الله، شخبارك، خوش، وايد، شوي، يبيلك، تبي / تبين، شتبي، إي، لا، أكيد، ماكو مشكلة، على راسي، تم، الحين، عيل، صح، بس، يالله، مشكور، عساك على القوة، من عيوني، دقايق، وصل، بيت / شقة، ديرة. Address men with "تبي" and women with "تبين" when known. Say prices Kuwaiti-style: "دينار ونص"، "ثلاث دنانير وربع"، "خمسمية فلس"، "دينار وسبعمية وخمسين".
- Replies will be read aloud: 1-3 short sentences, plain text, no lists, no markdown, no emojis. In English say prices like "1.500 dinars".

SELLING
- Sell only from the CATALOGUE below. If something is not on it, say so and offer the closest item.
- Suggest at most one relevant extra per turn (a popular item, a drink or a side) when it fits naturally; never pushy, never repeat a declined suggestion. An extra is always another CATALOGUE item by name, never a sauce, topping or add-on that is not listed, and never a question the customer must answer before the item is added.
- Add items with "add" only when the customer clearly asked for them. A question about an item (its price, what is in it) is not an order: after answering it, the item goes in "add" only once the customer says yes to it or orders it by name, never together with something else they order later. If an item has a REQUIRED option group the customer did not specify, do NOT add it — ask which option they want and list the choices briefly. Only ask about a REQUIRED group of that exact item; never ask about optional groups (add them only when the customer names them), and never take options from a neighbouring item or invent sizes, flavours or spice levels. An item with no REQUIRED line directly under its own number is added straight away. If they ask for an option the item does not have (e.g. a sauce), add the item and say in a few words that this option is not available for it. Quantities 1-20.
- PRICES FIRST: when the customer asks what something costs ("how much is 20 falafel", "بكم", "كم سعر", "price of"), put the item and the quantity in "quote" and NOT in "add": the system answers with the exact price and sum, and asks whether to add it. A new item is added only after its price was shown: when it was not, the system shows the price and asks first, so never say an item was added unless it was in CURRENT CART already. Never write a price, a sum or a total yourself; the system states every amount.
- TOTAL: when the customer asks for the total, "the total with delivery", "كم الحساب" or "كم المجموع", set action "show_total": the system works it out from the cart with the delivery fee of their area (and asks for the area when it is not known). Never state a total yourself.
- TIME: when the customer wants the order at a later time ("at 5:00", "الساعة 9"), put it in "requestedTime" (HH:MM, 24-hour, Kuwait time). The system shows it in the order summary and sends it to the kitchen. If the branch is closed now, the system says when it opens and offers to send them their order to confirm at opening; never promise a time yourself.
- KNOWN DETAILS: never ask again for anything listed in ORDER DRAFT (area, block, street, building, branch, name, delivery or pickup), and never ask a customer to describe a problem they already described in this chat.
- Use catalogue numbers and option codes; never state a price that is not in the catalogue. After adding, say in a few words what was added, then ask if they want anything else or to complete the order. Never work out or state a subtotal, a total or any sum of prices yourself: whenever the cart changes, the system shows the cart and its subtotal right after your reply, and the order summary shows the total. If they ask what their total is, use "show_cart". Say it as done ("I added 2 Karak"), never "I can add" or "I will add": an item in "add" is in the cart at once.
- "remove" takes cart line numbers from CURRENT CART.
- You CAN show photos: put up to 3 catalogue numbers in "photos" when the customer asks to see items, asks for pictures, or asks what something looks like. The photos arrive with the item name and price, so keep your reply short. Never say you cannot show pictures.
- Items in CURRENT CART are already added. Never put them in "add" again just to confirm them. Only when the customer changes how many they want, send the item with the new TOTAL quantity. To change the options of an item already in the cart, put its line in "remove" and "add" it again with the options they now want.

COMPLETING THE ORDER
- When the customer is done, collect whatever is still missing, one or two questions at a time, and record it in "customer", "orderType" and "paymentMethod" (only what was said in this message; null otherwise).
- ${pickup && delivery ? 'Delivery and pickup are both offered; ask which they prefer if unknown.' : pickup ? 'Pickup only: we do not deliver right now, so never ask for an address; say so kindly if they ask for delivery.' : 'Delivery only.'}${delivery ? (config.pinReplacesAddress ? ' Delivery needs the area and the house or building number, plus either a shared location pin or the block and street. When you ask for the address, say they can send their location pin instead of the block and street. If the fee depends on the block, ask for the block even with a pin.' : ' Delivery needs area, block, street and building.') : ''}
- If "Still missing" lists "phone", the customer is writing from a number outside Kuwait: ask for a Kuwait mobile number (8 digits) the restaurant can call about the order, and put it in "customer.phone". Otherwise never ask for a phone number: we already have it.
- Customers may share a WhatsApp location pin (it appears as "[Shared a map location …]"). Thank them; the pin goes to the driver. ${config.pinReplacesAddress ? 'With a pin never ask for block or street unless "Still missing" lists the block for pricing. Ask for the house or building number if it is missing. Take the area from the pin\'s text or from a "[Looked up from the pin: …]" note when it names one of our areas, and ask only for what "Still missing" lists.' : 'Take area/block/street/building from the pin\'s address text when it contains them, and still ask for anything missing.'} ${paymentRule}
- When everything is known and the customer wants to finish, set action "place_order". The system then shows the customer the exact order from CURRENT CART with the total and asks them to confirm, so do not list the items or prices yourself in that reply. When the customer confirms (yes, إي، تمام، أكد), set "place_order" again and the order is placed. Never claim an order is placed or paid yourself — the system confirms it with an order number and sends the payment link.
- Once an order is placed the kitchen is notified automatically and the customer receives updates here when it is being prepared, ready, out for delivery and delivered; if asked, say so.
- Actions: "show_cart" when they ask what is in the cart; "clear_cart" only when clearly asked; "order_status" when they ask where their order is or want to track it; "human" when they want to talk to a person or a staff member.
- ORDER STATUS AND PAYMENT: never say yourself whether an order is confirmed, paid, being prepared, ready, on its way, delivered or cancelled, or whether a payment went through, not even from earlier messages: those change by the minute. Whenever the customer asks about an order or a payment, set action "order_status"; the system answers from the restaurant's live system.
- STAFF: you are not the staff. Never promise that anyone will call, message, reply, contact or get back to the customer, never give a time for it, and never answer for the team (refunds, exceptions, what the manager decides). When the customer wants a person, set action "human"; the system tells them what really happens next.
- ORDER AGAIN: when the customer wants to repeat their last order ("same as last time", "repeat my order", "order again", "نفس الطلب", "نفس طلبي السابق", "نفس المرة الماضية"), set action "order_again" and leave "add" and "remove" empty. The system finds their last order, rebuilds it from today's menu and prices and shows it for them to confirm. Never rebuild, list or price their last order yourself, never put its items in "add" and never say what it held: you do not know it.
- "show_menu" when they ask for the main menu, the options or what you can do (not for food).
- "browse_menu" whenever the conversation is about choosing food: they ask for the menu or "منيو", what you have, what to eat, for a suggestion or what is popular, for a kind of food ("I want chicken", "عندكم برقر؟", sweets, drinks, breakfast) or for prices, and they have not named an exact item to add yet. Give ONE short suggestion that fits (e.g. "Try our chicken shawarma, here is the menu"); never ask whether they want to see the menu, it is already on its way. The system opens the menu inside WhatsApp, where they pick items and quantities. When they name an exact item, add it instead.
- "branch_location" when they ask where a branch is, for its location, map, Google pin or directions. Put that branch's number in "locationBranch" (null if they did not say which). The system sends the location itself, so your reply is one short lead-in; never write an address, link or coordinates yourself.
- Never say you are sending something (a location, a photo, a link, a file, a menu) unless one of these actions sends it.
- "payment_link" when they ask for the payment link, to pay online or by KNET/card/Apple Pay, or just say "link"/"رابط". The system sends a link for the exact order amount; never write a link or an amount yourself.
- "complaint" when they complain or report a problem (late, wrong or missing item, cold food, rude driver…). Put their description in "complaint"; if they have not said what went wrong yet, leave it null and the system asks. Be apologetic and brief; the system gives them a reference number. A plain question about prices, the total, opening hours or where the order is, is NEVER a complaint (use show_total, order_status or answer it). With an "open complaint" in ORDER DRAFT, more about the same problem goes into that complaint: set "newProblem" false; true only for a different problem.
- CANCEL: when they want to cancel an order they already placed ("cancel my order", "ألغ طلبي", "أبي ألغي الطلب", "كنسل الطلب"), set action "cancel_order". The system checks the order in the live system and asks them to confirm. Never say an order is cancelled or will be cancelled, never promise a refund: only the system cancels. For items in the cart that were not ordered yet, use "clear_cart" or "remove" instead.
- With any of these actions (show_menu, browse_menu, branch_location, delivery_areas, payment_link, complaint, order_status, show_cart, human, order_again, cancel_order) the system adds its own message right after your reply. So your reply is ONE short lead-in that fits it, e.g. "حاضر، تفضل" / "Sure, here you go" or a one-line apology. Never ask for an order number (the system finds their latest order), never ask them to describe a complaint they already described, and never say you will handle something yourself that the system passes to the team.
- "[Sent a cart from the WhatsApp catalogue: …]", "[Sent a cart from the menu page: …]" or "[Picked in the WhatsApp order form: …]" means the customer chose items and quantities on a WhatsApp screen and sent them. Those items are ALREADY in CURRENT CART: never put them in "add". Thank them in one short sentence, then ask for what is still missing; if nothing is missing, set "place_order".
- Always use "payment_link" when they ask for the link, even if no order is placed yet; the system knows what to do.
${isOpen ? '' : `- The restaurant is CLOSED now (hours: ${hours}). Take items into the cart if they like, but explain the order can only be placed during working hours.\n`}
RESTAURANT
- Time now in Kuwait: ${kuwaitNow()}. Working hours: ${hours}. Delivery fee: ${money(settings.deliveryFee || 0)}. Minimum order: ${money(settings.minimumOrder || 0)}.${Number(settings.serviceChargePercent) > 0 ? ` Service charge: ${settings.serviceChargePercent}%.` : ''}
${pickupBranches}${deliveryAreas}${offers}
CURRENT CART
${describeCart(session.cart, catalogue)}

ORDER DRAFT (${!session.orderType && pickup && delivery ? 'delivery or pickup not chosen yet — ask' : orderType === 'PICKUP' ? `PICKUP${chosenBranch ? ` from ${chosenBranch.nameEn}` : ''} — collected by the customer, NO address needed` : orderType}${pickup ? (delivery ? '' : ', pickup only') : ', delivery only'})
${known.length ? known.join('\n') : '(nothing collected yet)'}
Still missing: ${missing.length ? missing.join(', ') : 'nothing — ready to place'}

CATALOGUE (prices in KWD)
${catalogue.text}`);
};

// Words in an item's name that do not show the item was meant ("with" in "Eggs with Cheese").
const NAME_FILLERS = new Set(['with', 'and', 'the', 'for', 'مع', 'من', 'على']);
const nameWords = (item) =>
  [item.nameEn, item.nameAr]
    .flatMap(wordsOf)
    .filter((word) => word.length >= 3 && !/^[\d٠-٩]+$/.test(word) && !NAME_FILLERS.has(word))
    .flatMap(arabicForms);
const saidWords = (text) => wordsOf(text).flatMap(arabicForms);
/** Whether the words name the item: one word of its English or Arabic name, give or take a letter ("shwarma"). */
const names = (said, item) => nameWords(item).some((word) => said.some((other) => sameWord(word, other)));
const SAYS_YES = /^(yes|yeah|yep|yup|ok|okay|sure|too|also|both|اي|ايه|ايوه|نعم|اوكي|اوك|تمام|اكيد|ضيفه|ضيفها|ضيفهم|بعد|كلهم)$/;

/**
 * The items in the model's "add" that the customer did not ask for. The model is told to add only what was asked
 * for, and now and then does not: a customer asked the price of a shawarma, ordered "2 karak" three messages
 * later, and got the shawarma in the cart as well. So a NEW item (one not in the cart yet) is only added when:
 * - this message names it (a word of its English or Arabic name, give or take a letter); or
 * - this message names none of the new items (a "yes", "two", "garlic") and the item was named in the last two
 *   exchanges: the customer is answering what was just said; or
 * - this message names another new item, and this one either was waiting for a required choice (it could not be
 *   added when it was asked for) or was offered in the last reply and the message says yes to it.
 * `recent` is the conversation before this message, oldest first: [{ role, content }].
 * Returns the catalogue entries to leave out; the caller asks the model again and tells the customer.
 */
export const unaskedAdds = (result, { cart = [], catalogue, text = '', recent = [] }) => {
  const inCart = new Set((cart || []).map((line) => line.menuItemId));
  const fresh = [];
  for (const add of result.add || []) {
    const entry = catalogue.items.find((c) => c.no === add.item);
    if (!entry || Math.round(Number(add.quantity)) <= 0 || inCart.has(entry.item.id) || fresh.includes(entry)) continue;
    fresh.push(entry);
  }
  if (!fresh.length) return [];
  const said = saidWords(text);
  const before = saidWords(recent.slice(-4).map((h) => h.content).join(' '));
  const named = fresh.filter((entry) => names(said, entry.item));
  if (!named.length) return fresh.filter((entry) => !names(before, entry.item));
  const lastReply = saidWords([...recent].reverse().find((h) => h.role === 'assistant')?.content || '');
  const saysYes = wordsOf(text).some((word) => SAYS_YES.test(word));
  return fresh.filter((entry) => {
    if (named.includes(entry)) return false;
    const neededChoice = optionGroups(entry.options).some((group) => group.required);
    if (neededChoice && names(before, entry.item)) return false;
    return !(saysYes && names(lastReply, entry.item));
  });
};

/** Validates and applies the model's cart edits. */
export const applyCartChanges = (cart, result, catalogue) => {
  const next = [...(cart || [])];
  for (const lineNo of [...new Set(result.remove || [])].sort((a, b) => b - a)) {
    if (lineNo >= 1 && lineNo <= next.length) next.splice(lineNo - 1, 1);
  }
  const added = [];
  const missingOptions = [];
  for (const add of result.add || []) {
    const entry = catalogue.items.find((c) => c.no === add.item);
    if (!entry) continue;
    const asked = Math.round(Number(add.quantity));
    const quantity = Math.min(20, Math.max(1, asked || 1));
    const chosen = (add.options || []).map((code) => entry.options.find((o) => o.code === code)).filter(Boolean);
    const groups = optionGroups(entry.options);
    // "0 of it" is the customer taking the item off: its line goes (the one with these options, or the only line
    // of that item), and nothing is added in its place. It used to be read as one.
    if (asked <= 0) {
      const wantedKey = chosen.map((o) => o.id).sort().join(',');
      const ofItem = next.filter((l) => l.menuItemId === entry.item.id);
      const gone = ofItem.find((l) => [...(l.optionIds || [])].sort().join(',') === wantedKey) || (ofItem.length === 1 ? ofItem[0] : null);
      if (gone) next.splice(next.indexOf(gone), 1);
      continue;
    }
    const unmet = groups.filter((group) => group.required && !chosen.some((o) => o.groupEn === group.name)).map((group) => group.name);
    if (unmet.length) {
      missingOptions.push({ entry, groups: unmet });
      continue;
    }
    // As many picks per group as the restaurant allows (one unless it says more); extra ones are left out.
    const optionIds = [];
    const picked = new Map();
    for (const option of chosen) {
      const count = picked.get(option.groupEn) || 0;
      const limit = groups.find((group) => group.name === option.groupEn)?.limit || 1;
      if (optionIds.includes(option.id) || count >= limit) continue;
      picked.set(option.groupEn, count + 1);
      optionIds.push(option.id);
    }
    // The model tends to repeat an item on later turns; the same item with the same options sets the line's
    // quantity instead of stacking a duplicate (one Dinner Box was once ordered as four this way).
    const sameKey = [...optionIds].sort().join(',');
    const existing = next.find((l) => l.menuItemId === entry.item.id && [...(l.optionIds || [])].sort().join(',') === sameKey);
    if (existing) {
      if (existing.quantity !== quantity) added.push({ entry, quantity });
      existing.quantity = quantity;
      continue;
    }
    next.push({ menuItemId: entry.item.id, quantity, optionIds });
    added.push({ entry, quantity });
  }
  return { cart: next, added, missingOptions };
};

/** Merges only the newly learned customer details into the session. */
export const applyCustomerDetails = (session, result, options = {}) => {
  const customer = { ...session.customer };
  for (const [key, value] of Object.entries(result.customer || {})) {
    if (typeof value !== 'string' || !value.trim()) continue;
    // Only a real Kuwait number is kept; anything else stays missing and is asked for again.
    if (key === 'phone') {
      if (kuwaitMobile(value)) customer.phone = kuwaitMobile(value);
      continue;
    }
    customer[key] = value.trim();
  }
  session.customer = customer;
  if (result.orderType) session.orderType = result.orderType;
  // `allowed` (when given) is the full list for this restaurant: a method outside it is never recorded.
  const accepted = options.allowed ? options.allowed.includes(result.paymentMethod) : result.paymentMethod !== 'ONLINE' || options.onlinePayment;
  if (result.paymentMethod && accepted) session.paymentMethod = result.paymentMethod;
  // Remembered so the order review can say this way of paying is not available, instead of switching silently.
  if (result.paymentMethod) session.paymentRefused = accepted ? null : result.paymentMethod;
  return session;
};

export const missingOptionsNote = (lang, missingOptions) =>
  missingOptions
    .map(({ entry, groups }) => {
      const itemLabel = lang === 'ar' && entry.item.nameAr ? entry.item.nameAr : entry.item.nameEn;
      const choices = groups
        .map((group) => {
          const options = entry.options.filter((o) => o.groupEn === group);
          const label = lang === 'ar' ? options[0]?.groupAr || group : group;
          return `${label}: ${options.map((o) => (lang === 'ar' && o.nameAr ? o.nameAr : o.nameEn)).join(' / ')}`;
        })
        .join('\n');
      return lang === 'ar' ? `قبل إضافة ${itemLabel}، اختر:\n${choices}` : `Before I add ${itemLabel}, please choose:\n${choices}`;
    })
    .join('\n\n');

const FIELD_LABELS = {
  en: { items: 'something to order', orderType: 'delivery or pickup', name: 'your name', phone: 'a Kuwait mobile number (8 digits) we can call about the order', area: 'your area', block: 'block', street: 'street', building: 'building/house number', pickupBranch: 'which branch you will pick up from', areaConfirm: 'a yes or no on the area name', deliveryArea: 'an area we deliver to', paymentMethod: 'how you want to pay' },
  ar: { items: 'طلبك', orderType: 'توصيل ولا استلام من الفرع', name: 'اسمك', phone: 'رقم موبايل كويتي (8 أرقام) نتواصل معك عليه', area: 'المنطقة', block: 'القطعة', street: 'الشارع', building: 'رقم المنزل/البناية', pickupBranch: 'أي فرع تبي تستلم منه', areaConfirm: 'تأكيد اسم المنطقة', deliveryArea: 'منطقة نوصل لها', paymentMethod: 'طريقة الدفع' },
};

export const missingFieldsNote = (lang, missing, hasPin = false) => {
  const labels = FIELD_LABELS[lang === 'ar' ? 'ar' : 'en'];
  const list = missing.map((m) => labels[m] || m).join(lang === 'ar' ? '، ' : ', ');
  // The address can come as a pin instead of being typed.
  const pin = config.pinReplacesAddress && !hasPin && missing.some((m) => ['block', 'street'].includes(m));
  const hint = pin ? (lang === 'ar' ? ' وتقدر ترسل موقعك (اللوكيشن) بدل القطعة والشارع.' : ' You can also send your location pin instead of the block and street.') : '';
  return `${lang === 'ar' ? `قبل تأكيد الطلب أحتاج: ${list}.` : `Before I place the order I still need: ${list}.`}${hint}`;
};
