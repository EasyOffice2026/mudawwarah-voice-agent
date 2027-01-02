import crypto from 'crypto';
import { config, isOpenAiConfigured } from './config.js';
import * as sessions from './sessions.js';
import * as mdawra from './mdawra.js';
import * as openai from './openai.js';
import * as wa from './whatsapp.js';
import * as orders from './orders.js';
import * as payment from './payment.js';
import * as checkouts from './checkouts.js';
import * as inbox from './inbox.js';
import * as places from './places.js';
import * as support from './support.js';
import { isYes, isNo } from './consent.js';
import { mergeLines } from './menuCopies.js';
import { t } from './copy.js';
import { isCatalogEnabled, productListGroups, cartFromOrder } from './catalog.js';
import { getBranches, getZones, fulfilmentDataDown, isBranchOpen, todaysHours, nextOpening, nextOpeningAt, kuwaitTime, branchName, matchZone, zoneName, zonesNamedIn, namesZoneExactly } from './branches.js';
import { isOrderFlowEnabled, cartFromFlowReply, screenId } from './orderFlow.js';
import { isMenuPageEnabled, menuPageUrl } from './menuPage.js';
import { branchPin, branchMapUrl } from './branchLocations.js';
import { quote, findPromotion, deliveryFeeFor, hasBlockFees, blockKey } from './pricing.js';
import { localRejection } from './rejections.js';
import { teamBackText, whenText } from './teamHours.js';
import {
  RESPONSE_SCHEMA,
  money,
  itemLine,
  buildCatalogue,
  priceCart,
  describeCart,
  missingForOrder,
  allowedPaymentMethods,
  systemPrompt,
  applyCartChanges,
  applyCustomerDetails,
  missingOptionsNote,
  missingFieldsNote,
  kuwaitMobile,
  optionGroups,
  unaskedAdds,
  cartLine,
  withoutTotals,
  withoutStaffPromises,
  withoutOrderClaims,
  deniesDelivery,
  addressLine,
  asksPrice,
  asksTotal,
  withoutWrongPrices,
  itemsNamedIn,
  withoutKnownAsks,
  quoteText,
  withoutCancelClaims,
  withoutQuotedPrices,
  plainQuestion,
  asksStatus,
  asksHours,
  OPEN_COMPLAINT_MS,
} from './agent.js';

const RESTAURANT_NAME = 'Modawrah';

const detectLang = (text, fallback) => (/[\u0600-\u06FF]/.test(text || '') ? 'ar' : /[a-z]/i.test(text || '') ? 'en' : fallback || 'en');

const composeAddress = (c) => addressLine(c, 'en');

/**
 * What a shared pin says about the address, put into the order draft: the area when it is one we deliver to, and
 * the street. Nothing the customer already gave is overwritten. Returns a note for the model, or ''.
 */
const addressFromPin = async (session) => {
  const found = await places.addressAt(session.location.lat, session.location.lng);
  if (!found.areas.length && !found.street) return '';
  const customer = { ...(session.customer || {}) };
  const told = [];
  if (!customer.area && found.areas.length) {
    let zones = [];
    try {
      ({ zones } = await loadStore());
    } catch (error) {
      console.error('[flow] could not read the delivery areas for a pin', error.message);
    }
    const zone = found.areas.map((name) => matchZone(name, zones)).find(Boolean);
    if (zone) {
      customer.area = zone.nameEn;
      told.push(`area ${zone.nameEn}`);
    } else if (!zones.length) {
      customer.area = found.areas[0];
      told.push(`area ${found.areas[0]}`);
    } else {
      // Not one of our area names as the map writes it: the model compares it with the list.
      told.push(`it seems to be in "${found.areas[0]}"`);
    }
  }
  if (!customer.street && found.street) {
    customer.street = found.street;
    told.push(`street ${found.street}`);
  }
  session.customer = customer;
  return told.length ? ` [Looked up from the pin: ${told.join(', ')}]` : '';
};

/** Mdawra's payment enum has no ONLINE value: a payment link goes as the method that opens the right page (payment.js). */
const mdawraPaymentMethod = (method, settings = {}) => {
  if (method !== 'ONLINE') return method || 'CASH';
  if (!payment.viaWebsite()) return 'KNET';
  return payment.websiteMethod(settings);
};

/** The ways to pay this restaurant offers on WhatsApp right now. */
const paymentChoices = (settings) => allowedPaymentMethods(settings, payment.isOnlinePaymentEnabled(settings), payment.viaWebsite());

/**
 * Keeps the session's payment method to one the restaurant takes: a method it does not take is dropped (the
 * customer is asked again), and when there is only one way to pay it is chosen without asking.
 */
const settlePaymentMethod = (session, settings) => {
  const allowed = paymentChoices(settings);
  if (session.paymentMethod && !allowed.includes(session.paymentMethod)) session.paymentMethod = null;
  if (!session.paymentMethod && allowed.length === 1) [session.paymentMethod] = allowed;
};

/**
 * Keeps the order to a way of ordering the restaurant offers: with pickup or delivery switched off on the website,
 * the other one is the order type, whatever was said earlier (the website would refuse the order otherwise).
 */
const settleOrderType = (session, settings) => {
  const pickup = settings.pickupEnabled === 'true';
  const delivery = settings.deliveryEnabled !== 'false';
  if (pickup === delivery) {
    // Both off is the website's own state to refuse; delivery is assumed, as before pickup existed.
    if (!pickup && session.orderType === 'PICKUP') session.orderType = null;
    return;
  }
  const only = pickup ? 'PICKUP' : 'DELIVERY';
  if (session.orderType !== only) {
    session.orderType = only;
    if (only === 'DELIVERY') session.pickupLocationId = null;
  }
};

/** Whether a cart line has a choice in every group its item requires one from. */
const hasRequiredOptions = (line, entry) =>
  optionGroups(entry.options).every((group) => !group.required || group.options.some((o) => (line.optionIds || []).includes(o.id)));

/**
 * Takes out of the cart what can no longer be ordered: an item that left the menu or sold out since it was added,
 * and an option the item no longer has. True when anything went, so the customer is told and shown the order again
 * (the website would refuse the order, and the summary would have left the item out without a word).
 *
 * A line that holds a hidden copy of a dish (menuCopies.js) is not unavailable: it becomes the dish that is shown,
 * and joins a line of that dish already in the cart. That says nothing to the customer, since nothing changed for them.
 */
const entryFor = (catalogue, itemId) => catalogue.items.find((c) => c.item.id === itemId) || catalogue.items.find((c) => (c.item.alsoIds || []).includes(itemId)) || null;
const dropUnavailable = (session, catalogue) => {
  let changed = false;
  let renamed = false;
  const kept = [];
  for (const line of session.cart || []) {
    const entry = entryFor(catalogue, line.menuItemId);
    if (entry && entry.item.id !== line.menuItemId) {
      line.menuItemId = entry.item.id;
      renamed = true;
    }
    const optionIds = entry ? (line.optionIds || []).filter((id) => entry.options.some((o) => o.id === id)) : [];
    if (!entry || !hasRequiredOptions({ optionIds }, entry)) {
      changed = true;
      continue;
    }
    if (optionIds.length !== (line.optionIds || []).length) {
      changed = true;
      line.optionIds = optionIds;
    }
    kept.push(line);
  }
  if (changed || renamed) {
    session.cart = renamed ? mergeLines(kept) : kept;
    session.review = null;
  }
  return changed;
};

/** Promo codes running on the website; none when they are switched off here, the website has none, or it did not answer. */
const getPromotions = async () => {
  if (!config.promoCodes) return [];
  try {
    const promotions = await mdawra.getPromotions();
    promotionsDown = false;
    return Array.isArray(promotions) ? promotions : [];
  } catch (error) {
    // A website without promo codes (404) has none; one that did not answer may have some.
    promotionsDown = error.status !== 404;
    if (error.status !== 404) console.error('[promo] could not load the promo codes', error.message);
    return [];
  }
};
// Whether the last read of the promo codes went unanswered: an order carrying a code is not accepted on a guess.
let promotionsDown = false;

/** Everything an order decision needs from the website, loaded together (each piece is cached). */
const loadStore = async () => {
  const [categories, settings, branches, zones, promotions] = await Promise.all([mdawra.getMenu(), mdawra.getSettings(), getBranches(), getZones(), getPromotions()]);
  return { categories, settings, branches, zones, promotions };
};

/**
 * What the order comes to, the way the website will charge it: the block's own delivery fee where the area has one,
 * and the customer's promo code. `promotion` is null when they gave no code or it is no longer running.
 */
const priceOrder = (session, settings, catalogue, zone, orderType, promotions = []) => {
  const promotion = session.promoCode ? findPromotion(session.promoCode, promotions) : null;
  const { subtotal } = priceCart(session.cart, catalogue);
  return { promotion, pricing: quote({ subtotal, orderType, zone, block: session.customer?.block, settings, promotion }) };
};

/**
 * The restaurant's phone as the customer is given it, or null. Never the very number this chat is on: the website's
 * contact phone is the WhatsApp number itself, and a call to it reaches nobody (the client's review, 2026-12-21), so
 * the customer is not told to call it, as a normal call or otherwise. Every text has its own words for no phone.
 */
const contactText = (phone) => {
  const number = String(phone || '').trim();
  if (!number || wa.isOwnNumber(number)) return null;
  return number;
};

/** The restaurant's own phone number (from its website settings) and whether a complaint alerts anyone here. */
const teamContact = async (lang) => {
  let contact = null;
  try {
    contact = contactText((await mdawra.getSettings()).contactPhone);
  } catch {
    contact = null;
  }
  return { contact, alerted: orders.careIsAlerted() };
};

/** The pickup branch the customer chose, when the order is for pickup. */
const chosenBranch = (session, branches) => (session.orderType === 'PICKUP' ? branches.find((b) => b.id === session.pickupLocationId) || null : null);

/** The delivery zone the customer's area is in, for a delivery order; null without zones or without a match. */
const deliveryZone = (session, zones) =>
  session.orderType !== 'PICKUP' && zones.length && session.customer?.area ? matchZone(session.customer.area, zones) : null;

/** The area waiting for the customer's yes, in their language. */
const areaCheckName = (session) => (session.lang === 'ar' && session.areaCheck?.nameAr) || session.areaCheck?.nameEn || '';
const areaButtons = (session) => [
  { id: `area:yes:${session.areaCheck.zoneId}`, title: t(session.lang).areaYes },
  { id: 'area:no', title: t(session.lang).areaNo },
];

/** Why the order cannot be placed yet, as a message for the customer, or null when it can. */
const orderBlocker = (session, settings, catalogue, branches = [], zones = []) => {
  const copy = t(session.lang);
  // One order at a time: while the outcome of an earlier one is unknown, no other is put together for sending.
  if (checkouts.openFor(session.phone)) return copy.orderPendingCheck(contactText(settings.contactPhone));
  if (settings.isOpen === 'false' || (settings.deliveryEnabled === 'false' && settings.pickupEnabled !== 'true')) return copy.closed(settings.workingHours);
  if (!paymentChoices(settings).length) return copy.noPaymentNow;
  settlePaymentMethod(session, settings);
  settleOrderType(session, settings);
  // What the order is checked and priced against must have been read from the website: its branches for a pickup,
  // its delivery areas for a delivery, its codes when the order carries one. A list it answered with counts, even
  // an empty one. When it did not answer, nothing is assumed (no flat fee, no pickup without a branch).
  const down = fulfilmentDataDown();
  if ((session.orderType === 'PICKUP' && down.branches) || (session.orderType === 'DELIVERY' && down.zones) || (session.promoCode && promotionsDown)) return copy.cannotCheckNow;
  // An area taken from a near spelling is confirmed by the customer before any fee or summary is built on it.
  if (session.orderType !== 'PICKUP' && session.areaCheck) return copy.areaCheck(areaCheckName(session));
  // An area outside every zone gets a clear "not yet" (and the list), rather than "I still need an area".
  if (session.orderType === 'DELIVERY' && zones.length && session.customer?.area && !deliveryZone(session, zones)) {
    return copy.areaNotCovered(session.customer.area, zones.map((z) => zoneName(z, session.lang)));
  }
  const { missing } = missingForOrder(session, settings, branches, zones);
  // A pin and nothing else missing but its area (the map lookup is off, or the map's name is not one of ours).
  const pinNeeds = pinLeaves(session, missing);
  if (pinNeeds) return pinNeeds;
  if (missing.length) return missingFieldsNote(session.lang, missing, Boolean(session.location));
  const branch = chosenBranch(session, branches);
  if (branch && !isBranchOpen(branch)) return copy.branchClosed(branchName(branch, session.lang), nextOpening(branch));
  // The zone's branch must be open; the order is not re-routed to another branch (client's choice).
  const zone = deliveryZone(session, zones);
  if (zone && zone.branch?.openNow === false) return copy.zoneBranchClosed(zoneName(zone, session.lang), zone.branch?.nextOpen?.time || null);
  const minimum = Number(zone?.minimumOrder ?? settings.minimumOrder ?? 0);
  const { subtotal } = priceCart(session.cart, catalogue);
  // A price, a fee or a minimum that is not a number cannot be shown or agreed to.
  if (![minimum, subtotal, Number(zone?.deliveryFee ?? settings.deliveryFee ?? 0)].every(Number.isFinite)) return copy.cannotCheckNow;
  if (subtotal < minimum) return copy.minimumOrder(minimum);
  return null;
};

/** A payment address a customer can really open. */
const usableUrl = (url) => (typeof url === 'string' && /^https?:\/\/\S+$/i.test(url.trim()) ? url.trim() : null);

/**
 * The exact terms of the order as they stand now: what the summary shows and the customer says yes to. Anything
 * that changes what is delivered, where it goes or what is paid changes `key`, and a yes given to other terms no
 * longer counts.
 */
const orderTerms = (session, settings, catalogue, branches, zones, promotions) => {
  const { orderType } = missingForOrder(session, settings, branches, zones);
  const branch = chosenBranch(session, branches);
  const zone = deliveryZone(session, zones);
  const { promotion, pricing } = priceOrder(session, settings, catalogue, zone, orderType, promotions);
  const c = session.customer || {};
  const delivery = orderType === 'DELIVERY';
  const terms = {
    items: priceCart(session.cart, catalogue).lines.map((l) => {
      const optionIds = [...(l.line.optionIds || [])].sort();
      return { id: l.line.menuItemId, name: l.entry.item.nameEn, quantity: l.line.quantity, optionIds, options: optionIds.map((id) => l.options.find((o) => o.id === id)?.nameEn).filter(Boolean), unit: l.unit, total: l.total };
    }),
    subtotal: pricing.subtotal,
    promoCode: promotion && pricing.promoApplied ? promotion.code : null,
    discount: pricing.discount,
    deliveryFee: pricing.deliveryFee,
    serviceCharge: pricing.serviceCharge,
    tax: pricing.tax,
    total: pricing.total,
    orderType,
    branchId: branch?.id || null,
    zoneId: zone?.id || null,
    address: delivery ? { area: zone ? zone.nameEn : c.area || null, block: c.block || null, street: c.street || null, building: c.building || null } : null,
    pin: delivery && session.location ? { lat: session.location.lat, lng: session.location.lng } : null,
    name: c.name || null,
    notes: c.notes || null,
    paymentMethod: session.paymentMethod || null,
    // The time the customer asked for, part of what they say yes to.
    requestedTime: session.requestedAt ? session.requestedTime : null,
  };
  return { terms, key: JSON.stringify(terms), orderType, branch, zone, promotion, pricing };
};

/** A summary can be confirmed for a while after it was shown; after that it is shown again with current prices. */
const reviewIsValid = (review) => Boolean(review && Date.now() - review.createdAt <= config.checkout.reviewTtlMinutes * 60 * 1000);
/** The summary the customer was really sent and can still say yes to, or null. */
const shownReview = (session) => (reviewIsValid(session.review) && session.review.shownSeq != null ? session.review : null);

/**
 * Shows the customer exactly what will reach the kitchen — built from the real
 * cart, not the model's memory — and waits for them to confirm it.
 *
 * The summary is a review with its own id and a snapshot of the order's terms (`session.review`). Its Confirm and
 * Change buttons carry that id, so a button under an older summary can neither place nor undo a newer one. The
 * same order shown again keeps its review; any change to the terms makes a new one.
 */
export const reviewOrder = (session, settings, catalogue, branches = [], zones = [], promotions = []) => {
  const copy = t(session.lang);
  let dropped = dropUnavailable(session, catalogue) ? `${copy.someUnavailable}\n\n` : '';
  // A time asked for earlier that has gone by is taken off and said so: the order is then for as soon as possible.
  if (session.requestedAt && session.requestedAt < Date.now()) {
    session.requestedTime = null;
    session.requestedAt = null;
    dropped += `${copy.requestedPassed}\n\n`;
  }
  const blocker = orderBlocker(session, settings, catalogue, branches, zones);
  if (blocker) {
    // Nothing can be confirmed while the order cannot be placed.
    session.review = null;
    return `${dropped}${blocker}`;
  }
  // A code that stopped running since the customer gave it is taken off and said so, never dropped in silence.
  let ended = null;
  if (session.promoCode && !findPromotion(session.promoCode, promotions)) {
    ended = copy.promoInvalid(session.promoCode);
    session.promoCode = null;
  }
  const { terms, key, orderType, branch, zone, promotion, pricing } = orderTerms(session, settings, catalogue, branches, zones, promotions);
  if (!Number.isFinite(pricing.total)) {
    session.review = null;
    return `${dropped}${copy.cannotCheckNow}`;
  }
  if (reviewIsValid(session.review) && session.review.key === key) session.review.createdAt = Date.now();
  else session.review = { id: crypto.randomBytes(8).toString('hex'), key, terms, createdAt: Date.now(), shownSeq: null };
  const review = copy.reviewOrder({
    cart: describeCart(session.cart, catalogue, session.lang),
    // The area is kept under its English name for the website; the customer reads it in their own language.
    customer: zone ? { ...session.customer, area: zoneName(zone, session.lang) } : session.customer,
    orderType,
    pricing,
    promo: promotion ? { code: promotion.code } : null,
    paymentMethod: session.paymentMethod,
    onlineWays: payment.onlineWays(settings),
    paymentRefused: session.paymentRefused || null,
    hasPin: Boolean(session.location),
    branch: branch ? { name: branchName(branch, session.lang), prep: branch.prepMinutes || 15 } : null,
    requested: session.requestedAt ? whenText(new Date(session.requestedAt), session.lang) : null,
  });
  return `${dropped}${ended ? `${ended}\n\n` : ''}${review}`;
};

const confirmButtons = (session) => [
  { id: `order:confirm:${session.review.id}`, title: t(session.lang).confirmButton },
  { id: `order:change:${session.review.id}`, title: t(session.lang).changeButton },
];

/** A reply that shows the summary: with its buttons, and marked so that sending it starts the wait for a yes. */
const reviewReply = (session, text) => ({ text, buttons: session.review ? confirmButtons(session) : null, reviewId: session.review?.id || null });

/** Everything the customer confirmed; any change after the review needs a new review. */
const orderSnapshot = (session) =>
  JSON.stringify([session.cart, session.customer, session.orderType, session.paymentMethod, session.location, session.pickupLocationId, session.promoCode || null, session.requestedAt || null]);

/** Photo messages for the catalogue numbers the agent picked (max 3), captioned with name and price. */
const photosFor = (numbers, catalogue, lang) =>
  [...new Set(numbers || [])]
    .map((no) => catalogue.items.find((c) => c.no === no))
    .filter((entry) => entry?.item.image?.url)
    .slice(0, 3)
    .map(({ item }) => ({ url: item.image.url, caption: `${lang === 'ar' && item.nameAr ? item.nameAr : item.nameEn} — ${money(item.price, lang)}` }));

/** The menu, settings, branches, areas and codes an order is checked against, with the numbered catalogue. */
const loadOrderStore = async () => {
  const store = await loadStore();
  return { ...store, catalogue: buildCatalogue(store.categories) };
};

/**
 * The customer said yes to the summary they were shown (its button, or a plain yes right after it). Before
 * anything is sent the order is priced again: if an item left the menu, the order can no longer be placed, or any
 * term differs from the summary (a price, a fee, a code, the branch), nothing is placed. The customer gets the
 * updated summary with new buttons and decides again.
 */
const confirmReview = async (session, store) => {
  const copy = t(session.lang);
  const { settings, catalogue, branches, zones, promotions } = store;
  const agreed = session.review;
  const again = () => reviewOrder(session, settings, catalogue, branches, zones, promotions);
  if (dropUnavailable(session, catalogue)) return reviewReply(session, `${copy.someUnavailable}\n\n${again()}`);
  const blocker = orderBlocker(session, settings, catalogue, branches, zones);
  if (blocker) {
    session.review = null;
    return blocker;
  }
  const now = orderTerms(session, settings, catalogue, branches, zones, promotions);
  if (now.key !== agreed.key) return reviewReply(session, `${copy.reviewChanged}\n\n${again()}`);
  return placeOrder(session, store, agreed, now);
};

/**
 * Sends the confirmed order to the website. The attempt and its idempotency key are on disk before the request
 * goes out, and the review is used up, so nothing can send this order a second time. Returns the reply for the
 * customer.
 */
const placeOrder = async (session, store, review, { terms, orderType, branch, zone }) => {
  const { settings } = store;
  const c = session.customer;
  // The website takes Kuwait numbers: a customer on a foreign WhatsApp number gave a local one, and the kitchen
  // still gets the WhatsApp number in the notes.
  const ownNumber = kuwaitMobile(session.phone);
  // The website has no field for a requested time: it goes first in the notes, where the kitchen reads it.
  const requested = session.requestedAt ? `REQUESTED TIME: ${session.requestedTime} (${kuwaitTime(new Date(session.requestedAt)).date})` : null;
  const notes = [requested, c.notes, ownNumber ? null : `WhatsApp: +${session.phone}`].filter(Boolean).join(' | ');
  const payload = {
    customerName: c.name,
    customerPhone: ownNumber ? session.phone : c.phone || session.phone,
    // The code travels only when it changes this order: the website refuses an order whose code does not apply.
    promoCode: terms.promoCode || undefined,
    orderType,
    address: orderType === 'DELIVERY' ? composeAddress(c) : undefined,
    area: zone ? zone.nameEn : c.area,
    zoneId: zone ? zone.id : undefined,
    block: c.block,
    street: c.street,
    building: c.building,
    notes: notes || undefined,
    deliveryLat: orderType === 'DELIVERY' && session.location ? session.location.lat : undefined,
    deliveryLng: orderType === 'DELIVERY' && session.location ? session.location.lng : undefined,
    pickupLocationId: branch ? branch.id : undefined,
    paymentMethod: mdawraPaymentMethod(session.paymentMethod, settings),
    // The language of the website's payment page.
    lang: session.lang === 'ar' ? 'ar' : 'en',
    // Marks the order as the bot's in the dashboard: its order details show "whatsapp / bot" as the order's source.
    // Never `channel: 'WHATSAPP'`: the website drops that field today, and once it reads it, a WHATSAPP order skips
    // the online payment step and waits for payment before Foodics. The bot's orders pay through the website.
    utmSource: 'whatsapp',
    utmMedium: 'bot',
    // The total the customer agreed to: a website that checks it places nothing at any other price (PRICE_CHANGED).
    expectedTotal: terms.total,
    items: session.cart.map((line) => ({ menuItemId: line.menuItemId, quantity: line.quantity, optionIds: line.optionIds })),
  };
  const attempt = checkouts.begin({
    phone: session.phone,
    lang: session.lang,
    reviewId: review.id,
    terms,
    payload,
    context: {
      customer: { ...c },
      location: session.location || null,
      pickupBranch: branch ? branchName(branch, session.lang) : null,
      contact: String(settings.contactPhone || '').trim() || null,
      // The ways to pay its payment page offers, named in the message with the link.
      onlineWays: payment.onlineWays(settings),
      // The lines with the names they have today, for "Order again" (repeatable): an item that later leaves the menu
      // can still be named to the customer.
      lines: store.catalogue ? orderLines(session.cart, store.catalogue) : null,
    },
  });
  if (!attempt) return t(session.lang).cannotCheckNow;
  // The yes is used up: a second tap on the same button finds no summary waiting.
  session.review = null;
  sessions.save(session);
  sessions.flushNow();
  let order;
  try {
    order = await mdawra.createOrder(payload, { idempotencyKey: attempt.key });
    if (!mdawra.isOrder(order)) throw new Error('the website answered without an order');
  } catch (error) {
    return orderNotPlaced(session, store, attempt, error);
  }
  return completeOrder(attempt, order);
};

/** The order request failed. What the customer hears depends on whether the order can exist (see mdawra.orderFailure). */
const orderNotPlaced = async (session, store, attempt, error) => {
  const copy = t(session.lang);
  const { settings, catalogue, branches, zones, promotions } = store;
  console.error('[flow] order creation failed', error.message);
  const kind = mdawra.orderFailure(error);
  if (kind === 'uncertain') {
    // It may have gone through. Nothing more is sent for this customer until that is known (reconcileOnce).
    checkouts.markUncertain(attempt, error.message);
    await orders.notifyKitchen(t('en').kitchenUncertain(attempt.payload.customerName, attempt.phone, attempt.terms.total));
    return copy.orderUnsure(contactText(settings.contactPhone));
  }
  checkouts.settle(attempt, 'REJECTED', { reason: String(error.message || '').slice(0, 300) });
  if (kind === 'price_changed') return priceChanged(session, attempt, error);
  // The website refused the code (it ended a moment ago): the order goes back to the customer without it, to
  // confirm at the price they now see. It is never placed at a total they were not shown.
  const promoCode = attempt.payload.promoCode;
  if (promoCode && (error.status === 404 || error.status === 422) && /code/i.test(error.message)) {
    session.promoCode = null;
    mdawra.clearCache('promotions');
    return reviewReply(session, `${copy.promoEnded(promoCode)}\n\n${reviewOrder(session, settings, catalogue, branches, zones, [])}`);
  }
  // The website could not open its payment page, and cancelled the order it had just made.
  if (kind === 'payment_page_down') return reviewReply(session, `${copy.paymentPageDown}\n\n${reviewOrder(session, settings, catalogue, branches, zones, promotions)}`);
  // 409: something the menu here did not know yet (sold out, branch closed). The next message reads it fresh.
  if (error.status === 409) mdawra.clearCache();
  return error.status === 409 || error.status === 422 ? localRejection(error.message, session.lang, store) : copy.orderFailed;
};

/**
 * The website placed nothing because its total differs from the one the customer agreed to. The order is priced
 * again from fresh menu, fees and codes: when that gives the website's total, the customer gets the new summary and
 * decides again. When it does not (this service and the website disagree on a price), showing it again would only
 * be refused again, so the customer is told and the team is alerted instead.
 */
const priceChanged = async (session, attempt, error) => {
  const copy = t(session.lang);
  mdawra.clearCache();
  const fresh = await loadOrderStore();
  const text = reviewOrder(session, fresh.settings, fresh.catalogue, fresh.branches, fresh.zones, fresh.promotions);
  const theirs = Number(error.details?.total);
  const ours = session.review ? Number(session.review.terms.total) : null;
  const same = (a, b) => Math.abs(a - b) <= 0.0005;
  if (!session.review) return `${copy.reviewChanged}\n\n${text}`;
  if (!same(ours, Number(attempt.terms.total)) && (!Number.isFinite(theirs) || same(ours, theirs))) return reviewReply(session, `${copy.reviewChanged}\n\n${text}`);
  session.review = null;
  console.error(`[flow] the website priced an order at ${theirs} and this service at ${ours}: not shown again`);
  await orders.notifyKitchen(t('en').kitchenPriceDisagree(attempt.phone, attempt.terms.total, Number.isFinite(theirs) ? theirs : null));
  return copy.priceNotConfirmed(contactText(fresh.settings.contactPhone));
};

/**
 * The website made the order. Before the customer is told anything, the answer is checked against what they
 * agreed to: the total, and for an online payment a payment page that can be opened. An online order without one
 * stays unpaid and unannounced to the kitchen; it never turns into cash or card on delivery. Also used when an
 * uncertain attempt turns out to have gone through, so everything it needs is on the attempt, not in the chat.
 */
const completeOrder = async (attempt, received) => {
  const copy = t(attempt.lang);
  const { terms, context, phone, lang } = attempt;
  // The tracking answer (used when the team settles an attempt by hand) has no customer on it.
  const order = { customerName: attempt.payload.customerName, customerPhone: attempt.payload.customerPhone, paymentMethod: attempt.payload.paymentMethod, address: attempt.payload.address, notes: attempt.payload.notes, ...received };
  const total = Number(order.total);
  const mismatch = Math.abs(total - Number(terms.total)) > 0.0005;
  const reason = mismatch ? `Mdawra returned ${money(total)} for a reviewed total of ${money(terms.total)}. Staff review required.` : null;
  checkouts.settle(attempt, 'PLACED', { orderId: order.id, orderNumber: order.orderNumber, reason });
  const session = sessions.get(phone);
  session.lastOrderId = order.id;
  session.lastOrderNumber = order.orderNumber;
  // How it is paid, for "where is my order" once the order is no longer tracked (orderStatus).
  session.lastOrderPayment = terms.paymentMethod;
  // What it held and where it went, for "Order again". Nothing about it is used without the customer's yes.
  session.lastOrder = repeatable(attempt, order);
  const items = orderItemsText(order, lang);
  const kitchenText = orders.orderSummaryForKitchen(order, context.customer || {}, context.location);
  const pickupBranch = context.pickupBranch || null;
  // The time the customer asked for, as the order's notes give it to the kitchen ("17:00 on 2026-12-23"), so the
  // team sees it in a complaint about the order.
  const asked = /^REQUESTED TIME: (\d{1,2}:\d{2}) \((\d{4}-\d{2}-\d{2})\)/.exec(attempt.payload.notes || '');
  const requestedTime = asked ? `${asked[1]} on ${asked[2]}` : null;
  const contact = contactText(context.contact);
  if (mismatch) {
    // Mdawra already created the order. Leave it for staff to review before asking for payment or preparation.
    console.error(`[flow] order ${order.orderNumber}: the website's total ${total} differs from the summary's ${terms.total}`);
    await orders.notifyKitchen(t('en').kitchenTotalMismatch(order.orderNumber, terms.total, total));
    sessions.resetOrder(session);
    return copy.totalChanged(order.orderNumber, terms.total, total, contact);
  }
  let reply;
  if (terms.paymentMethod !== 'ONLINE') {
    orders.track({ order, phone, lang, requestedTime, paymentMethod: terms.paymentMethod, pickupBranch });
    await orders.notifyKitchen(kitchenText, { kind: 'new-order', subject: order.id });
    reply = copy.orderPlaced(order.orderNumber, total, items);
  } else if (payment.viaWebsite()) {
    const url = usableUrl(order.paymentUrl);
    if (order.paymentStatus === 'PAID') {
      // The website itself says it is paid.
      orders.track({ order, phone, lang, requestedTime, paymentMethod: 'ONLINE', pickupBranch, paid: true });
      await orders.notifyKitchen(`${kitchenText}\nPAID online — start preparing.`, { kind: 'new-order', subject: order.id });
      reply = copy.orderPlaced(order.orderNumber, total, items);
    } else if (url) {
      // It waits on the website's payment page, unseen by the kitchen, until it is paid.
      orders.track({ order, phone, lang, requestedTime, paymentMethod: 'ONLINE', paymentUrl: url, pickupBranch, paidThroughWebsite: true, kitchenText });
      reply = copy.payNow(order.orderNumber, total, url, items, context.onlineWays);
    } else {
      // No payment page and no proof of payment: not confirmed, and the kitchen's notice is held back.
      console.error(`[flow] order ${order.orderNumber}: online payment chosen, but the website sent no payment page`);
      orders.track({ order, phone, lang, requestedTime, paymentMethod: 'ONLINE', pickupBranch, paidThroughWebsite: order.paymentStatus === 'PENDING', kitchenText });
      await orders.notifyKitchen(t('en').kitchenPaymentProblem(order.orderNumber, phone));
      reply = copy.payLinkMissing(order.orderNumber, contact);
    }
  } else {
    let link = null;
    try {
      link = await payment.createPaymentLink({ order, phone, lang });
      if (!usableUrl(link?.url)) throw new Error('the payment provider answered without a payment link');
    } catch (error) {
      console.error('[flow] payment link failed', error.message);
      link = null;
    }
    // Unpaid either way: the kitchen's notice waits for the payment, and "link" makes a new link when this one failed.
    orders.track({ order, phone, lang, requestedTime, paymentMethod: 'ONLINE', paymentReference: link?.reference || null, paymentUrl: link ? usableUrl(link.url) : null, pickupBranch, kitchenText });
    reply = link ? copy.payNow(order.orderNumber, total, usableUrl(link.url), items) : copy.payLinkLater(order.orderNumber);
  }
  sessions.resetOrder(session);
  return reply;
};

/** A cart's lines with their menu ids, options and the names they have on the menu now (en and ar). */
const orderLines = (cart, catalogue) =>
  (cart || []).map((line) => {
    const entry = entryFor(catalogue, line.menuItemId);
    const options = (line.optionIds || []).map((id) => entry?.options.find((o) => o.id === id)).filter(Boolean);
    return {
      menuItemId: line.menuItemId,
      quantity: line.quantity,
      optionIds: [...(line.optionIds || [])],
      nameEn: entry?.item.nameEn || null,
      nameAr: entry?.item.nameAr || null,
      options: options.map((o) => ({ id: o.id, nameEn: o.nameEn, nameAr: o.nameAr || null })),
    };
  });

/**
 * What "Order again" keeps of a placed order: its lines and where it went (order type, branch, address, pin). Taken
 * from the checkout attempt, so an order the team settles later (reconcileOnce, resolveCheckout) is kept the same
 * way. An attempt from before the lines were saved with it has only the English names of its summary.
 */
const repeatable = (attempt, order) => {
  const { terms = {}, payload = {}, context = {} } = attempt;
  const lines = context.lines?.length
    ? context.lines
    : (payload.items || []).map((item) => {
        const summary = (terms.items || []).find((i) => i.id === item.menuItemId) || {};
        return { menuItemId: item.menuItemId, quantity: item.quantity, optionIds: [...(item.optionIds || [])], nameEn: summary.name || null, nameAr: null, options: [] };
      });
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    placedAt: Date.now(),
    lines,
    orderType: terms.orderType || null,
    branchId: terms.branchId || null,
    address: terms.address || null,
    pin: terms.pin || null,
  };
};

/** The order's lines as the kitchen recorded them, so the customer sees exactly what was ordered. */
const orderItemsText = (order, lang) =>
  (order.items || [])
    .map((i) => {
      const name = (o) => (lang === 'ar' && o.nameAr ? o.nameAr : o.nameEn);
      const extras = (i.customizations || []).map(name).filter(Boolean);
      return itemLine(i.quantity, `${name(i)}${extras.length ? ` (${extras.join(lang === 'ar' ? '، ' : ', ')})` : ''}`, lang);
    })
    .join('\n');

/**
 * Whether an order that the website shows as PENDING is in fact waiting for its online payment. Paid through the
 * website, an online order stays PENDING, unseen by the kitchen, until the payment arrives (then it is CONFIRMED),
 * so there PENDING + online means not paid. How the order is paid comes from what this service tracked; without that
 * (no longer tracked, or forgotten in a restart) from the session's note of it; without either, from the restaurant's
 * settings: where nothing can be paid on delivery, every order is paid online. With another payment provider only
 * the tracked order can tell, since a paid order also waits at PENDING for the kitchen there.
 */
const awaitsPayment = (status, entry, session, orderId, settings) => {
  if (status !== 'PENDING') return false;
  if (entry) return entry.paymentMethod === 'ONLINE' && !entry.paid;
  if (!payment.viaWebsite()) return false;
  const noted = orderId === session.lastOrderId ? session.lastOrderPayment : null;
  if (noted) return noted === 'ONLINE';
  const choices = paymentChoices(settings);
  return choices.length > 0 && choices.every((m) => m === 'ONLINE');
};

/**
 * "Where is my order": always read from the website at this moment (mdawra.trackOrder), never from memory or from
 * the model. An online order that is not paid reads "waiting for payment" with its link, never "waiting for the
 * kitchen" or "confirmed".
 */
const orderStatus = async (session) => {
  const copy = t(session.lang);
  const orderId = session.lastOrderId || orders.forPhone(session.phone)[0]?.id;
  const none = async () => copy.noOrders((await teamContact(session.lang)).contact);
  if (!orderId) return none();
  let order;
  try {
    order = await mdawra.trackOrder(orderId);
  } catch (error) {
    // Only "no such order" means there is none; a website that did not answer is said as that.
    return error.status === 404 ? none() : copy.statusUnavailable;
  }
  const entry = orders.get(order.id || orderId);
  const settings = await mdawra.getSettings().catch(() => ({}));
  if (awaitsPayment(order.status, entry, session, orderId, settings)) {
    const total = Number(entry?.total ?? order.total);
    return copy.awaitingPayment(order.orderNumber, Number.isFinite(total) ? total : null, usableUrl(entry?.paymentUrl), payment.onlineWays(settings));
  }
  return copy.lastOrderStatus(order.orderNumber, order.status);
};

/** Every delivery area, under the branch that serves it, in the customer's language. */
const deliveryAreasText = (zones, branches, lang) => {
  const groups = new Map();
  for (const zone of zones) {
    const branch = branches.find((b) => b.id === zone.branch?.id || b.id === zone.branchId) || zone.branch;
    const name = branch ? branchName(branch, lang) : '';
    groups.set(name, [...(groups.get(name) || []), zoneName(zone, lang)]);
  }
  return t(lang).deliveryAreas([...groups]);
};

/** Categories and items a customer can order right now, in menu order. */
const orderableCategories = (categories) =>
  (categories || [])
    .map((category) => ({ ...category, items: (category.items || []).filter((item) => item.isAvailable !== false && !item.isOutOfStock) }))
    .filter((category) => category.items.length);

const localName = (o, lang) => (lang === 'ar' && o.nameAr ? o.nameAr : o.nameEn);

/**
 * The main menu: greeting or prompt plus a tappable list of what the bot can do. "Order again" is a row of it only
 * for a customer with a last order that can be repeated (`lastOrder`).
 */
const mainMenu = (lang, intro, session = null) => {
  const copy = t(lang);
  const last = session?.lastOrder;
  const rows = last?.lines?.length ? [copy.menuRows[0], copy.againRow(last.orderNumber), ...copy.menuRows.slice(1)] : copy.menuRows;
  return { text: intro || copy.menuPrompt, list: { button: copy.menuButton, sections: [{ title: copy.menuTitle, rows }] } };
};

/** The catalogue's first level: one row per category (WhatsApp shows at most 10 rows). */
const categoriesMenu = async (lang) => {
  const copy = t(lang);
  const categories = orderableCategories(await mdawra.getMenu()).slice(0, 10);
  const rows = categories.map((c) => ({ id: `cat:${c.id}:0`, title: localName(c, lang), description: `${c.items.length} ${lang === 'ar' ? 'صنف' : 'items'}` }));
  return { text: copy.browseIntro, list: { button: copy.categoriesButton, sections: [{ title: copy.menuTitle, rows }] } };
};

// WhatsApp takes 4096 characters in one text; the menu is cut between categories well below that.
const MENU_TEXT_LIMIT = 3500;

/**
 * The whole menu inside the chat: every category with its items and prices as
 * text, then the category list for tapping an item. It needs nothing from Meta
 * (no catalogue, no published form) and never leaves WhatsApp, so it is what
 * "menu" sends when the richer menus are off or refused.
 */
const chatMenu = async (lang) => {
  const copy = t(lang);
  const categories = orderableCategories(await mdawra.getMenu());
  const tapList = await categoriesMenu(lang);
  if (!categories.length) return tapList;
  const pages = [];
  let current = copy.chatMenuTitle;
  const add = (piece, gap) => {
    if (current.length + gap.length + piece.length > MENU_TEXT_LIMIT) {
      pages.push(current);
      current = piece;
    } else {
      current += gap + piece;
    }
  };
  for (const category of categories) {
    const lines = [`*${localName(category, lang)}*`, ...category.items.map((item) => `• ${localName(item, lang)} — ${money(item.price, lang)}`)];
    const block = lines.join('\n');
    // A category too long for one message is cut between its items.
    if (block.length <= MENU_TEXT_LIMIT) add(block, '\n\n');
    else lines.forEach((line, index) => add(line, index ? '\n' : '\n\n'));
  }
  pages.push(current);
  const examples = categories.flatMap((category) => category.items).slice(0, 2).map((item) => localName(item, lang));
  return { menuText: pages, text: copy.chatMenuHow(examples), list: tapList.list };
};

/**
 * "Menu": the best menu this number can send. Meta's catalogue (photos and a
 * cart inside WhatsApp), then our menu page (a link, so it opens the browser),
 * then the order form, then the whole menu as chat text with the category list.
 */
const catalogueMenu = async (lang, phone) => {
  // Every menu shows the prices (the catalogue, the menu page, the order form, the chat menu).
  if (phone) markShown(sessions.peek(phone), orderableCategories(await mdawra.getMenu()).flatMap((c) => c.items.map((i) => i.id)));
  if (!isCatalogEnabled()) {
    if (isMenuPageEnabled() && phone) return menuPageMenu(lang, phone);
    return isOrderFlowEnabled() ? orderFormMenu(lang) : chatMenu(lang);
  }
  const copy = t(lang);
  const groups = productListGroups(await mdawra.getMenu(), lang);
  if (!groups.length) return chatMenu(lang);
  // A menu over 30 items needs more than one product message. Never "1/2" and "2/2": the first is the menu, the
  // next ones are named after what they hold ("Drinks & Ice Cream Modawrah"), all in the website's order.
  // WhatsApp keeps one cart per chat, so items from every message go into the same cart.
  const last = groups.length - 1;
  const productLists = groups.map((sections, index) => ({
    catalogId: config.whatsapp.catalogId,
    header: index === 0 ? copy.catalogHeader : sections.map((s) => s.title).join(lang === 'ar' ? ' و ' : ' & '),
    body: !last ? copy.catalogBody : index === 0 ? copy.catalogFirst : copy.catalogMore,
    sections,
  }));
  // WHATSAPP_CATALOG_BUTTON=1: the whole menu behind one "View catalog" button instead, in the order WhatsApp
  // chooses (Meta offers no way to set it). The product messages stay as the fallback if Meta refuses that button.
  if (last && config.whatsapp.catalogButton) return { catalogMessage: { body: copy.catalogWhole, thumbnailId: groups[0][0].productIds[0] }, productLists };
  return { productLists };
};

/** The web menu page: an "Open menu" button with a link signed for this customer. */
const menuPageMenu = (lang, phone) => {
  const copy = t(lang);
  return { cta: { body: copy.menuPageBody, button: copy.menuPageButton, url: menuPageUrl(phone) } };
};

/** The order form (WhatsApp Flow): every item with a quantity picker, sent back in one go. */
const orderFormMenu = (lang) => {
  const copy = t(lang);
  return {
    flow: {
      flowId: config.whatsapp.orderFlowId,
      mode: config.whatsapp.orderFlowMode,
      header: copy.flowHeader,
      body: copy.flowBody,
      cta: copy.flowButton,
      screen: screenId(0),
      token: `menu-${Date.now()}`,
    },
  };
};

/** Open now, today's hours and next opening, as the prompt and the branch list show them. */
const branchStatus = (branch) => ({ open: isBranchOpen(branch), hours: todaysHours(branch), opens: nextOpening(branch) });

/** The agent picked a branch by its number in PICKUP BRANCHES: the order becomes pickup from there. */
const applyBranchChoice = (session, result, branches) => {
  const branch = Number.isInteger(result.pickupBranch) ? branches[result.pickupBranch - 1] : null;
  if (branch) {
    session.pickupLocationId = branch.id;
    session.orderType = 'PICKUP';
  }
  if (session.orderType === 'DELIVERY') session.pickupLocationId = null;
};

/** "Pickup branches": every active branch with open/closed, today's hours and prep time, like the website. */
const branchesMenu = async (lang) => {
  const copy = t(lang);
  const [settings, branches] = await Promise.all([mdawra.getSettings(), getBranches()]);
  if (settings.pickupEnabled !== 'true' || !branches.length) return copy.pickupUnavailable;
  const rows = branches.slice(0, 10).map((b) => {
    const { open, hours } = branchStatus(b);
    return { id: `branch:${b.id}`, title: branchName(b, lang), description: copy.branchRow(open, hours, b.prepMinutes || 15) };
  });
  return { text: copy.pickupIntro, list: { button: copy.branchesButton, sections: [{ title: copy.branchesButton, rows }] } };
};

/** Tapping a branch: the order becomes pickup from it; the reply shows its hours and where to go next. */
const chooseBranch = async (session, branchId) => {
  const copy = t(session.lang);
  const branch = (await getBranches()).find((b) => b.id === branchId);
  if (!branch) return branchesMenu(session.lang);
  session.orderType = 'PICKUP';
  session.pickupLocationId = branch.id;
  session.review = null;
  const { open, hours, opens } = branchStatus(branch);
  const ar = session.lang === 'ar';
  const details = [ar ? branch.addressAr || branch.addressEn : branch.addressEn, ar ? branch.directionsAr || branch.directionsEn : branch.directionsEn, branch.phone && `☎️ ${branch.phone}`]
    .filter(Boolean)
    .join('\n');
  const name = branchName(branch, session.lang);
  sessions.remember(session, 'assistant', `Pickup from the ${branch.nameEn} branch is set.`);
  const buttons = [
    { id: 'menu:browse', title: copy.browseButton },
    { id: 'menu:pickup', title: copy.changeBranchButton },
    ...(session.cart?.length ? [{ id: 'order:review', title: copy.reviewButton }] : []),
  ];
  return { text: copy.branchChosen({ name, open, hours, opens, prep: branch.prepMinutes || 15, details }), buttons };
};

const ITEMS_PER_PAGE = 9;

/** One category's items with name and price; a "More items…" row pages through long categories. */
const itemsMenu = async (lang, categoryId, page) => {
  const copy = t(lang);
  const category = orderableCategories(await mdawra.getMenu()).find((c) => c.id === categoryId);
  if (!category) return categoriesMenu(lang);
  const start = page * ITEMS_PER_PAGE;
  const rows = category.items.slice(start, start + ITEMS_PER_PAGE).map((item) => ({
    id: `item:${item.id}`,
    title: localName(item, lang),
    description: `${money(item.price, lang)}${localName(item, lang).length > 24 ? ` · ${localName(item, lang)}` : ''}`,
  }));
  if (category.items.length > start + ITEMS_PER_PAGE) rows.push({ id: `cat:${category.id}:${page + 1}`, title: copy.moreItems });
  return { text: copy.itemsIntro(localName(category, lang)), list: { button: copy.itemsButton, sections: [{ title: localName(category, lang), rows }] } };
};

/**
 * "link": a payment link for the exact amount of the customer's latest open
 * order. A cash order is switched to online payment; an order still being put
 * together is reviewed again with online payment so the link follows the yes.
 */
const paymentLinkReply = async (session) => {
  const copy = t(session.lang);
  if (payment.viaWebsite()) {
    // The website made the link together with the order, so the same link is sent again. An order placed to be
    // paid on delivery cannot be switched: its payment page would have to come from the website.
    // With the payment page off, "pay on delivery" is only said where the restaurant takes it.
    const settings = await mdawra.getSettings();
    if (!payment.isOnlinePaymentEnabled(settings)) return paymentChoices(settings).length ? copy.onlinePaymentOff : copy.noPaymentNow;
    const waiting = orders.forPhone(session.phone).find((o) => o.paymentMethod === 'ONLINE' && !o.paid && !['DELIVERED', 'CANCELLED'].includes(o.status));
    // An order whose payment page never arrived has no link to send again: the customer is told so, not given cash.
    if (waiting) return waiting.paymentUrl ? copy.payNow(waiting.orderNumber, waiting.total, waiting.paymentUrl, null, payment.onlineWays(settings)) : copy.payLinkMissing(waiting.orderNumber, contactText(settings.contactPhone));
  }
  if (!payment.viaWebsite() && !payment.isOnlinePaymentEnabled()) return copy.onlinePaymentOff;
  const entry = payment.viaWebsite()
    ? null
    : orders.forPhone(session.phone).find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status) && (o.paymentMethod !== 'ONLINE' || !o.paid));
  if (entry) {
    if (!entry.paymentUrl || entry.paymentMethod !== 'ONLINE') {
      let link;
      try {
        link = await payment.createPaymentLink({
          order: { id: entry.id, orderNumber: entry.orderNumber, total: entry.total, customerName: session.customer?.name || session.waName || 'Customer' },
          phone: session.phone,
          lang: session.lang,
        });
        if (!usableUrl(link?.url)) throw new Error('the payment provider answered without a payment link');
      } catch (error) {
        // The order stays as it was (an online one unpaid, a cash one cash): nothing is switched on a failure.
        console.error('[flow] payment link failed', error.message);
        return copy.payLinkLater(entry.orderNumber);
      }
      const switched = entry.paymentMethod !== 'ONLINE';
      Object.assign(entry, { paymentMethod: 'ONLINE', paid: false, paymentUrl: link.url, paymentReference: link.reference, paymentRequestedAt: Date.now() });
      orders.update(entry);
      if (switched) await orders.notifyKitchen(t('en').kitchenPayOnline(entry.orderNumber));
    }
    return copy.payNow(entry.orderNumber, entry.total, entry.paymentUrl);
  }
  if (session.cart?.length) {
    const { categories, settings, branches, zones, promotions } = await loadStore();
    session.paymentMethod = 'ONLINE';
    return reviewReply(session, reviewOrder(session, settings, buildCatalogue(categories), branches, zones, promotions));
  }
  return copy.noOrderToPay;
};

/**
 * Alerts the team number and says how that went, so the customer is told what really happened: 'sent' (WhatsApp
 * took the alert), 'failed' (it refused it for now; it is tried again, but nothing is promised) or 'none' (no team
 * number is set). An alert that was taken and later turns out not to have been delivered gets the customer a
 * correction with the restaurant's phone. `correct: false` leaves that correction out, where the customer was not
 * promised anything that rests on the alert.
 */
const alertTeam = async (session, text, kind, { correct = true } = {}) => {
  const { contact } = await teamContact(session.lang);
  const correction = correct ? { to: session.phone, message: { type: 'text', text: t(session.lang).teamUnreachable(contact) } } : null;
  const { outcome } = await orders.notifyKitchen(text, { kind, fallback: correction });
  return { contact, outcome };
};

/**
 * After a map pin, what is left of the address, in fixed words: the area, the house or building number, or both.
 * Null when anything else is missing too, or nothing is.
 */
const pinLeaves = (session, missing) => {
  if (!session.location || !config.pinReplacesAddress || !missing.length || !missing.every((m) => m === 'area' || m === 'building')) return null;
  return t(session.lang).pinNeeds(missing.includes('area'), missing.includes('building'));
};

// A request for a person stays open this long (or until staff answer from the inbox): asking again within it is
// answered "the team already knows", not as a new request.
const HANDOFF_OPEN_MS = 24 * 3600 * 1000;
// A customer who keeps asking reminds the team at most this often.
const HANDOFF_REMIND_MS = 10 * 60 * 1000;

/**
 * "Talk to our team" (the menu row, or the model's "human" action). Always in fixed words, never the model's. It is
 * recorded in the dashboard's inbox and the team is alerted (COMPLAINTS_WHATSAPP_NUMBER, else KITCHEN_WHATSAPP_NUMBER). Then:
 * - With the inbox on, staff answer in this chat (POST /support/reply; the bot then keeps quiet for
 *   SUPPORT_HOLD_MINUTES): "I've passed your chat to our team, someone will reply here in this chat."
 * - Without it, the restaurant's phone, unless that is this WhatsApp number (a call to it reaches nobody); with
 *   neither, only whether the team was told.
 * Outside the team's hours (TEAM_HOURS) the customer is told when it is back. Asking again while the team already
 * knows gets a different line ("already told, coming") and at most one reminder to the team every 10 minutes.
 */
const handoffReply = async (session, text) => {
  const copy = t(session.lang);
  const now = Date.now();
  const inChat = support.isEnabled();
  const back = teamBackText(session.lang, new Date(now));
  const name = session.customer?.name || session.waName;
  if (session.handoff && now - session.handoff.at < HANDOFF_OPEN_MS) {
    support.record({ phone: session.phone, name, kind: 'HANDOFF', body: `Asked again to talk to the team: ${text}` });
    let contact;
    if (now - (session.handoff.remindedAt || session.handoff.at) >= HANDOFF_REMIND_MS) {
      session.handoff.remindedAt = now;
      ({ contact } = await alertTeam(session, t('en').kitchenHumanAgain(session.phone, inChat), 'handoff', { correct: false }));
    } else {
      ({ contact } = await teamContact(session.lang));
    }
    return copy.handoffAgain(back, inChat, contact);
  }
  support.record({ phone: session.phone, name, kind: 'HANDOFF', body: `Asked to talk to the team: ${text}` });
  const { contact } = await teamContact(session.lang);
  // Only "I've passed your request" rests on the alert alone, so only that is corrected if the alert is given up on.
  const { outcome } = await alertTeam(session, t('en').kitchenHuman(session.phone, text, inChat), 'handoff', { correct: !inChat && !contact });
  // "Already told" is said next time only when it is true: the inbox has the chat, or the team number got the alert.
  session.handoff = inChat || outcome === 'sent' ? { at: now, remindedAt: now } : null;
  if (inChat) return copy.handoffInChat(back);
  if (contact) return copy.callUs(contact, back);
  return copy.handoffNoChannel(outcome === 'sent', back);
};

/**
 * A complaint: one ticket per problem. While a complaint of this chat is open (OPEN_COMPLAINT_MS since its last
 * message), more about it goes into that ticket (the same reference, in complaints.json and in the inbox), never a
 * new one; only a different problem (`newProblem`, the model's call) opens another. About an order that is not
 * delivered yet, the team number is alerted at once, marked URGENT, and so is every follow-up; otherwise a
 * follow-up is in the inbox ticket, and goes to the team number only when there is no inbox.
 */
/** The time the customer asked for the complained-about order ("17:00 on 2026-12-23"), when it had one. */
const requestedFor = (session, orderNumber, live = null) =>
  (live?.orderNumber === orderNumber ? live : orders.forPhone(session.phone).find((o) => o.orderNumber === orderNumber))?.requestedTime || null;

const logComplaint = async (session, text, { newProblem = false } = {}) => {
  const copy = t(session.lang);
  const now = Date.now();
  const name = session.customer?.name || session.waName;
  const live = orders.liveFor(session.phone);
  const open = newProblem ? null : recentComplaint(session);
  const more = open ? orders.addToComplaint(open.ref, text) : null;
  if (more) {
    session.lastComplaint = { ...open, at: now };
    const orderNumber = more.orderNumber || live?.orderNumber || null;
    support.record({ id: `complaint:${more.ref}:${more.followUps.length}`, phone: session.phone, name, kind: 'COMPLAINT', body: `More about ${more.ref}: ${text}`, ref: more.ref, orderNumber });
    if (!live && support.isEnabled()) return copy.complaintAdded(more.ref);
    const { contact, outcome } = await alertTeam(session, t('en').kitchenComplaintMore(more.ref, session.phone, orderNumber, text, Boolean(live), requestedFor(session, orderNumber, live)), live ? 'complaint-urgent' : 'complaint');
    if (outcome === 'failed') return `${copy.complaintAdded(more.ref)} ${copy.teamUnreachable(contact)}`;
    return live && outcome === 'sent' ? `${copy.complaintAdded(more.ref)} ${copy.complaintLive(live.orderNumber)}` : copy.complaintAdded(more.ref);
  }
  const record = orders.recordComplaint({ phone: session.phone, name, orderNumber: live?.orderNumber || session.lastOrderNumber, text });
  const requested = requestedFor(session, record.orderNumber, live);
  // Known in this chat from now on: the customer is not asked to describe it again.
  session.lastComplaint = { ref: record.ref, at: now, text: text.slice(0, 120) };
  support.record({ id: `complaint:${record.ref}`, phone: session.phone, name: record.name, kind: 'COMPLAINT', body: text, ref: record.ref, orderNumber: record.orderNumber || null });
  const alert = live ? t('en').kitchenComplaintLive(record.ref, session.phone, live.orderNumber, live.status, text, requested) : t('en').kitchenComplaint(record.ref, session.phone, record.orderNumber, text, requested);
  const { contact, outcome } = await alertTeam(session, alert, live ? 'complaint-urgent' : 'complaint');
  // The complaint is logged either way; who will see it soon depends on whether the alert went out.
  if (outcome === 'failed') return `${copy.complaintLogged(record.ref, null, false)} ${copy.teamUnreachable(contact)}`;
  const logged = copy.complaintLogged(record.ref, contact, outcome === 'sent');
  return live && outcome === 'sent' ? `${logged} ${copy.complaintLive(live.orderNumber)}` : logged;
};

/**
 * What cannot be cancelled here goes to the team as an urgent "talk to our team" request: recorded in the inbox,
 * the team number alerted, and the customer told what happens next (in this chat with the inbox on).
 */
const cancelToTeam = async (session, n, why, line) => {
  const copy = t(session.lang);
  const now = Date.now();
  const inChat = support.isEnabled();
  const back = teamBackText(session.lang, new Date(now));
  support.record({ phone: session.phone, name: session.customer?.name || session.waName, kind: 'HANDOFF', body: `Wants to cancel order ${n}, not done by the bot: ${why}`, orderNumber: n || null });
  const { contact } = await teamContact(session.lang);
  const { outcome } = await alertTeam(session, t('en').kitchenCancel(session.phone, n, why, inChat), 'cancel', { correct: !inChat && !contact });
  if (inChat || outcome === 'sent') session.handoff = { at: now, remindedAt: now };
  const next = inChat ? copy.handoffInChat(back) : contact ? copy.callUs(contact, back) : copy.handoffNoChannel(outcome === 'sent', back);
  return `${line} ${next}`;
};

/**
 * "Cancel my order" (the model's "cancel_order"): the customer's latest order, read live from the website. Only an
 * order still waiting for its online payment is offered "Do you want to cancel order N?" with Yes / No buttons that
 * carry that order's id (cancelAnswer does the rest). One already cancelled is said so; one the kitchen has, one
 * already paid, or a cash order goes to the team. Nothing is cancelled here: only the Yes does that, through the
 * website. With CANCEL_UNPAID_ORDERS off, the request goes to the team as "talk to our team".
 */
const cancelOrderReply = async (session, text) => {
  const copy = t(session.lang);
  const orderId = session.lastOrderId || orders.forPhone(session.phone)[0]?.id || null;
  if (!orderId) return copy.cancelNoOrder;
  const number = orders.get(orderId)?.orderNumber || (orderId === session.lastOrderId ? session.lastOrderNumber : null) || '';
  if (!config.cancelUnpaid) return handoffReply(session, `Wants to cancel order ${number}: ${text}`);
  let order;
  try {
    order = await mdawra.trackOrder(orderId);
  } catch (error) {
    if (error.status === 404) return copy.cancelNoOrder;
    console.error('[cancel] status check failed for', number, error.message);
    return cancelToTeam(session, number, 'its status could not be read', copy.cancelFailed(number));
  }
  const id = order.id || orderId;
  const n = order.orderNumber || number;
  const entry = orders.get(id);
  if (order.status === 'CANCELLED') {
    if (entry) orders.untrack(id);
    return copy.cancelAlready(n);
  }
  if (order.status !== 'PENDING') return cancelToTeam(session, n, `the kitchen has it (status ${order.status})`, copy.cancelInKitchen(n));
  if (entry?.paymentMethod === 'ONLINE' && entry.paid) return cancelToTeam(session, n, 'it is already paid', copy.cancelPaid(n));
  if (entry && entry.paymentMethod !== 'ONLINE') return cancelToTeam(session, n, `it is paid ${String(entry.paymentMethod || 'cash').toLowerCase()} on delivery, not online`, copy.cancelNotHere(n));
  session.cancelAsk = { orderId: id, orderNumber: n, askedSeq: (session.replySeq || 0) + 1 };
  return {
    text: copy.cancelAsk(n),
    buttons: [
      { id: `cancel:yes:${id}`, title: copy.cancelYesButton },
      { id: `cancel:no:${id}`, title: copy.cancelNoButton },
    ],
  };
};

/**
 * The answer to "Do you want to cancel order N?" (its buttons, or a plain yes or no right after it). Yes asks the
 * website to cancel (mdawra.cancelUnpaid), which checks the payment with the gateway first and cancels only an
 * order not paid. What it says is what the customer is told: cancelled (tracking stops; the customer is asked not to
 * use the old link, which the payment gateway may still take until it expires, and told a payment made by mistake is
 * refunded: the website marks such a payment for a refund), already
 * paid or with the kitchen (not cancelled: the team is alerted and helps in this chat), or no answer (the team
 * checks). This is the only place an order is ever cancelled.
 */
const cancelAnswer = async (session, orderId, yes) => {
  const copy = t(session.lang);
  const asked = session.cancelAsk?.orderId === orderId ? session.cancelAsk : null;
  session.cancelAsk = null;
  const entry = orders.get(orderId);
  // Only the customer's own order; the website checks the phone the order was placed with as well.
  if (entry && entry.phone !== session.phone) return copy.cancelNoOrder;
  const n = entry?.orderNumber || asked?.orderNumber || (orderId === session.lastOrderId ? session.lastOrderNumber : null) || '';
  if (!yes) return n ? copy.cancelKept(n) : copy.anythingElse;
  if (!config.cancelUnpaid) return handoffReply(session, `Wants to cancel order ${n}`);
  let answer;
  try {
    answer = await mdawra.cancelUnpaid(orderId, session.phone);
  } catch (error) {
    // "Not cancellable" is an answer (409 with the order's state); anything else is not.
    if (error.status === 409 && error.body?.result === 'not_cancellable') answer = error.body;
    else {
      console.error('[cancel] cancel failed for', n || orderId, error.message);
      const why = mdawra.timedOut(error) ? 'the website did not answer in time, so it may or may not be cancelled' : `the website did not cancel it (${[error.status, error.code].filter(Boolean).join(' ') || error.message})`;
      return cancelToTeam(session, n, why, copy.cancelFailed(n));
    }
  }
  const number = answer.orderNumber || n;
  if (answer.result === 'cancelled') {
    orders.untrack(orderId);
    if (answer.paid) return cancelToTeam(session, number, 'it is cancelled, but a payment for it came in: a refund is needed', copy.cancelPaidLate(number));
    support.record({ phone: session.phone, name: session.customer?.name || session.waName, kind: 'NOTE', body: `Order ${number} cancelled at the customer's request on WhatsApp (not paid)`, orderNumber: number || null });
    return copy.cancelDone(number);
  }
  if (answer.result === 'already_paid') return cancelToTeam(session, number, 'it is already paid', copy.cancelPaid(number));
  const kitchen = answer.status && !['PENDING', 'CANCELLED'].includes(answer.status);
  return cancelToTeam(session, number, `the website would not cancel it (status ${answer.status || 'unknown'}, payment ${answer.paymentStatus || 'unknown'})`, kitchen ? copy.cancelInKitchen(number) : copy.cancelNotHere(number));
};

/** A line for the customer followed by the menu (the same menu "menu" sends), the line coming first. */
const withMenu = async (session, line) => {
  sessions.remember(session, 'assistant', line);
  const menu = await catalogueMenu(session.lang, session.phone);
  if (menu.menuText?.length) return { ...menu, menuText: [`${line}\n\n${menu.menuText[0]}`, ...menu.menuText.slice(1)] };
  return { ...menu, text: menu.text ? `${line}\n\n${menu.text}` : line };
};

/**
 * The last order's lines against today's menu: today's prices (the cart holds ids, the price is read when it is
 * shown), and only what can still be ordered. An item sold out or no longer on the menu (left the menu, or in a
 * category not sold on WhatsApp) is left out and named; an option the item no longer has is taken off and named;
 * an item whose required choice is gone is left out, since a new choice is the customer's to make.
 */
const rebuildCart = (last, categories, catalogue, lang) => {
  const nameOf = (o) => (lang === 'ar' && o?.nameAr) || o?.nameEn || '';
  const listed = (categories || []).flatMap((c) => c.items || []);
  const out = { cart: [], soldOut: [], gone: [], needChoice: [], optionsGone: [] };
  for (const line of last.lines || []) {
    const entry = entryFor(catalogue, line.menuItemId);
    if (!entry) {
      // Still on the menu but not orderable now (sold out, switched off): it is named as sold out.
      const onMenu = listed.find((i) => i.id === line.menuItemId || (i.alsoIds || []).includes(line.menuItemId));
      (onMenu ? out.soldOut : out.gone).push(nameOf(onMenu) || nameOf(line) || line.menuItemId);
      continue;
    }
    const name = nameOf(entry.item);
    const optionIds = (line.optionIds || []).filter((id) => entry.options.some((o) => o.id === id));
    if (!hasRequiredOptions({ optionIds }, entry)) {
      out.needChoice.push(name);
      continue;
    }
    const lost = (line.optionIds || []).filter((id) => !optionIds.includes(id));
    if (lost.length) {
      const names = lost.map((id) => nameOf((line.options || []).find((o) => o.id === id))).filter(Boolean);
      out.optionsGone.push([name, names.length ? names : [lang === 'ar' ? 'إضافة' : 'an option']]);
    }
    out.cart.push({ menuItemId: entry.item.id, quantity: Math.min(20, Math.max(1, Math.round(Number(line.quantity)) || 1)), optionIds });
  }
  out.cart = mergeLines(out.cart);
  return out;
};

/**
 * Last time's branch or address, offered for the customer's yes with buttons: never put into the order without it.
 * Null when there is nothing to offer (the order type or the branch is no longer offered, no address was kept).
 */
const againQuestion = (session, last, { settings, branches, zones }) => {
  const copy = t(session.lang);
  const pickupOn = settings.pickupEnabled === 'true' && branches.length > 0;
  const deliveryOn = settings.deliveryEnabled !== 'false';
  const same = `again:same:${last.id}`;
  if (last.orderType === 'PICKUP' && pickupOn) {
    const branch = branches.find((b) => b.id === last.branchId);
    if (!branch) return null;
    return {
      text: copy.againSameBranch(branchName(branch, session.lang)),
      buttons: [
        { id: same, title: copy.againSameBranchButton },
        ...(branches.length > 1 ? [{ id: 'again:pickup', title: copy.againOtherBranchButton }] : []),
        ...(deliveryOn ? [{ id: 'again:delivery', title: copy.againDeliveryButton }] : []),
      ],
    };
  }
  if (last.orderType === 'DELIVERY' && deliveryOn && last.address?.area) {
    const zone = zones.length ? matchZone(last.address.area, zones) : null;
    const address = addressLine({ ...last.address, area: zone ? zoneName(zone, session.lang) : last.address.area }, session.lang);
    return {
      text: copy.againSameAddress(address, Boolean(last.pin)),
      buttons: [
        { id: same, title: copy.againSameAddressButton },
        { id: 'again:delivery', title: copy.againOtherAddressButton },
        ...(pickupOn ? [{ id: 'again:pickup', title: copy.againPickupButton }] : []),
      ],
    };
  }
  return null;
};

/**
 * "Order again" (the main menu row, "same as last time", or the model's "order_again" action). The last order is
 * the one this service placed for this number and kept with the session (`lastOrder`): the website has no way to
 * give the bot a customer's orders by phone, and its tracking answer holds item names only, no menu ids or options.
 * The cart is rebuilt from today's menu and prices; nothing is placed here. Last time's address or branch is asked
 * about first, then the normal summary follows with its Confirm / Change buttons and the current total.
 */
const orderAgainReply = async (session) => {
  const copy = t(session.lang);
  const last = session.lastOrder;
  session.again = null;
  if (!last?.lines?.length) return withMenu(session, copy.noPastOrder(session.lastOrderNumber || null));
  const store = await loadOrderStore();
  const { settings, catalogue, branches, zones, promotions, categories } = store;
  const rebuilt = rebuildCart(last, categories, catalogue, session.lang);
  if (!rebuilt.cart.length) return withMenu(session, copy.againNothingLeft(last.orderNumber, [...rebuilt.soldOut, ...rebuilt.gone, ...rebuilt.needChoice]));
  // A new order from the last one's items. Nothing of an order being put together carries over (a code, a way to
  // pay, notes), and the address or branch kept from last time is asked about, never used without a word.
  Object.assign(session, { cart: rebuilt.cart, review: null, changing: false, promoCode: null, paymentMethod: null, paymentRefused: null, areaCheck: null, orderType: null, pickupLocationId: null, location: null, complaint: null });
  session.customer = { ...session.customer, area: null, block: null, street: null, building: null, notes: null };
  const notes = [
    rebuilt.soldOut.length ? copy.againSoldOut(rebuilt.soldOut) : null,
    rebuilt.gone.length ? copy.againGone(rebuilt.gone) : null,
    rebuilt.needChoice.length ? copy.againNeedChoice(rebuilt.needChoice) : null,
    rebuilt.optionsGone.length ? copy.againOptionsGone(rebuilt.optionsGone) : null,
  ].filter(Boolean);
  const cart = describeCart(session.cart, catalogue, session.lang);
  const question = againQuestion(session, last, store);
  let reply;
  if (question) {
    // `askedSeq`: the reply this question goes out as (finish counts it), so a plain yes counts only right after it.
    session.again = { orderId: last.id, askedSeq: (session.replySeq || 0) + 1 };
    reply = { text: [copy.againIntro(last.orderNumber), cart, ...notes, question.text].join('\n\n'), buttons: question.buttons };
  } else {
    // Nothing to offer from last time: the summary, or what it still needs (delivery or pickup, the address).
    const summary = reviewOrder(session, settings, catalogue, branches, zones, promotions);
    reply = reviewReply(session, [copy.againIntro(last.orderNumber), session.review ? null : cart, ...notes, summary].filter(Boolean).join('\n\n'));
  }
  sessions.remember(session, 'assistant', reply.text);
  return reply;
};

/**
 * The answer to "same address / branch as last time?": `same` puts last time's address and pin, or branch, into the
 * order and shows the summary; `delivery` asks for a new address; `pickup` lists the branches. A button from an
 * earlier question, or one tapped when there is no order being put together, uses nothing from last time.
 */
const againChoice = async (session, what, orderId = null) => {
  const last = session.lastOrder;
  const open = session.again;
  session.again = null;
  if (!session.cart?.length || !last) return mainMenu(session.lang, null, session);
  if (what === 'pickup') return branchesMenu(session.lang);
  const { settings, catalogue, branches, zones, promotions } = await loadOrderStore();
  session.review = null;
  if (what === 'same' && open && open.orderId === orderId && last.id === orderId) {
    if (last.orderType === 'PICKUP') {
      session.orderType = 'PICKUP';
      session.pickupLocationId = last.branchId;
    } else {
      const { area = null, block = null, street = null, building = null } = last.address || {};
      session.orderType = 'DELIVERY';
      session.pickupLocationId = null;
      session.customer = { ...session.customer, area, block, street, building };
      session.location = last.pin ? { lat: last.pin.lat, lng: last.pin.lng } : null;
    }
  } else if (what === 'delivery') {
    session.orderType = 'DELIVERY';
    session.pickupLocationId = null;
    session.location = null;
    session.customer = { ...session.customer, area: null, block: null, street: null, building: null };
  }
  const reply = reviewReply(session, reviewOrder(session, settings, catalogue, branches, zones, promotions));
  sessions.remember(session, 'assistant', reply.text);
  return reply;
};

const MENU_WORDS = /^(main menu|options|help|القائمة|قائمة|القائمة الرئيسية|مساعدة)[\s!.؟?]*$/i;
const CATALOGUE_WORDS = /^(menu|the menu|catalog(ue)?|المنيو|منيو)[\s!.؟?]*$/i;
// A short message that mentions the link ("link", "send link", "أبي الرابط", "ابي رابط الدفع لو سمحت").
// "رابط المنيو" / "menu link" asks for the menu, not for a payment link: that goes to the agent.
const asksForLink = (typed) => typed.split(/\s+/).length <= 6 && /(\blink\b|رابط|لينك|الرابط)/i.test(typed) && !/(\bmenu\b|منيو|قائمة|موقع|location)/i.test(typed);
// "Same as last time" on its own (a word of politeness around it at most). With more in the message ("same as last
// time but no onions") it goes to the agent, whose "order_again" action brings the same reply.
const ORDER_AGAIN_WORDS =
  /^(?:(?:i\s+)?(?:want|would like|'d like|need)\s+|please\s+|can i (?:have|get)\s+|(?:ابي|أبي|ابغى|أبغى|ابغي|أبغي|بغيت|عطني|ممكن|ودي)\s+)?(?:the\s+)?(?:same as (?:last time|before|my last order)|same order(?: again)?|same again|(?:repeat|redo) (?:my |the )?(?:last |previous )?order|order again|re-?order|نفس (?:الطلب|طلبي)(?: (?:السابق|الماضي|الأخير|الاخير|اللي قبل))?|نفس (?:المرة|المره) (?:الماضية|الماضيه|اللي فاتت|السابقة|السابقه)|نفس (?:آخر|اخر) طلب|(?:كرر|كررلي|كرر لي|عيد|أعيد|اعيد) (?:طلبي|الطلب|نفس الطلب)(?: (?:السابق|الماضي|الأخير|الاخير))?|اطلب نفس الطلب)(?:\s+(?:please|pls|again|thanks|لو سمحت|من فضلك|مرة ثانية|مره ثانيه|بليز))*[\s!.,،؟?]*$/i;
const GREETING = /^(hi+|hello+|hey+|hala|salam|good (morning|evening)|السلام عليكم|سلام|هلا|هلا والله|هلا وغلا|مرحبا|مرحبًا|أهلا|اهلا|مساء الخير|صباح الخير)[\s!.,،؟?]*$/i;

/**
 * The language a typed keyword asks for. Arabic script is Arabic. Two English words or more ("main menu",
 * "send the link") are English. One Latin word ("menu", "link", "help") keeps the conversation's language:
 * customers writing in Arabic type those words too.
 */
const keywordLang = (typed, current) => (/[\u0600-\u06FF]/.test(typed) ? 'ar' : /[a-z]/i.test(typed) && typed.split(/\s+/).length > 1 ? 'en' : current);

/** Taps on the main menu and the catalogue lists, plus the "menu" and "link" keywords. */
const handleMenu = async (session, { replyId, text }) => {
  const typed = (text || '').trim();
  // A keyword used to be answered in the language of the customer's earlier messages, whatever it was written in.
  if (!replyId && (MENU_WORDS.test(typed) || CATALOGUE_WORDS.test(typed) || ORDER_AGAIN_WORDS.test(typed) || asksForLink(typed))) session.lang = keywordLang(typed, session.lang);
  const copy = t(session.lang);
  if (replyId === 'menu:browse') return catalogueMenu(session.lang, session.phone);
  if (replyId === 'menu:pickup') return branchesMenu(session.lang);
  const branchTap = /^branch:(.+)$/.exec(replyId || '');
  if (branchTap) return chooseBranch(session, branchTap[1]);
  if (replyId === 'menu:track') return orderStatus(session);
  if (replyId === 'menu:pay' || (!replyId && asksForLink(typed))) return paymentLinkReply(session);
  if (replyId === 'menu:complaint') {
    session.complaint = { stage: 'DESCRIBE' };
    // An open complaint: what they write next goes into it (logComplaint), not into a ticket of its own.
    const open = recentComplaint(session);
    return open ? copy.complaintAddAsk(open.ref) : copy.complaintAsk;
  }
  const cancelTap = /^cancel:(yes|no):(.+)$/.exec(replyId || '');
  if (cancelTap) return cancelAnswer(session, cancelTap[2], cancelTap[1] === 'yes');
  if (replyId === 'menu:team') return handoffReply(session, 'Tapped "Talk to our team"');
  if (replyId === 'menu:again' || (!replyId && ORDER_AGAIN_WORDS.test(typed))) {
    sessions.remember(session, 'user', replyId ? 'Tapped "Order again"' : typed);
    return orderAgainReply(session);
  }
  const againTap = /^again:(same|delivery|pickup)(?::(.+))?$/.exec(replyId || '');
  if (againTap) return againChoice(session, againTap[1], againTap[2] || null);
  const category = /^cat:(.+):(\d+)$/.exec(replyId || '');
  if (category) {
    const items = await itemsMenu(session.lang, category[1], Number(category[2]));
    // Each row shows the item's price.
    markShown(session, (items.list?.sections || []).flatMap((s) => s.rows).filter((r) => r.id.startsWith('item:')).map((r) => r.id.slice(5)));
    return items;
  }
  if (replyId === 'add:yes' || replyId === 'add:no') return pendingAddReply(session, replyId === 'add:yes');
  if (replyId === 'schedule:open' || replyId === 'schedule:no') return scheduleReply(session, replyId === 'schedule:open');
  if (!replyId && MENU_WORDS.test(typed)) return mainMenu(session.lang, null, session);
  if (!replyId && CATALOGUE_WORDS.test(typed)) return catalogueMenu(session.lang, session.phone);
  return null;
};

/** Notes the items whose price the customer has now been shown (flow's price-first rule, see priceGate). */
const markShown = (session, ids) => {
  if (!session || !ids?.length) return;
  session.pricesShown = [...new Set([...(session.pricesShown || []), ...ids])].slice(-500);
};

/** The options of a catalogue entry named by the model's codes ("3a"). */
const optionsFor = (entry, codes) => (codes || []).map((code) => entry.options.find((o) => o.code === code)).filter(Boolean);

/**
 * "How much is 20 falafel", or a new item whose price the customer has not seen: the price in fixed words,
 * worked out here (quantity × today's price, options included), and "shall I add it?" for what can be added as it
 * is. An item that still needs a required choice gets its price and the question for the choice. Returns
 * { text, pending, choices } or null.
 */
const quoteFor = (session, asked, catalogue) => {
  const lines = [];
  const pending = [];
  const choices = [];
  const inCart = new Set((session.cart || []).map((l) => l.menuItemId));
  for (const add of asked) {
    const entry = catalogue.items.find((c) => c.no === add.item);
    if (!entry || lines.some((l) => l.entry === entry)) continue;
    const quantity = Math.min(100, Math.max(1, Math.round(Number(add.quantity)) || 1));
    const options = optionsFor(entry, add.options);
    lines.push({ entry, quantity, options });
    const unmet = optionGroups(entry.options).filter((group) => group.required && !options.some((o) => o.groupEn === group.name)).map((group) => group.name);
    if (unmet.length) choices.push({ entry, groups: unmet });
    else if (!inCart.has(entry.item.id)) pending.push({ menuItemId: entry.item.id, quantity: Math.min(20, quantity), optionIds: options.map((o) => o.id) });
  }
  if (!lines.length) return null;
  markShown(session, lines.map((l) => l.entry.item.id));
  return { text: quoteText(lines, session.lang).text, pending, choices };
};

/** The answer to "shall I add it?" (its buttons, or a plain yes or no right after it). */
const pendingAddReply = async (session, yes) => {
  const copy = t(session.lang);
  const pending = session.pendingAdd;
  session.pendingAdd = null;
  if (!pending) return mainMenu(session.lang, null, session);
  if (!yes) {
    sessions.remember(session, 'assistant', copy.notAddedOk);
    return copy.notAddedOk;
  }
  const store = await loadOrderStore();
  const { catalogue } = store;
  const reviewing = Boolean(shownReview(session)) || Boolean(session.changing);
  const cart = (session.cart || []).map((l) => ({ ...l }));
  for (const line of pending.lines) {
    const entry = entryFor(catalogue, line.menuItemId);
    if (!entry) continue;
    const key = [...line.optionIds].sort().join(',');
    const same = cart.find((l) => l.menuItemId === entry.item.id && [...(l.optionIds || [])].sort().join(',') === key);
    if (same) same.quantity = line.quantity;
    else cart.push({ menuItemId: entry.item.id, quantity: line.quantity, optionIds: [...line.optionIds] });
  }
  session.cart = cart;
  session.review = null;
  // An order that was already reviewed: the new summary follows at once, as for any other change to it.
  if (reviewing) {
    session.changing = false;
    const { settings, branches, zones, promotions } = store;
    const reply = reviewReply(session, reviewOrder(session, settings, catalogue, branches, zones, promotions));
    sessions.remember(session, 'assistant', reply.text);
    return reply;
  }
  const text = [cartLine(session.cart, catalogue, session.lang), copy.anythingElse].filter(Boolean).join('\n\n');
  // Closed, and the offer to keep the order could not have its buttons with the price question: it comes now.
  const closed = session.scheduled ? null : closedState(session, store.settings, store.branches, store.zones);
  if (closed?.opensAt && offerOwed(session, closed)) {
    session.closedNotice = closed.key;
    const offered = `${text}\n\n${copy.scheduleOffer(whenText(closed.opensAt, session.lang))}`;
    sessions.remember(session, 'assistant', offered);
    return { text: offered, buttons: scheduleButtons(session) };
  }
  sessions.remember(session, 'assistant', text);
  return text;
};

/** A time of day ("17:00") as the next moment it comes in Kuwait (today, or tomorrow when it has gone by). */
const nextKuwaitTime = (time, now = new Date(), daysAhead = 0) => {
  const [h, m] = String(time).split(':').map(Number);
  const local = new Date(now.getTime() + 3 * 3600 * 1000);
  let at = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + daysAhead, h, m) - 3 * 3600 * 1000;
  if (!daysAhead && at <= now.getTime()) at += 24 * 3600 * 1000;
  return new Date(at);
};

/** The branch that makes this order: the pickup branch, or the one serving the delivery area (with its hours). */
const orderBranch = (session, branches, zones) => {
  const branch = chosenBranch(session, branches);
  if (branch) return branch;
  const zone = deliveryZone(session, zones);
  return zone ? branches.find((b) => b.id === (zone.branch?.id || zone.branchId)) || null : null;
};

/**
 * Whether the order can be made now, from the hours the website gives the bot: the restaurant's own switch
 * (settings.isOpen), the pickup branch's weekly hours (/pickup-locations), and for delivery the branch of the area
 * (/zones: openNow and nextOpen, or that branch's weekly hours). Before the branch is known: closed only when every
 * branch is. A branch without hours on the website uses STORE_HOURS (branches.js). Null when open (or not known);
 * else { key, opensAt } where opensAt is the next opening (null when not known, e.g. the restaurant is switched off).
 */
const closedState = (session, settings, branches, zones, now = new Date()) => {
  if (settings.isOpen === 'false') return { key: 'restaurant', opensAt: null, whole: true };
  const branch = orderBranch(session, branches, zones);
  if (branch) return isBranchOpen(branch, now) ? null : { key: `branch:${branch.id}`, opensAt: nextOpeningAt(branch, now) };
  const zone = deliveryZone(session, zones);
  if (zone) {
    if (zone.branch?.openNow !== false) return null;
    const next = zone.branch?.nextOpen?.time ? nextKuwaitTime(zone.branch.nextOpen.time, now, Number(zone.branch.nextOpen.daysAhead) || 0) : null;
    return { key: `zone:${zone.id}`, opensAt: next };
  }
  if (branches.length && branches.every((b) => !isBranchOpen(b, now))) {
    const next = branches.map((b) => nextOpeningAt(b, now)).filter(Boolean).sort((a, b) => a - b)[0] || null;
    return { key: 'all', opensAt: next };
  }
  return null;
};

const scheduleButtons = (session) => [
  { id: 'schedule:open', title: t(session.lang).scheduleButton },
  { id: 'schedule:no', title: t(session.lang).scheduleNoButton },
];

/** What is said when the order cannot be made now: when it opens, and the offer to send the order then. */
const closedText = (session, closed, settings, offer = true) =>
  closed.whole ? t(session.lang).closed(settings.workingHours) : t(session.lang).closedNow(closed.opensAt ? whenText(closed.opensAt, session.lang) : null, offer);
// The closed line was said in a reply whose buttons were taken (the price question's Yes / No), so "Send at opening"
// is still owed: it comes with the next reply that has room for its buttons.
const offerOwed = (session, closed) => session.closedNotice === `${closed.key}:offer`;

/** "Send at opening" / "No, thanks" under the closed message. */
const scheduleReply = async (session, yes) => {
  const copy = t(session.lang);
  if (!yes) {
    session.scheduled = null;
    return copy.scheduleDeclined;
  }
  const { settings, catalogue, branches, zones, promotions } = await loadOrderStore();
  const closed = closedState(session, settings, branches, zones);
  if (!closed) {
    if (!session.cart?.length) return copy.scheduleOpenNow;
    return reviewReply(session, `${copy.scheduleOpenNow}\n\n${reviewOrder(session, settings, catalogue, branches, zones, promotions)}`);
  }
  if (!closed.opensAt) return closedText(session, closed, settings);
  session.scheduled = { at: closed.opensAt.getTime(), since: Date.now() };
  session.closedNotice = closed.key;
  const text = copy.scheduled(whenText(closed.opensAt, session.lang));
  sessions.remember(session, 'assistant', text);
  return text;
};

/**
 * The customer's "at 5:00" (the model's "requestedTime"): kept as the next such moment in Kuwait, unless the branch
 * making the order is closed then. "NOW" takes it back. While closed, the order is kept and sent to the customer to
 * confirm at opening. Returns the line for the customer, or null.
 */
const applyRequestedTime = (session, asked, { settings, branches, zones }) => {
  const copy = t(session.lang);
  const said = typeof asked === 'string' ? asked.trim() : '';
  if (/^now$/i.test(said)) {
    if (!session.requestedAt) return null;
    session.requestedTime = null;
    session.requestedAt = null;
    return copy.requestedCleared;
  }
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(said);
  if (!match) return null;
  const time = `${match[1].padStart(2, '0')}:${match[2]}`;
  const at = nextKuwaitTime(time);
  const branch = orderBranch(session, branches, zones);
  if (branch && !isBranchOpen(branch, at)) {
    const opens = nextOpeningAt(branch, at);
    return copy.requestedClosed(time, opens ? whenText(opens, session.lang) : null);
  }
  session.requestedTime = time;
  session.requestedAt = at.getTime();
  const noted = copy.requestedNoted(whenText(at, session.lang));
  const closed = session.cart?.length ? closedState(session, settings, branches, zones) : null;
  if (!closed?.opensAt) return noted;
  session.scheduled = { at: closed.opensAt.getTime(), since: Date.now() };
  session.closedNotice = closed.key;
  return `${noted} ${copy.scheduled(whenText(closed.opensAt, session.lang))}`;
};

/**
 * "What is my total": worked out here from the cart, with the fee of the customer's delivery area (the area's block
 * fee where it has them), the promo code, service charge and tax, the way the website will charge it. When the
 * area (or the block, or delivery or pickup) is not known yet, the subtotal and the question for it.
 */
const totalReply = (session, { settings, catalogue, branches, zones, promotions }) => {
  const copy = t(session.lang);
  if (!session.cart?.length) return copy.cartEmpty;
  const cart = describeCart(session.cart, catalogue, session.lang);
  const pickup = settings.pickupEnabled === 'true';
  const delivery = settings.deliveryEnabled !== 'false';
  const orderType = session.orderType || (pickup && delivery ? null : pickup ? 'PICKUP' : 'DELIVERY');
  if (!orderType) return copy.totalNeedsType(cart);
  const zone = orderType === 'DELIVERY' ? deliveryZone(session, zones) : null;
  if (orderType === 'DELIVERY' && zones.length && !zone) return copy.totalNeedsArea(cart);
  if (zone && hasBlockFees(zone) && !blockKey(session.customer?.block)) return copy.totalNeedsBlock(cart, zoneName(zone, session.lang));
  const { promotion, pricing } = priceOrder(session, settings, catalogue, zone, orderType, promotions);
  if (!Number.isFinite(pricing.total)) return copy.cannotCheckNow;
  return copy.totalText({ cart, pricing, promo: promotion ? { code: promotion.code } : null, orderType, area: zone ? zoneName(zone, session.lang) : null });
};

/** The last complaint of this chat, while it is recent enough to be what the customer is talking about. */
const recentComplaint = (session) => (session.lastComplaint && Date.now() - session.lastComplaint.at < OPEN_COMPLAINT_MS ? session.lastComplaint : null);

/** What this chat already knows, which the model must not ask for again (withoutKnownAsks). */
const knownFields = (session, zones) => {
  const c = session.customer || {};
  return [
    c.area && !session.areaCheck && (!zones.length || deliveryZone(session, zones)) && 'area',
    c.block && 'block',
    c.street && 'street',
    c.building && 'building',
    c.name && 'name',
    session.orderType && 'orderType',
    session.orderType === 'PICKUP' && session.pickupLocationId && 'branch',
    recentComplaint(session) && 'problem',
  ].filter(Boolean);
};

/**
 * A kept order is sent to its customer to confirm once the branch has opened (the "Send at opening" button, or a
 * time asked for while closed). It is never placed here: the customer gets the summary with Confirm / Change, at
 * today's prices. Run on the reconcile timer; exported for tests.
 */
export const scheduledOnce = async ({ now = Date.now() } = {}) => {
  for (const waiting of sessions.all()) {
    if (!waiting.scheduled || waiting.scheduled.at > now) continue;
    await inTurn(waiting.phone, async () => {
      const session = sessions.peek(waiting.phone);
      if (!session?.scheduled || session.scheduled.at > now) return;
      const { since = now } = session.scheduled;
      session.scheduled = null;
      // Nothing to send, a day gone by, or past WhatsApp's 24 hours since the customer last wrote: let go.
      const quiet = session.lastInboundAt && now - session.lastInboundAt > 23.5 * 3600 * 1000;
      if (!session.cart?.length || quiet || now - since > 24 * 3600 * 1000) {
        if (quiet) console.warn(`[flow] a kept order for …${String(session.phone).slice(-4)} was not sent: the customer last wrote over 23.5 hours ago`);
        sessions.save(session);
        return;
      }
      const store = await loadOrderStore();
      const closed = closedState(session, store.settings, store.branches, store.zones, new Date(now));
      if (closed) {
        // Still closed (the hours changed, or the restaurant is switched off): tried again at the next opening.
        session.scheduled = { at: closed.opensAt ? closed.opensAt.getTime() : now + 15 * 60 * 1000, since };
        sessions.save(session);
        return;
      }
      const text = reviewOrder(session, store.settings, store.catalogue, store.branches, store.zones, store.promotions);
      await finish(session, reviewReply(session, `${t(session.lang).scheduledReady}\n\n${text}`), false);
    });
  }
};

/** Runs the AI sales agent for one customer utterance and applies its decisions. */
export const runAgent = async (session, text) => {
  const copy = t(session.lang);
  // This message is a map pin (see processInbound): what the pin filled in counts as newly given below.
  const pinArrived = session.pinArrived || null;
  session.pinArrived = null;
  // The customer has just said yes to the area asked about (see processInbound): its fee is said now.
  const areaConfirmed = Boolean(session.areaConfirmed);
  session.areaConfirmed = false;
  if (!isOpenAiConfigured()) return copy.aiUnavailable;
  const { categories, settings, branches, zones, promotions } = await loadStore();
  const catalogue = buildCatalogue(categories);
  const onlinePayment = payment.isOnlinePaymentEnabled(settings);
  const viaWebsite = payment.viaWebsite();
  // Before the model reads the order so far: with one way to pay there is nothing to ask the customer, and the
  // cart holds only what can still be ordered (its line numbers are what the model's "remove" refers to).
  settlePaymentMethod(session, settings);
  settleOrderType(session, settings);
  const droppedNote = dropUnavailable(session, catalogue) ? copy.someUnavailable : null;

  // The language of this message decides the reply, every time: carrying the last one over made an English
  // customer get Arabic after an Arabic address. System notes ("[Picked in the WhatsApp order form: …]") and
  // messages without letters (a number, an emoji) keep the current language.
  const ownLang = !/^\s*\[/.test(text || '') && /[؀-ۿa-z]/i.test(text || '');
  if (ownLang) session.lang = detectLang(text, session.lang);

  const recent = session.history.slice(-4);
  sessions.remember(session, 'user', text);
  const areasNamed = zonesNamedIn(text, zones);
  const system = systemPrompt({ settings, catalogue, session, restaurantName: settings.restaurantNameEn || settings.restaurantName || RESTAURANT_NAME, onlinePayment, onlineWays: payment.onlineWays(settings), viaWebsite, branches, branchStatus, zones, promotions: config.promoCodes ? promotions : null, areasNamed });
  const ask = (extra = []) =>
    openai.completeJson({ system, messages: [...session.history.map((h) => ({ role: h.role, content: h.content })), ...extra], schema: RESPONSE_SCHEMA, schemaName: 'sales_turn' });
  let result;
  try {
    result = await ask();
  } catch (error) {
    console.error('[flow] completion failed', error.message);
    return copy.aiUnavailable;
  }
  // "Same as last time": the system rebuilds the order from what it kept, never the model (it does not know what the
  // last order held). Whatever else the model put in this answer (items, details) is not used.
  if (result.action === 'order_again') {
    if (!ownLang && (result.lang === 'ar' || result.lang === 'en')) session.lang = result.lang;
    const reply = await orderAgainReply(session);
    sessions.save(session);
    return reply;
  }
  // Nothing enters the cart that the customer did not ask for (see unaskedAdds). The model is told what it got
  // wrong and answers the message again, so its reply fits the cart; whatever it then still adds unasked is left
  // out here and the customer is told, in fixed words, how to get it.
  let notAddedNote = null;
  const itemNames = (entries) => entries.map((entry) => localName(entry.item, session.lang)).join(session.lang === 'ar' ? ' و' : ' and ');
  const unasked = unaskedAdds(result, { cart: session.cart, catalogue, text, recent });
  if (unasked.length) {
    const wrong = unasked.map((entry) => `"${entry.item.nameEn}"`).join(' and ');
    console.warn(`[flow] the model added ${unasked.length} item(s) the customer did not ask for; asking it again`);
    try {
      result = await ask([
        {
          role: 'system',
          content: `Your answer put ${wrong} in "add", but the customer did not ask for ${wrong} in their latest message. Answer their latest message again. Put in "add" only what they asked for in it. If you believe they may also want ${wrong}, ask them in your reply; do not add it and do not say it was added.`,
        },
      ]);
    } catch (error) {
      console.error('[flow] second completion failed, using the first without the unasked items', error.message);
    }
    const still = unaskedAdds(result, { cart: session.cart, catalogue, text, recent });
    if (still.length) {
      result = { ...result, add: (result.add || []).filter((add) => !still.some((entry) => entry.no === add.item)) };
      notAddedNote = t(session.lang).notAdded(itemNames(still), still.length > 1);
    }
  }

  // The customer named an area we deliver to and the answer says we do not (a live customer was refused Salmiya,
  // which is on the list): the model is told so and answers again. Its second answer stands; when the area is
  // taken, the system states its fee below either way.
  if (areasNamed.length && settings.deliveryEnabled !== 'false' && deniesDelivery(result.reply)) {
    const listed = areasNamed.map((z) => `"${z.nameEn}"`).join(' and ');
    console.warn(`[flow] the model said we do not deliver to ${listed}, which is a delivery area; asking it again`);
    try {
      result = await ask([
        {
          role: 'system',
          content: `Your answer says we do not deliver, but ${listed} is in DELIVERY AREAS: we DO deliver there. Answer the customer's latest message again, and record the area in "customer.area" if they gave it as theirs. Only if that area's branch is CLOSED now, say when it opens.`,
        },
      ]);
    } catch (error) {
      console.error('[flow] second completion failed, keeping the first answer', error.message);
    }
  }

  if (!ownLang && (result.lang === 'ar' || result.lang === 'en')) session.lang = result.lang;
  // Prices first (the client's review of real chats): a new item goes into the cart only once the customer has seen
  // its price, and never from a question about the price ("how much is 20 falafel"). Such an item is quoted in
  // fixed words instead, and "shall I add it?" waits for their yes (pendingAddReply). With PRICE_BEFORE_ADD=false
  // it goes into the cart at once, and its price is said in fixed words above the cart (addedPrice): the cart line
  // only gives the subtotal, which does not say what the new item costs once something else is in the cart.
  const priceAsked = asksPrice(text);
  const held = [];
  const addedAtOnce = [];
  {
    const shown = new Set(session.pricesShown || []);
    const inCart = new Set((session.cart || []).map((l) => l.menuItemId));
    const keep = [];
    for (const add of result.add || []) {
      const entry = catalogue.items.find((c) => c.no === add.item);
      const isNew = Boolean(entry) && Math.round(Number(add.quantity)) > 0 && !inCart.has(entry.item.id);
      if (isNew && (priceAsked || (config.priceBeforeAdd && !shown.has(entry.item.id)))) held.push(add);
      else {
        keep.push(add);
        if (isNew && !shown.has(entry.item.id)) addedAtOnce.push(entry);
      }
    }
    if (held.length) result = { ...result, add: keep, action: result.action === 'place_order' ? 'none' : result.action };
  }
  const toQuote = [...(Array.isArray(result.quote) ? result.quote : []), ...held];
  const hadItems = Boolean(session.cart?.length);
  const before = orderSnapshot(session);
  const cartBefore = JSON.stringify(session.cart || []);
  const areaBefore = pinArrived ? pinArrived.areaBefore : areaConfirmed ? null : session.customer?.area || null;
  const blockBefore = blockKey(session.customer?.block);
  // A summary was on the table (shown, or "Change something" was tapped under it): an edit now is an edit to a
  // reviewed order, and the customer gets the new summary without asking for it again.
  if (!session.cart?.length) session.changing = false;
  const reviewing = Boolean(shownReview(session)) || Boolean(session.changing);
  const detailsBefore = JSON.stringify([session.customer, session.orderType, session.paymentMethod, session.pickupLocationId]);
  const { cart, missingOptions } = applyCartChanges(session.cart, result, catalogue);
  session.cart = cart;
  // The price of each item that went in at once without its price shown first, as it stands in the cart now.
  const addedPrice = (() => {
    const lines = addedAtOnce
      .filter((entry, i, all) => all.indexOf(entry) === i)
      .map((entry) => {
        const line = session.cart.find((l) => l.menuItemId === entry.item.id);
        return line ? { entry, quantity: line.quantity, options: entry.options.filter((o) => (line.optionIds || []).includes(o.id)) } : null;
      })
      .filter(Boolean);
    if (!lines.length) return null;
    markShown(session, lines.map((l) => l.entry.item.id));
    return lines.map((l) => quoteText([l], session.lang).text).join('\n');
  })();
  // "Can I pay cash?" under the order summary is a question, not a yes: whatever the model answers, it can only
  // bring the summary again (which says that way of paying is not available), never place the order.
  applyCustomerDetails(session, result, { onlinePayment, allowed: paymentChoices(settings) });
  applyBranchChoice(session, result, branches);
  settleOrderType(session, settings);
  const timeNote = applyRequestedTime(session, result.requestedTime, { settings, branches, zones });
  markShown(session, (result.photos || []).map((no) => catalogue.items.find((c) => c.no === no)?.item.id).filter(Boolean));
  // The model writes the area under its name from our list. When the customer's own words (this message and the
  // last few) do not name that area exactly ("Salem" taken as Salam), they are asked first, and nothing is quoted.
  let areaAsk = null;
  {
    const areaNow = session.customer?.area || null;
    // The same delivery area written another way ("salmiya" after "Salmiya") is no change: not asked about again.
    const zoneNow = areaNow && zones.length ? matchZone(areaNow, zones) : null;
    const sameZone = Boolean(zoneNow && areaBefore && matchZone(areaBefore, zones)?.id === zoneNow.id);
    if (areaNow !== areaBefore && !sameZone) session.areaCheck = null;
    if (areaNow && areaNow !== areaBefore && !sameZone && !pinArrived && !areaConfirmed && session.orderType !== 'PICKUP' && zones.length) {
      const zone = zoneNow;
      // The customer's own words only: the system's notes in brackets ("[Said the delivery area is not Salam …]")
      // name areas the customer did not.
      const said = [text, ...session.history.filter((h) => h.role === 'user').slice(-4).map((h) => h.content)].join('\n').replace(/\[[^\]]*\]/g, ' ');
      // An area the customer has said yes to in this chat is never asked about again.
      if (zone && !namesZoneExactly(said, zone) && !(session.confirmedZones || []).includes(zone.id)) {
        session.areaCheck = { zoneId: zone.id, nameEn: zone.nameEn, nameAr: zone.nameAr || null };
        areaAsk = t(session.lang).areaCheck(areaCheckName(session));
      }
    }
  }
  // A promo code is checked here against the codes running on the website, and the customer is told the result in
  // fixed words: the model never confirms or refuses a code itself. The word REMOVE takes the code off; an empty
  // answer means no code was mentioned (a model writes "" for "nothing" now and then), so it changes nothing.
  let promoNote = null;
  const given = typeof result.promoCode === 'string' ? result.promoCode.trim() : '';
  if (config.promoCodes && given) {
    const promotion = findPromotion(given, promotions);
    if (/^remove$/i.test(given)) {
      if (session.promoCode) promoNote = t(session.lang).promoRemoved;
      session.promoCode = null;
    } else if (!promotion) {
      promoNote = t(session.lang).promoInvalid(given);
      // "Use code X and confirm": the code was refused, so the order is shown again rather than placed without it.
      session.review = null;
    } else if (session.promoCode !== promotion.code) {
      session.promoCode = promotion.code;
      promoNote = t(session.lang).promoAdded(promotion.code, (session.lang === 'ar' && promotion.titleAr) || promotion.titleEn || null);
    }
  }
  const edited = orderSnapshot(session) !== before;
  if (edited) session.review = null;
  const cartChanged = JSON.stringify(session.cart) !== cartBefore;
  // This message gave the last missing detail: show the summary with Confirm / Change rather than letting the
  // model ask for something it no longer needs (it asked pickup customers for an address).
  const completedDetails =
    result.action === 'none' &&
    session.cart.length > 0 &&
    (JSON.stringify([session.customer, session.orderType, session.paymentMethod, session.pickupLocationId]) !== detailsBefore || Boolean(pinArrived) || areaConfirmed) &&
    !missingForOrder(session, settings, branches, zones).missing.length;
  // An order that was already reviewed and has now changed: the new summary with new buttons follows at once (or
  // what is missing for it). A customer added a drink after the summary and had to ask to finish a second time.
  const revised = reviewing && edited && result.action === 'none' && session.cart.length > 0 && !missingOptions.length;
  // An item held back for its price waits for the customer's yes before any summary.
  // A plain question about a price, the total, the hours or the order's status is never a complaint ticket.
  const plain = result.action === 'complaint' && plainQuestion(text);
  const routed = plain ? (asksStatus(text) && (session.lastOrderId || orders.forPhone(session.phone).length) ? 'order_status' : session.cart.length && asksTotal(text) ? 'show_total' : 'none') : result.action;
  const action = (completedDetails || revised) && !held.length ? 'place_order' : routed;
  // Right after a pin, the model asked for block and street now and then: what the pin leaves is asked in fixed words.
  let afterPin = null;
  if (pinArrived && action === 'none' && session.orderType !== 'PICKUP') {
    const { missing } = missingForOrder(session, settings, branches, zones);
    afterPin = missing.includes('block') && config.pinReplacesAddress && hasBlockFees(deliveryZone(session, zones))
      ? missingFieldsNote(session.lang, missing, true)
      : pinLeaves(session, missing);
  }

  // The model does not speak for the staff or for the order system: a sentence promising a call or a reply from the
  // team, or stating where an order is or whether it is paid, is left out. "Talk to our team" and the live order
  // status say those, from what really happened.
  const unpromised = withoutStaffPromises(result.reply);
  const claimed = withoutOrderClaims(unpromised.text);
  // Nor does it ever cancel: "I've cancelled it" is left out. Only the cancel_order action cancels, via the website.
  const uncancelled = withoutCancelClaims(claimed.text);
  const unclaimed = { text: uncancelled.text, removed: claimed.removed || uncancelled.removed };
  // Nor does it do sums for the customer: a sentence of its reply that states a subtotal or total is left out, and
  // the cart with its real subtotal follows from the system whenever the cart changed.
  const said = withoutTotals(unclaimed.text);
  // Nor state a price the menu does not give: such a sentence is replaced by the system's own price line.
  const figures = (() => {
    const zone = deliveryZone(session, zones);
    const { pricing } = priceOrder(session, settings, catalogue, zone, session.orderType === 'PICKUP' ? 'PICKUP' : 'DELIVERY', promotions);
    return {
      order: [pricing.subtotal, pricing.total, pricing.deliveryFee, pricing.discount],
      terms: [settings.deliveryFee, settings.minimumOrder, ...zones.flatMap((z) => [z.deliveryFee, z.minimumOrder, ...(Array.isArray(z.blockFees) ? z.blockFees.map((b) => b.fee) : [])]), ...promotions.flatMap((p) => [p.value, p.minOrder, p.maxDiscount])],
    };
  })();
  const priced = withoutWrongPrices(said.text, catalogue, figures);
  // Nor ask again for what this chat already knows (the area, the address, the branch, the problem).
  const unasked2 = withoutKnownAsks(priced.text, knownFields(session, zones));
  // A price the system quotes itself below is said once, in its line: the model's sentence with it is left out.
  const lead = withoutQuotedPrices(unasked2.text || (said.removed && !priced.removed && !unasked2.removed && !session.cart.length ? unclaimed.text : ''), catalogue, [...toQuote.map((a) => a.item), ...(addedPrice ? addedAtOnce.map((entry) => entry.no) : [])]).text;
  const cartNote = session.cart.length && (cartChanged || said.removed || priced.removed) ? cartLine(session.cart, catalogue, session.lang) : null;
  // The system's prices: what the customer asked about or the model added before showing it, and in place of a
  // wrong price, the real one of the items it named.
  const quote = toQuote.length ? quoteFor(session, toQuote, catalogue) : null;
  const corrected = priced.dropped.flatMap((sentence) => itemsNamedIn(sentence, catalogue)).filter((entry, i, all) => all.indexOf(entry) === i && !toQuote.some((a) => a.item === entry.no));
  const priceFix = corrected.length ? quoteText(corrected.map((entry) => ({ entry, quantity: 1, options: [] })), session.lang).text : null;
  markShown(session, corrected.map((entry) => entry.item.id));
  // Quote delivery when the area or its pricing block becomes known or changes.
  let areaNote = null;
  const areaNow = session.customer?.area || null;
  if (areaNow && !session.areaCheck && session.orderType !== 'PICKUP' && zones.length) {
    const zone = deliveryZone(session, zones);
    const block = blockKey(session.customer.block);
    const byBlock = hasBlockFees(zone);
    if (zone && (areaNow !== areaBefore || (byBlock && block && block !== blockBefore))) {
      const fee = byBlock && !block ? null : deliveryFeeFor('DELIVERY', zone, settings, session.customer.block);
      const minimum = Number(zone.minimumOrder ?? settings.minimumOrder ?? 0);
      if ((fee === null || Number.isFinite(fee)) && Number.isFinite(minimum)) areaNote = t(session.lang).deliveryTerms(zoneName(zone, session.lang), fee, minimum);
    }
  }

  // An item held back for its price: the model's line ("added!") is not true, so the quote speaks instead.
  const parts = [afterPin || (held.length ? null : lead)];
  let buttons = null;
  let list = null;
  let productLists = null;
  let catalogMessage = null;
  let flow = null;
  let cta = null;
  let menuText = null;
  let locations = null;
  let reviewId = null;
  /** Adds a reply that may carry buttons, a list, catalogue messages or the order form alongside its text. */
  const attach = (extra) => {
    if (!extra) return;
    if (typeof extra === 'string') return parts.push(extra);
    parts.push(extra.text);
    buttons = extra.buttons || buttons;
    list = extra.list || list;
    productLists = extra.productLists || productLists;
    catalogMessage = extra.catalogMessage || catalogMessage;
    flow = extra.flow || flow;
    cta = extra.cta || cta;
    menuText = extra.menuText || menuText;
    reviewId = extra.reviewId || reviewId;
  };
  if (droppedNote) parts.push(droppedNote);
  if (missingOptions.length) parts.push(missingOptionsNote(session.lang, missingOptions));
  if (promoNote) parts.push(promoNote);
  if (notAddedNote) parts.push(notAddedNote);
  // Left out again below where the reply shows the cart or the summary anyway.
  if (addedPrice) parts.push(addedPrice);
  if (cartNote) parts.push(cartNote);
  if (areaNote) parts.push(areaNote);
  if (areaAsk) parts.push(areaAsk);
  if (priceFix) parts.push(priceFix);
  if (timeNote) parts.push(timeNote);
  if (quote) {
    parts.push(quote.text);
    if (quote.choices.length) parts.push(missingOptionsNote(session.lang, quote.choices));
    if (quote.pending.length) {
      parts.push(t(session.lang).addAsk(quote.pending.length > 1 || quote.pending[0].quantity > 1));
      session.pendingAdd = { lines: quote.pending, askedSeq: (session.replySeq || 0) + 1 };
      buttons = [
        { id: 'add:yes', title: t(session.lang).addYesButton },
        { id: 'add:no', title: t(session.lang).addNoButton },
      ];
    }
  }
  // Before an order is taken, whether the branch can make it now: closed, the customer hears when it opens and can
  // have the order kept and sent to them to confirm then. Said once per closing, not with the summary's own reason.
  if ((session.cart.length || toQuote.length) && action !== 'place_order' && !session.scheduled) {
    const closed = closedState(session, settings, branches, zones);
    if (closed && session.closedNotice !== closed.key) {
      const owed = offerOwed(session, closed);
      if (closed.opensAt && buttons) {
        // The buttons are taken (the price question): when it opens now, the offer with its buttons later.
        if (!owed) parts.push(closedText(session, closed, settings, false));
        session.closedNotice = `${closed.key}:offer`;
      } else {
        parts.push(owed && closed.opensAt ? t(session.lang).scheduleOffer(whenText(closed.opensAt, session.lang)) : closedText(session, closed, settings));
        if (closed.opensAt) buttons = scheduleButtons(session);
        session.closedNotice = closed.key;
      }
    }
  }
  const withoutNotes = () => {
    for (const note of [addedPrice, cartNote, areaNote]) if (note && parts.includes(note)) parts.splice(parts.indexOf(note), 1);
  };
  switch (action) {
    case 'show_menu':
      list = mainMenu(session.lang, null, session).list;
      break;
    case 'browse_menu': {
      // The model's own line introduces the menu; only the chat menu keeps its text, which says how to order from it.
      const menu = await catalogueMenu(session.lang, session.phone);
      attach({ ...menu, text: menu.menuText ? menu.text : '' });
      break;
    }
    case 'payment_link':
      attach(await paymentLinkReply(session));
      break;
    case 'branch_location': {
      // The asked branch, or every branch when they did not say which.
      const chosen = Number.isInteger(result.locationBranch) ? branches[result.locationBranch - 1] : null;
      const shown = chosen ? [chosen] : branches;
      const ar = session.lang === 'ar';
      const address = (b) => (ar ? b.addressAr || b.addressEn : b.addressEn || b.addressAr) || '';
      // A fixed lead-in: the model's own line tended to repeat the address the system adds below.
      parts[0] = ar ? 'حاضر، هذا موقع الفرع:' : 'Sure, here is the location:';
      locations = shown.filter(branchPin).map((b) => ({ ...branchPin(b), name: branchName(b, session.lang), address: address(b) }));
      // A branch without a pin yet: its address with a Google Maps link, never a promise of a pin.
      const unpinned = shown.filter((b) => !branchPin(b)).map((b) => `${branchName(b, session.lang)}: ${address(b)}\n${branchMapUrl(b)}`);
      if (unpinned.length) parts.push(unpinned.join('\n\n'));
      break;
    }
    case 'cancel_order':
      // Fixed words only: the model's own line could not know whether the order can still be cancelled.
      parts[0] = null;
      attach(await cancelOrderReply(session, text));
      break;
    case 'complaint':
      if (result.complaint?.trim()) {
        // Already described: a fixed apology, not the model's words (it tended to ask "what exactly?" anyway).
        parts[0] = t(session.lang).complaintSorry;
        parts.push(await logComplaint(session, result.complaint.trim(), { newProblem: result.newProblem === true }));
      } else if (recentComplaint(session)) {
        // Described and logged earlier in this chat: never "please describe the problem" a second time.
        parts[0] = null;
        parts.push(t(session.lang).complaintAlready(recentComplaint(session).ref));
      } else {
        session.complaint = { stage: 'DESCRIBE' };
        parts.push(t(session.lang).complaintAsk);
      }
      break;
    case 'delivery_areas':
      // The whole list, from the website: the model named three areas "and many more", or promised a list.
      if (zones.length) {
        parts[0] = null;
        parts.push(deliveryAreasText(zones, branches, session.lang));
      }
      break;
    case 'show_cart':
      // Only the real cart: the model's own line listed the items a second time.
      parts[0] = session.cart.length ? t(session.lang).cartIntro : t(session.lang).cartEmpty;
      if (cartNote) parts.splice(parts.indexOf(cartNote), 1);
      if (session.cart.length) parts.push(describeCart(session.cart, catalogue, session.lang));
      break;
    case 'clear_cart':
      // One fixed line: the model's own "I cleared your cart" came on top of it.
      session.cart = [];
      session.review = null;
      session.changing = false;
      parts[0] = null;
      withoutNotes();
      parts.push(t(session.lang).cartCleared);
      break;
    case 'order_status':
      // The answer itself, without "let me check" in front of it.
      parts[0] = null;
      parts.push(await orderStatus(session));
      break;
    case 'human':
      parts[0] = null;
      parts.push(await handoffReply(session, text));
      break;
    case 'place_order':
      // The model can ask for the summary; it can never place the order. Only the customer's own yes does that:
      // the Confirm button of this summary, or a plain yes right after it (see processInbound).
      if (missingOptions.length) break;
      // Only the system speaks here: the model's line ("placing it now!", "what is your address?") could
      // contradict the real outcome — a summary, a missing detail, a closed branch or the minimum order.
      parts[0] = null;
      {
        const summary = reviewOrder(session, settings, catalogue, branches, zones, promotions);
        // The summary lists the cart, the fee and the total itself. When something still stops the order, the
        // changed cart stays in the reply, above what is missing.
        if (session.review) {
          withoutNotes();
          session.changing = false;
        }
        attach(reviewReply(session, summary));
        // Closed now: the reason is in the reply; the offer to keep the order and send it at opening comes with it.
        const closed = session.review ? null : closedState(session, settings, branches, zones);
        if (closed?.opensAt && !buttons && !session.scheduled) {
          session.closedNotice = closed.key;
          parts.push(t(session.lang).scheduleOffer(whenText(closed.opensAt, session.lang)));
          buttons = scheduleButtons(session);
        }
      }
      break;
    default:
      break;
  }
  // An hours question the model took for a complaint: its apology gives way to the hours from the website.
  if (plain && action === 'none' && asksHours(text) && settings.workingHours) {
    parts[0] = null;
    parts.push(t(session.lang).hoursAre(settings.workingHours));
  }
  // "What is my total" / "with delivery": the system's own sum, with the area's delivery fee (or the question for
  // the area). The model's own figure was 1.000 short once: it left the fee out.
  if (action === 'show_total' || (action === 'none' && session.cart.length && !toQuote.length && asksTotal(text))) {
    parts[0] = null;
    withoutNotes();
    parts.push(totalReply(session, { settings, catalogue, branches, zones, promotions }));
  }
  // The model said where an order is in plain talk, without asking the live system: the live answer takes the place
  // of its whole line, whose framing ("Great news!") rested on that claim. (With an action the system speaks for
  // itself, and a summary or confirmation must not get an old order's status.)
  if (unclaimed.removed && action === 'none' && (session.lastOrderId || orders.forPhone(session.phone).length)) {
    if (parts[0] === lead) parts[0] = null;
    parts.push(await orderStatus(session));
  }
  // Nothing left to say once a promise for the staff was taken out: a plain question, never an empty message.
  if (!parts.some(Boolean) && (unpromised.removed || unclaimed.removed || priced.removed || unasked2.removed)) {
    // A question for something known was taken out: the next real question instead, or "anything else?".
    const { missing } = missingForOrder(session, settings, branches, zones);
    parts.push(session.cart.length ? (missing.length ? missingFieldsNote(session.lang, missing, Boolean(session.location)) : t(session.lang).anythingElse) : t(session.lang).menuPrompt);
  }
  // The area question, once, with its Yes / No buttons when nothing else in the reply has buttons.
  const asked = session.areaCheck ? t(session.lang).areaCheck(areaCheckName(session)) : null;
  if (asked && parts.filter((p) => p === asked).length > 1) parts.splice(parts.lastIndexOf(asked), 1);
  if (asked && parts.includes(asked) && !buttons && !list) buttons = areaButtons(session);
  const reply = parts.filter(Boolean).join('\n\n');
  // Remember what the customer actually saw, so the model does not build on a line that was replaced. What the
  // system said about a promo code or a sold-out item is kept with the model's own line, so it is not said twice.
  sessions.remember(session, 'assistant', parts[0] === lead ? [lead, droppedNote, promoNote, notAddedNote, parts.includes(cartNote) ? cartNote : null].filter(Boolean).join('\n\n') || reply : reply);
  sessions.save(session);
  return { text: reply, buttons, list, productLists, catalogMessage, flow, cta, menuText, locations, reviewId, photos: photosFor(result.photos, catalogue, session.lang) };
};

/**
 * Confirm / Change buttons under an order summary. Each button carries the id of the summary it was sent with:
 * Confirm places the order only when that summary is the one waiting now, and a button under an older summary
 * (or one from before buttons carried an id) neither places anything nor undoes the newer summary. It brings the
 * current summary back instead.
 */
const handleOrderButton = async (session, replyId, title) => {
  const tap = /^order:(confirm|change|review)(?::([\w-]+))?$/.exec(replyId || '');
  if (!tap) return null;
  const [, what, tappedId] = tap;
  const copy = t(session.lang);
  const current = shownReview(session);
  const mine = Boolean(current && tappedId && current.id === tappedId);
  const summary = async (lead) => {
    const { settings, catalogue, branches, zones, promotions } = await loadOrderStore();
    const text = reviewOrder(session, settings, catalogue, branches, zones, promotions);
    return reviewReply(session, lead && session.review ? `${lead}\n\n${text}` : text);
  };
  // "Review my order" under a chosen branch: the order summary with Confirm / Change, or what is still missing.
  if (what === 'review') return summary();
  if (what === 'change') {
    if (!mine && current) return summary(copy.reviewOutdated);
    session.review = null;
    // What they change next brings the new summary by itself (see runAgent).
    session.changing = Boolean(session.cart?.length);
    sessions.remember(session, 'user', title);
    sessions.remember(session, 'assistant', copy.whatToChange);
    return copy.whatToChange;
  }
  if (mine) {
    const reply = await confirmReview(session, await loadOrderStore());
    sessions.remember(session, 'user', title);
    sessions.remember(session, 'assistant', typeof reply === 'string' ? reply : reply.text);
    return reply;
  }
  // Nothing in the cart means the order behind this button is already placed (a second tap): say how it stands.
  if (!session.cart?.length) return session.lastOrderId ? orderStatus(session) : null;
  return summary(copy.reviewOutdated);
};

/**
 * Post-delivery conversation: receipt confirmation → 1-5 rating → comments.
 * Returns null when the message is not part of that flow.
 */
const RATING_WORDS = [
  [1, /^(one|واحد|وحده|واحدة)$/],
  [2, /^(two|اثنين|ثنتين|اثنان)$/],
  [3, /^(three|ثلاث|ثلاثة|ثلاثه)$/],
  [4, /^(four|اربع|أربع|اربعة|أربعة|اربعه)$/],
  [5, /^(five|خمس|خمسة|خمسه)$/],
];

/**
 * The 1–5 rating in a short answer ("5", "٤", "4/5", "five", "خمسة", "⭐⭐⭐⭐"), or null. A longer message that
 * happens to hold a digit ("I want 2 burgers") is not a rating: it used to be recorded as one.
 */
export const ratingFrom = (text) => {
  const said = String(text || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .trim()
    .toLowerCase();
  if (!said || said.length > 24) return null;
  const stars = (said.match(/⭐|★/g) || []).length;
  if (stars >= 1 && stars <= 5 && !/\d/.test(said)) return stars;
  // Only the number itself, with "stars", "/5" or punctuation around it: any other word means it is not a rating.
  const bare = said.replace(/(stars?|rating|نجوم|نجمات|نجمة|نجمه|تقييمي|تقييم)/g, ' ');
  const digits = /^[^\p{L}\d]*([1-5])(?:\s*(?:\/|out of|of|من)\s*5)?[^\p{L}\d]*$/u.exec(bare);
  if (digits) return Number(digits[1]);
  if (/\d/.test(said)) return null;
  // A spoken rating (voice notes): the number word alone, or "four out of five" / "أربعة من خمسة".
  const words = bare.replace(/[^a-z؀-ۿ\s]/g, ' ').split(/\s+/).filter((w) => w && !/^(out|of|من)$/.test(w));
  const value = (word) => RATING_WORDS.find(([, pattern]) => pattern.test(word))?.[0] || null;
  if (words.length === 1) return value(words[0]);
  return words.length === 2 && value(words[1]) === 5 ? value(words[0]) : null;
};

export const handleAfterSales = async (session, { text, replyId, picked = false }) => {
  const copy = t(session.lang);
  const buttonMatch = /^(received|notreceived):(.+)$/.exec(replyId || '');
  if (buttonMatch) {
    const entry = orders.get(buttonMatch[2]);
    if (!entry || entry.phone !== session.phone) return null;
    if (buttonMatch[1] === 'notreceived') {
      support.record({ phone: session.phone, name: session.customer?.name || session.waName, kind: 'HANDOFF', body: `Order ${entry.orderNumber} not received`, orderNumber: entry.orderNumber });
      const { contact, outcome } = await alertTeam(session, t('en').kitchenProblem(entry.orderNumber, entry.phone), 'not-received');
      orders.untrack(entry.id);
      // "I have alerted the restaurant" only when the alert went out.
      return copy.receiptProblem(contact, outcome === 'sent');
    }
    session.feedback = { orderId: entry.id, stage: 'RATING' };
    return `${copy.receiptThanks} ${copy.askRating}`;
  }

  const pending = session.feedback;
  if (!pending) return null;
  // A tap on a menu, an item or a button, or a cart sent from the menu page, is the customer moving on: it is
  // never read as a rating or a comment, and the questions stop there.
  if (replyId || picked) {
    session.feedback = null;
    return null;
  }
  const entry = orders.get(pending.orderId);
  if (!entry) {
    session.feedback = null;
    return null;
  }
  if (pending.stage === 'RATING') {
    const rating = ratingFrom(text);
    if (!rating) {
      // Asked once more for a number; after that, or when the message is clearly about something else (a new
      // order), the rating is let go and the message is answered as usual. A customer was once held here for good.
      const short = (text || '').trim().split(/\s+/).length <= 2;
      if (short && !pending.reminded) {
        pending.reminded = true;
        return copy.invalidRating;
      }
      session.feedback = null;
      return null;
    }
    pending.rating = rating;
    pending.stage = 'COMMENT';
    return copy.askComments;
  }
  const skip = /^(no|nope|none|لا|لأ|skip)\.?$/i.test((text || '').trim());
  const record = orders.recordFeedback({ entry, rating: pending.rating, comment: skip ? null : text });
  await orders.notifyKitchen(t('en').kitchenFeedback(record.orderNumber, record.rating, record.comment));
  session.feedback = null;
  return copy.feedbackThanks;
};

/**
 * Entry point for one inbound WhatsApp message. A customer's messages are handled one at a time, in the order
 * they arrived: two taps on "Confirm order" a second apart used to run side by side and could place the order
 * twice, and two quick messages could be answered out of order.
 */
const queues = new Map();
const HOUR = 60 * 60 * 1000;

/**
 * True when this number has already sent config.limits.messagesPerHour messages in the last hour. Counted on
 * arrival, on the customer's session. The first message over the limit gets one notice; the rest are dropped,
 * with no OpenAI call, until the hour has room again.
 */
const overLimit = (phone, waName) => {
  const max = config.limits.messagesPerHour;
  if (!(max > 0)) return false;
  const session = sessions.get(phone, waName);
  const now = Date.now();
  const recent = (session.recent || []).filter((at) => now - at < HOUR);
  session.recent = recent;
  if (recent.length < max) {
    recent.push(now);
    session.limitNotified = false;
    return false;
  }
  console.warn(`[limit] …${String(phone).slice(-4)} over ${max} messages an hour; message dropped`);
  if (!session.limitNotified) {
    session.limitNotified = true;
    wa.sendText(phone, t(session.lang).tooManyMessages).catch((error) => console.error('[limit] notice failed', error.message));
  }
  return true;
};

/**
 * A message that could not be handled (the website or WhatsApp did not answer) gets one short apology, so the
 * customer is never left with silence. The failure still reaches the caller, which logs it.
 */
const apologise = async (phone, error) => {
  try {
    await wa.sendText(phone, t(sessions.get(phone).lang).technicalProblem);
  } catch (sendError) {
    console.error('[flow] could not tell the customer about a failure', sendError.message);
  }
  throw error;
};

/** Runs a task for one customer after everything already waiting for them, never beside it. */
const inTurn = (phone, task) => {
  const run = (queues.get(phone) || Promise.resolve()).then(task);
  // The next one waits for this one whether it worked or not.
  const tail = run.catch(() => {});
  queues.set(phone, tail);
  tail.then(() => {
    if (queues.get(phone) === tail) queues.delete(phone);
  });
  return run;
};

/**
 * `eventId` is the message's id in the inbound log (inbox.js), when it came through the webhook or the menu page.
 * It is put on the conversation before anything changes and moved to `handled` when the turn is over, and the
 * conversation is saved with it: after a restart that tells whether the message left anything behind (`recover`).
 */
export const handleInbound = (input) => {
  const { eventId = null } = input;
  if (overLimit(input.phone, input.waName)) {
    if (eventId) inbox.done(eventId);
    return Promise.resolve();
  }
  return inTurn(input.phone, async () => {
    if (!eventId) return processInbound(input).catch((error) => apologise(input.phone, error));
    sessions.get(input.phone, input.waName).inFlight = eventId;
    inbox.start(eventId);
    try {
      return await processInbound(input).catch((error) => apologise(input.phone, error));
    } finally {
      const session = sessions.get(input.phone);
      session.inFlight = null;
      session.handled = eventId;
      sessions.save(session);
      sessions.flushNow();
      inbox.done(eventId);
    }
  });
};

/** Whether staff are answering this customer from the inbox right now (the bot keeps quiet meanwhile). */
const staffHolding = (session) => Boolean(session.staffUntil && session.staffUntil > Date.now());

/**
 * A staff answer from the dashboard's inbox, sent from this number. The bot then keeps quiet for that customer for
 * SUPPORT_HOLD_MINUTES, or until handed back, so two voices never answer at once. Runs in the customer's turn, so
 * it never lands in the middle of a reply. Throws WhatsApp's refusal (error.code 131047: the customer last wrote
 * more than 24 hours ago, so WhatsApp allows no free answer).
 */
export const staffReply = ({ phone, text, author }) =>
  inTurn(phone, async () => {
    const sent = await wa.sendText(phone, text, { author });
    const waMessageId = sent?.messages?.[0]?.id;
    if (!waMessageId) throw new Error('WhatsApp did not acknowledge the staff reply');
    const session = sessions.get(phone);
    session.staffUntil = Date.now() + config.support.holdMinutes * 60_000;
    // Staff answered: a later "talk to our team" is a new request, not "the team already knows".
    session.handoff = null;
    // The bot reads it when it answers again, so it does not contradict what staff said.
    sessions.remember(session, 'assistant', `[Staff, ${author}]: ${text}`);
    sessions.save(session);
    return { ok: true, waMessageId, botPausedUntil: new Date(session.staffUntil).toISOString() };
  });

/** Hands the customer back to the bot (the inbox's "Hand back to the bot"). */
export const releaseToBot = (phone) =>
  inTurn(phone, async () => {
    const session = sessions.peek(phone);
    if (session?.staffUntil) {
      session.staffUntil = null;
      sessions.save(session);
    }
    return { ok: true };
  });

/**
 * After a restart: picks up what was under way when the service stopped (needs DATA_DIR; without it there is
 * nothing to pick up). Exported so tests can stand in for a restart.
 *
 * - An order that was being sent: nobody saw the website's answer. It is already UNCERTAIN (checkouts.js); here
 *   the customer and the team are told, as they would have been.
 * - A message that was waiting its turn is handled now, in the order it arrived, if it is recent enough.
 * - A message that was being handled: if the conversation was saved after it, it is done. If nothing of it was
 *   saved, it is handled again. If it was saved halfway (an item may already be in the cart), handling it again
 *   could do things twice, so the customer is asked to send it again instead.
 */
export const recover = async ({ now = Date.now() } = {}) => {
  const summary = { ordersToCheck: 0, replayed: 0, askedAgain: 0 };
  for (const attempt of checkouts.interrupted()) {
    summary.ordersToCheck += 1;
    await tellCustomer(attempt, t(attempt.lang).orderUnsure(contactText(attempt.context?.contact)));
    await orders.notifyKitchen(t('en').kitchenUncertain(attempt.payload.customerName, attempt.phone, attempt.terms.total), { kind: 'check-needed' });
    checkouts.noticed(attempt);
  }
  const { pending, interrupted } = inbox.takeLeftover();
  const replay = [...pending];
  const askAgain = new Set();
  for (const event of interrupted) {
    const session = sessions.peek(event.phone);
    if (session?.handled === event.id) inbox.done(event.id);
    else if (session?.inFlight === event.id) {
      session.inFlight = null;
      sessions.save(session);
      askAgain.add(event.phone);
      inbox.done(event.id);
    } else replay.push(event);
  }
  const waiting = [];
  for (const event of replay.sort((a, b) => a.at - b.at)) {
    // Too old to answer, or behind a message that cannot be handled again: asked for again with it.
    if (askAgain.has(event.phone) || now - event.at > config.inbound.replayMinutes * 60 * 1000) {
      askAgain.add(event.phone);
      inbox.done(event.id);
      continue;
    }
    summary.replayed += 1;
    waiting.push(handleInbound({ ...event.input, phone: event.phone, eventId: event.id }).catch((error) => console.error('[recover] failed handling message', event.id, error.message)));
  }
  for (const phone of askAgain) {
    // An order of theirs that was being sent has been spoken for above: one message is enough.
    if (checkouts.openFor(phone)) continue;
    summary.askedAgain += 1;
    try {
      await wa.sendText(phone, t(sessions.get(phone).lang).interrupted);
    } catch (error) {
      console.error('[recover] could not ask a customer to send their message again', error.message);
    }
  }
  await Promise.all(waiting);
  return summary;
};

const tellCustomer = async (attempt, text) => {
  try {
    await wa.sendText(attempt.phone, text);
  } catch (error) {
    console.error('[checkout] could not tell the customer how their order stands', error.message);
  }
};

// Tries of one uncertain order with its own key: 1, 2, 4, 8 minutes apart, then it waits for the hold to end.
const RETRY_LIMIT = 5;
const RETRY_FIRST_MS = 60 * 1000;

/**
 * Settles orders whose outcome is unknown. One pass, driven by a timer (and by tests):
 * - With MDAWRA_IDEMPOTENT_ORDERS=true the same request goes out again with the same idempotency key, which the
 *   website then answers with the first order rather than a second one. The customer gets the usual confirmation
 *   or payment link, or hears that it did not go through.
 * - Without it, the attempt blocks another order until staff verify the outcome (POST /checkouts/:key/resolve).
 */
export const reconcileOnce = async ({ now = Date.now() } = {}) => {
  for (const waiting of checkouts.uncertain()) {
    await inTurn(waiting.phone, async () => {
      const attempt = checkouts.get(waiting.key);
      if (!attempt || attempt.state !== 'UNCERTAIN') return;
      const copy = t(attempt.lang);
      if (config.mdawra.idempotentOrders && attempt.tries < RETRY_LIMIT && now - attempt.lastTriedAt >= RETRY_FIRST_MS * 2 ** (attempt.tries - 1)) {
        checkouts.markRetried(attempt);
        let order;
        try {
          order = await mdawra.createOrder(attempt.payload, { idempotencyKey: attempt.key });
          if (!mdawra.isOrder(order)) throw new Error('the website answered without an order');
        } catch (error) {
          if (mdawra.orderFailure(error) === 'uncertain') return;
          checkouts.settle(attempt, 'REJECTED', { reason: String(error.message || '').slice(0, 300) });
          await tellCustomer(attempt, copy.orderDidNotGoThrough);
          return;
        }
        await tellCustomer(attempt, await completeOrder(attempt, order));
        return;
      }
    }).catch((error) => console.error('[checkout] could not settle an uncertain order', error.message));
  }
};

/**
 * The team settles an uncertain order by hand after looking in the dashboard: it is there (`orderId` from the
 * dashboard) or it is not. Returns the attempt, or null when there is no such uncertain attempt.
 */
export const resolveCheckout = (key, { placed, orderId } = {}) => {
  const waiting = checkouts.get(key);
  if (!waiting || waiting.state !== 'UNCERTAIN') return Promise.resolve(null);
  return inTurn(waiting.phone, async () => {
    const attempt = checkouts.get(key);
    if (!attempt || attempt.state !== 'UNCERTAIN') return null;
    if (!placed) {
      checkouts.settle(attempt, 'RELEASED', { reason: 'settled by the team: not placed' });
      await tellCustomer(attempt, t(attempt.lang).orderDidNotGoThrough);
      return attempt;
    }
    // Read from the website, so a mistyped id settles nothing. An order that carries another checkout's reference
    // (a website that records it) is someone else's: it settles nothing either, and the attempt stays open.
    const order = await mdawra.trackOrder(orderId);
    if (!mdawra.isOrder(order) || String(order.id) !== String(orderId) || (order.clientReference && order.clientReference !== attempt.key)) {
      throw Object.assign(new Error('the order the website returned does not belong to this checkout'), { status: 409 });
    }
    await tellCustomer(attempt, await completeOrder(attempt, order));
    return attempt;
  });
};

let reconcileTimer = null;
let reconciling = false;
const reconcileWorker = { startedAt: null, lastPassAt: null, lastError: null };
export const startReconciling = () => {
  if (reconcileTimer || config.kitchen.pollSeconds <= 0) return;
  reconcileWorker.startedAt = Date.now();
  reconcileTimer = setInterval(() => {
    // A pass that is still running is not joined by a second one.
    if (reconciling) return;
    reconciling = true;
    reconcileOnce()
      // Kept orders due at opening go out on the same timer.
      .then(() => scheduledOnce())
      .then(() => {
        reconcileWorker.lastPassAt = Date.now();
        reconcileWorker.lastError = null;
      })
      .catch((error) => {
        reconcileWorker.lastError = error.message;
        console.error('[checkout] reconcile error', error.message);
      })
      .finally(() => {
        reconciling = false;
      });
  }, config.kitchen.pollSeconds * 1000);
  reconcileTimer.unref?.();
};
export const stopReconciling = () => {
  clearInterval(reconcileTimer);
  reconcileTimer = null;
};
/** For the readiness check: whether the worker that settles uncertain orders runs, and when it last finished a pass. */
export const reconcilingState = () => ({ running: Boolean(reconcileTimer), busy: reconciling, ...reconcileWorker });

const processInbound = async ({ phone, waName, text, replyId, audioId, mimeType, location, unsupported, cartOrder, flowReply, pageCart, pageIncomplete = [], eventId = null }) => {
  const session = sessions.get(phone, waName);
  session.lastInboundAt = Date.now();
  const copy = () => t(session.lang);
  let utterance = text || '';
  let fromVoice = false;

  // A copy for the dashboard's inbox, in words staff can read.
  const said = unsupported
    ? '[Sticker or file]'
    : audioId
      ? '[Voice note]'
      : location
        ? `[Location pin] https://maps.google.com/?q=${location.lat},${location.lng}${location.label ? ` (${location.label})` : ''}`
        : cartOrder
          ? '[Sent a cart from the WhatsApp catalogue]'
          : pageCart || flowReply
            ? '[Sent items from the menu]'
            : replyId
              ? `[Tapped: ${text || replyId}]`
              : text || '';
  support.record({ id: eventId ? `in:${eventId}` : undefined, phone, name: session.customer?.name || waName || session.waName, body: said, waMessageId: eventId && !String(eventId).includes(':') ? eventId : null });

  // A staff member is answering this customer from the inbox: the bot stays quiet until handed back or the hold
  // ends. Confirm / Change under an order summary still work (a yes to an order is never lost), and a voice note
  // is still written out for staff.
  if (staffHolding(session) && !/^order:/.test(replyId || '')) {
    if (audioId && isOpenAiConfigured()) {
      try {
        const media = await wa.downloadMedia(audioId);
        const transcript = media?.buffer ? (await openai.transcribe(media.buffer, mimeType || media.mimeType)).text : null;
        if (media?.tooLarge || transcript) support.record({ id: eventId ? `voice:${eventId}` : undefined, phone, kind: 'NOTE', body: transcript ? `Voice note: ${transcript}` : '[Voice note exceeds the transcription size limit]' });
      } catch (error) {
        console.error('[flow] transcription for the inbox failed', error.message);
      }
    }
    sessions.remember(session, 'user', said);
    sessions.save(session);
    return null;
  }

  if (unsupported) return finish(session, copy().unsupportedMessage, false);
  // Set only by a pin in this very message, for runAgent (a pin answered by another path is not carried over).
  session.pinArrived = null;
  if (location && Number.isFinite(location.lat) && Number.isFinite(location.lng)) {
    session.location = { lat: location.lat, lng: location.lng };
    // The pin is part of the order: one sent after the summary means the summary is shown again before a yes.
    session.review = null;
    utterance = `[Shared a map location${location.label ? `: ${location.label}` : ''}]`;
    // When geocoding is configured, fill missing address fields from the pin.
    const areaBefore = session.customer?.area || null;
    utterance += await addressFromPin(session);
    session.pinArrived = { areaBefore };
  }

  const orderButton = await handleOrderButton(session, replyId, text);
  if (orderButton) return finish(session, orderButton, false);

  // "Place order" from the WhatsApp cart: the cart becomes the order draft and
  // the agent carries on with whatever is still missing (address, payment…).
  // The order form (WhatsApp Flow) works the same way, but adds to the cart: a customer can open it more than once.
  let unavailableNote = null;
  const picked = cartOrder || flowReply || pageCart;
  if (picked) {
    session.greeted = true;
    if (!session.lang) session.lang = detectLang(text, 'en');
    const categories = await mdawra.getMenu();
    const catalogue = buildCatalogue(categories);
    const entryOf = (line) => catalogue.items.find((c) => c.item.id === line.menuItemId);
    const sent = pageCart
      ? { lines: pageCart, unavailable: [] }
      : cartOrder
        ? cartFromOrder(cartOrder, categories)
        : cartFromFlowReply(flowReply, categories);
    // The menu can change between the page being opened and the cart arriving: what is no longer on it is left out.
    const orderableNow = sent.lines.filter(entryOf);
    const unavailable = [...sent.unavailable, ...sent.lines.filter((l) => !entryOf(l))];
    // WhatsApp's own cart and the order form cannot ask for an item's options. An item that needs a choice (a
    // size, a sauce) is not put in the cart without it: the agent asks, as for the menu page's `pageIncomplete`.
    const lines = orderableNow.filter((l) => hasRequiredOptions(l, entryOf(l)));
    // Picked on a screen that shows the prices (the WhatsApp catalogue, the menu page, the order form).
    markShown(session, orderableNow.map((l) => l.menuItemId));
    const needChoiceLines = [...pageIncomplete.filter(entryOf), ...orderableNow.filter((l) => !hasRequiredOptions(l, entryOf(l)))];
    if (!lines.length && !needChoiceLines.length) return finish(session, cartOrder || unavailable.length ? copy().cartUnavailable : copy().nothingPicked, false);
    // The menu page shows the whole cart, so it replaces it. WhatsApp empties its own cart once it is sent, so a
    // second WhatsApp cart (food first, then drinks from the second menu message) holds only the new items: it adds
    // to the cart, as the Flow form does. The cart is emptied when an order is placed and on "empty my cart".
    const hadItems = Boolean(session.cart?.length);
    if (pageCart) {
      session.cart = lines;
    } else if (cartOrder) {
      const merged = (session.cart || []).map((l) => ({ ...l }));
      for (const line of lines) {
        const existing = merged.find((l) => l.menuItemId === line.menuItemId && !(l.optionIds || []).length);
        if (existing) existing.quantity = Math.min(20, existing.quantity + line.quantity);
        else merged.push(line);
      }
      session.cart = merged;
    } else {
      const merged = [...(session.cart || [])];
      for (const line of lines) {
        const existing = merged.find((l) => l.menuItemId === line.menuItemId && !(l.optionIds || []).length);
        if (existing) existing.quantity = line.quantity;
        else merged.push(line);
      }
      session.cart = merged;
    }
    session.review = null;
    if (unavailable.length) unavailableNote = copy().someUnavailable;
    // Each line with the options chosen for it, so the agent knows what "extra cheese" already covers.
    const lineText = (l) => {
      const entry = entryOf(l);
      const chosen = (l.optionIds || []).map((id) => entry.options.find((o) => o.id === id)).filter(Boolean).map((o) => localName(o, session.lang));
      return `${l.quantity} × ${localName(entry.item, session.lang)}${chosen.length ? ` (${chosen.join(', ')})` : ''}`;
    };
    const summary = lines.map(lineText).join(', ') || 'nothing yet';
    // Sent without a required choice (an old copy of the page): not in the cart, the agent asks for the choice.
    const needChoice = needChoiceLines.length ? ` [Also wanted, NOT in the cart yet because an option must be chosen first: ${needChoiceLines.map(lineText).join(', ')}. Ask which option they want.]` : '';
    // Told apart for the agent: a second cart was added to the first, so the reply speaks of the whole order.
    const added = cartOrder && hadItems ? ` (added to what was already in the cart, which now holds: ${session.cart.filter(entryOf).map(lineText).join(', ')})` : '';
    utterance = cartOrder
      ? `[Sent a cart from the WhatsApp catalogue: ${summary}${added}]${needChoice}${text ? ` ${text}` : ''}`
      : pageCart
        ? `[Sent a cart from the menu page: ${summary}]${needChoice}`
        : `[Picked in the WhatsApp order form: ${summary}]${needChoice}`;
  }

  if (audioId) {
    if (!isOpenAiConfigured()) return finish(session, copy().aiUnavailable, false);
    try {
      const media = await wa.downloadMedia(audioId);
      // A very long note costs transcription by the minute and is never an order: ask for a shorter one.
      if (media?.tooLarge) return finish(session, copy().voiceTooLong, false);
      const { text: transcript, language } = await openai.transcribe(media.buffer, mimeType || media.mimeType);
      if (!transcript) return finish(session, copy().unclearVoice, false);
      utterance = transcript;
      support.record({ id: eventId ? `voice:${eventId}` : undefined, phone, kind: 'NOTE', body: `Voice note: ${transcript}` });
      // The script of what was said beats the model's language label, which can be wrong on short, noisy notes.
      session.lang = detectLang(transcript, language || session.lang);
      fromVoice = true;
    } catch (error) {
      console.error('[flow] transcription failed', error.message);
      return finish(session, copy().unclearVoice, false);
    }
  }

  if (!session.lang) session.lang = detectLang(utterance, 'en');

  // The answer to "is your area X?": a tap on Yes / No, or a plain yes or no. Yes takes the area as written in our
  // list; no clears it, and the agent asks again. Anything else goes on as usual and the question stays open.
  if (session.areaCheck && !picked && !location) {
    const check = session.areaCheck;
    const yes = replyId === `area:yes:${check.zoneId}` || (!replyId && isYes(utterance));
    const no = replyId === 'area:no' || (!replyId && isNo(utterance));
    if (yes || no) {
      session.areaCheck = null;
      // Said yes to once in this chat: never asked about again (the client saw an area confirmed twice).
      if (yes) session.confirmedZones = [...new Set([...(session.confirmedZones || []), check.zoneId])];
      session.customer = { ...session.customer, area: yes ? check.nameEn : null };
      session.areaConfirmed = yes;
      session.review = null;
      utterance = yes ? `[Confirmed the delivery area: ${check.nameEn}]` : `[Said the delivery area is not ${check.nameEn}. Ask which area they are in.]`;
      replyId = null;
    }
  }
  // A Yes / No under an area question that is no longer open: read as the words on the button.
  if (/^area:/.test(replyId || '')) replyId = null;

  // A plain yes or no right after "Do you want to cancel order N?" (cancelOrderReply).
  if (session.cancelAsk && session.cancelAsk.askedSeq === session.replySeq && !replyId && !picked && !location && (isYes(utterance) || isNo(utterance))) {
    sessions.remember(session, 'user', utterance);
    return finish(session, await cancelAnswer(session, session.cancelAsk.orderId, isYes(utterance)), fromVoice);
  }
  // A plain yes or no right after "shall I add it?" (prices first, see quoteFor).
  if (session.pendingAdd && session.pendingAdd.askedSeq === session.replySeq && !replyId && !picked && !location && (isYes(utterance) || isNo(utterance))) {
    sessions.remember(session, 'user', utterance);
    return finish(session, await pendingAddReply(session, isYes(utterance)), fromVoice);
  }
  // A plain yes or no right after "Order again" asked about last time's address or branch (see orderAgainReply).
  if (session.again && session.again.askedSeq === session.replySeq && !replyId && !picked && !location && (isYes(utterance) || isNo(utterance))) {
    const what = isYes(utterance) ? 'same' : session.lastOrder?.orderType === 'PICKUP' ? 'pickup' : 'delivery';
    sessions.remember(session, 'user', utterance);
    return finish(session, await againChoice(session, what, session.again.orderId), fromVoice);
  }

  // A plain yes, typed or spoken, right after the summary places that order: decided here, never by the model.
  // After anything else was said in between, a yes goes to the agent, which can only bring the summary back.
  const awaited = shownReview(session);
  if (awaited && awaited.shownSeq === session.replySeq && !replyId && !picked && !location && session.complaint?.stage !== 'DESCRIBE' && isYes(utterance)) {
    session.lang = keywordLang(utterance.trim(), session.lang);
    const reply = await confirmReview(session, await loadOrderStore());
    sessions.remember(session, 'user', utterance);
    sessions.remember(session, 'assistant', typeof reply === 'string' ? reply : reply.text);
    return finish(session, reply, fromVoice);
  }

  const menuReply = await handleMenu(session, { replyId, text: utterance });
  // "Describe the problem" stays open only for the customer's next message. Anything else they do first (open the
  // menu, tap an item, send a cart, say hello) closes it: an order typed afterwards was once logged as a complaint.
  if (replyId !== 'menu:complaint' && (menuReply || replyId || picked)) session.complaint = null;
  if (menuReply) return finish(session, menuReply, false);

  // Tapping an item in the catalogue list is the same as asking for it: the agent adds it or asks for its options.
  let tapPhotos = [];
  const itemTap = /^item:(.+)$/.exec(replyId || '');
  if (itemTap) {
    const catalogue = buildCatalogue(await mdawra.getMenu());
    const entry = entryFor(catalogue, itemTap[1]);
    if (entry) {
      utterance = copy().wantItem(localName(entry.item, session.lang));
      tapPhotos = photosFor([entry.no], catalogue, session.lang);
      // Its row in the list showed the price, and so does the photo's caption.
      markShown(session, [entry.item.id]);
    }
  }

  // A greeting ("hi", "السلام عليكم", "هلا"…) always gets the welcome and the main menu, and so does an empty
  // first message. A message that already asks for something goes to the agent.
  const firstContact = !session.greeted && !session.history.length;
  session.greeted = true;
  const greeting = GREETING.test(utterance.trim());
  if (!replyId && !picked && (greeting || (firstContact && !utterance.trim()))) {
    if (greeting) session.lang = detectLang(utterance, session.lang);
    session.complaint = null;
    return finish(session, mainMenu(session.lang, copy().welcome, session), false);
  }

  const afterSales = await handleAfterSales(session, { text: utterance, replyId, picked: Boolean(picked) });
  if (afterSales) return finish(session, afterSales, fromVoice);

  if (session.complaint?.stage === 'DESCRIBE' && utterance.trim() && !picked) {
    session.complaint = null;
    // "How much is…", "when do you open?", "where is my order?" after the complaint button: answered, not logged.
    if (!plainQuestion(utterance)) return finish(session, await logComplaint(session, utterance.trim()), fromVoice);
  }

  if (!utterance.trim()) return finish(session, copy().unclearVoice, false);
  const reply = await runAgent(session, utterance);
  if (tapPhotos.length && typeof reply === 'object') {
    const seen = new Set(tapPhotos.map((p) => p.url));
    reply.photos = [...tapPhotos, ...(reply.photos || []).filter((p) => !seen.has(p.url))].slice(0, 3);
  }
  if (unavailableNote && typeof reply === 'object') reply.text = `${unavailableNote}\n\n${reply.text}`;
  return finish(session, reply, fromVoice);
};

/** Sends a reply: photos first, then the text (with a list or buttons when given), then an optional voice note. */
const finish = async (session, reply, voice) => {
  const { text: rawText, buttons, list, photos, productLists, catalogMessage, flow, cta, menuText, locations, reviewId } = typeof reply === 'string' ? { text: reply } : reply;
  const text = rawText || (list ? t(session.lang).menuPrompt : '');
  session.replySeq = (session.replySeq || 0) + 1;
  sessions.save(session);
  // One line per reply (kind and menu options, never the text) so what a customer was shown can be checked.
  const kind = catalogMessage
    ? 'catalogue button'
    : productLists?.length
    ? `catalogue x${productLists.length}`
    : cta
      ? 'menu page link'
      : flow
      ? 'order form'
      : list
      ? `${menuText?.length ? `menu text x${menuText.length} + ` : ''}list [${list.sections.flatMap((s) => s.rows.map((r) => r.title)).join(' | ')}]`
      : buttons?.length
        ? `buttons [${buttons.map((b) => b.title).join(' | ')}]`
        : 'text';
  console.log(`[reply] ${new Date().toISOString()} …${String(session.phone).slice(-4)} ${photos?.length ? `${photos.length} photo(s) + ` : ''}${kind}${locations?.length ? ` + ${locations.length} pin(s)` : ''}`);
  for (const photo of photos || []) {
    try {
      await wa.sendImage(session.phone, photo.url, photo.caption);
    } catch (error) {
      console.error('[flow] photo failed', photo.url, error.message);
    }
  }
  if (cta) {
    if (text) await wa.sendText(session.phone, text);
    try {
      await wa.sendCtaUrl(session.phone, cta);
    } catch (error) {
      // The link works just as well as plain text if the button message is refused.
      console.error('[flow] menu page button failed, sending the link as text', error.message);
      await wa.sendText(session.phone, `${cta.body}
${cta.url}`);
    }
    return text || cta.body;
  }
  if (flow) {
    if (text) await wa.sendText(session.phone, text);
    try {
      await wa.sendFlow(session.phone, flow);
      return text || flow.body;
    } catch (error) {
      // e.g. the form was deprecated, not published or refused by Meta: the menu goes into the chat instead.
      console.error('[flow] order form failed, sending the menu in the chat instead', error.message);
      return finish(session, await chatMenu(session.lang), false);
    }
  }
  let textSent = false;
  if (catalogMessage) {
    if (text) await wa.sendText(session.phone, text);
    textSent = true;
    try {
      await wa.sendCatalog(session.phone, catalogMessage);
      return text || catalogMessage.body;
    } catch (error) {
      console.error('[flow] catalogue button failed, sending the menu as product messages instead', error.message);
    }
  }
  if (productLists?.length) {
    if (text && !textSent) await wa.sendText(session.phone, text);
    try {
      for (const productList of productLists) await wa.sendProductList(session.phone, productList);
      return text || t(session.lang).catalogBody;
    } catch (error) {
      // e.g. the catalogue is not (or no longer) linked to this number: the menu goes into the chat instead.
      console.error('[flow] catalogue message failed, sending the menu in the chat instead', error.message);
      return finish(session, await chatMenu(session.lang), false);
    }
  }
  if (list) {
    // The menu as text comes first, so the list with its button ends up right under it.
    for (const part of menuText || []) await wa.sendText(session.phone, part);
    if (text.length <= 1024) {
      await wa.sendList(session.phone, text, list.button, list.sections);
    } else {
      await wa.sendText(session.phone, text);
      await wa.sendList(session.phone, t(session.lang).menuPrompt, list.button, list.sections);
    }
  } else if (buttons?.length && text.length <= 1024) {
    await wa.sendButtons(session.phone, text, buttons);
  } else {
    // Never an empty message (WhatsApp refuses it, and the customer would get an apology for nothing).
    await wa.sendText(session.phone, text || t(session.lang).menuPrompt);
    if (buttons?.length) await wa.sendButtons(session.phone, t(session.lang).confirmPrompt, buttons);
  }
  // The summary reached the customer: from now on its buttons count, and so does a plain yes while it is the last
  // thing said. A summary that could not be sent is never one a yes can answer.
  if (reviewId && session.review?.id === reviewId) {
    session.review.shownSeq = session.replySeq;
    sessions.save(session);
  }
  for (const location of locations || []) {
    try {
      await wa.sendLocation(session.phone, location);
    } catch (error) {
      console.error('[flow] location pin failed', location.name, error.message);
    }
  }
  if (voice && config.openai.voiceReplies) {
    try {
      const spoken = text.split('\n\n')[0];
      const audio = await openai.synthesize(spoken, session.lang);
      const mediaId = await wa.uploadMedia(audio.buffer, audio.mimeType);
      await wa.sendAudio(session.phone, mediaId);
    } catch (error) {
      console.error('[flow] voice reply failed', error.message);
    }
  }
  return text;
};
